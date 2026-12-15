"""Projects migration (CTL-PROJ-02): v4 -> v5 backup, atomicity, backfill.

Also covers the schema-too-new refusal (A4) and the pre-v5 backup accounting
under Storage sizes (A5).
"""

from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path

import pytest

from ts_backend.storage import db
from ts_backend.system import storage_ops


def _build_v4_db(data_dir: Path, runs: list[tuple[str, str]]) -> Path:
    """Hand-build a schema-v4 database (the pre-projects shape) with rows."""
    data_dir.mkdir(parents=True, exist_ok=True)
    path = data_dir / "ts_backend.db"
    conn = sqlite3.connect(path)
    try:
        for version in (1, 2, 3, 4):
            conn.executescript(db.MIGRATIONS[version])
            conn.execute(
                "INSERT INTO schema_migrations(version, applied, sql) VALUES (?, '2026-01-01T00:00:00+00:00', ?)",
                (version, db.MIGRATIONS[version]),
            )
            conn.execute(f"PRAGMA user_version = {version}")
        run_ids: dict[str, int] = {}
        for stem, started_at in runs:
            cursor = conn.execute(
                "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, "
                "preset_json, output_dir, log_path, started_at) "
                "VALUES ('completed', 'Qwen/Qwen2.5-0.5B-Instruct', ?, 'low', '4bit', "
                "'{}', '/runs/1/output', '/runs/1/train.log', ?)",
                (stem, started_at),
            )
            run_ids.setdefault(stem, int(cursor.lastrowid))
        conn.execute(
            "INSERT INTO exports(run_id, kind, status, dest_path, created_at) "
            "VALUES (?, 'adapter', 'completed', '/exports/a', '2026-01-01T00:00:00+00:00')",
            (next(iter(run_ids.values())),),
        )
        conn.commit()
    finally:
        conn.close()
    return path


def _read(path: Path, sql: str, params: tuple = ()) -> list[tuple]:
    conn = sqlite3.connect(path)
    try:
        return conn.execute(sql, params).fetchall()
    finally:
        conn.close()


def test_CTL_PROJ_02_migration_backfills_one_project_per_stem_with_backup(tmp_path: Path) -> None:
    long_stem = "x" * 80
    path = _build_v4_db(
        tmp_path,
        [
            ("quiz", "2026-01-01T00:00:00+00:00"),
            ("quiz", "2026-01-02T00:00:00+00:00"),
            ("Quiz", "2026-01-03T00:00:00+00:00"),
            ("my drill set", "2026-01-04T00:00:00+00:00"),
            (long_stem, "2026-01-05T00:00:00+00:00"),
            ("café set", "2026-01-06T00:00:00+00:00"),
        ],
    )

    db.initialize(app_version="0.1.0", data_dir=tmp_path)

    assert db.SCHEMA_VERSION == 6
    assert _read(path, "PRAGMA user_version") == [(6,)]
    projects = _read(path, "SELECT name, dataset_stem FROM projects ORDER BY id")
    assert projects[0] == ("quiz", "quiz")
    assert projects[1] == ("Quiz (2)", "Quiz")  # case-insensitive dedupe
    assert projects[2] == ("my drill set", "my drill set")
    assert projects[3][1] == long_stem and len(projects[3][0]) <= 60
    assert projects[4] == ("café set", "café set")
    # Every run points at its stem's project; the export follows its run.
    assert _read(path, "SELECT COUNT(*) FROM runs WHERE project_id IS NULL") == [(0,)]
    joined = "SELECT COUNT(*) FROM runs r JOIN projects p ON p.id = r.project_id WHERE p.dataset_stem = 'quiz'"
    assert _read(path, joined) == [(2,)]
    assert _read(path, "SELECT COUNT(*) FROM exports WHERE project_id IS NOT NULL") == [(1,)]
    assert _read(path, "SELECT version FROM schema_migrations ORDER BY version") == [(1,), (2,), (3,), (4,), (5,), (6,)]

    backups = sorted(tmp_path.glob("ts_backend.db.pre-v5-*.bak"))
    assert len(backups) == 1
    assert _read(backups[0], "PRAGMA user_version") == [(4,)]
    assert _read(backups[0], "PRAGMA integrity_check") == [("ok",)]
    assert _read(backups[0], "SELECT COUNT(*) FROM runs") == [(6,)]

    # Idempotent: a second initialize adds neither projects nor backups.
    db.initialize(app_version="0.1.0", data_dir=tmp_path)
    assert _read(path, "SELECT COUNT(*) FROM projects") == [(5,)]
    assert len(sorted(tmp_path.glob("ts_backend.db.pre-v5-*.bak"))) == 1


def test_CTL_PROJ_02_forced_failure_rolls_back_and_keeps_backup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "forced"
    path = _build_v4_db(data_dir, [("quiz", "2026-01-01T00:00:00+00:00")])

    def _boom(conn: sqlite3.Connection) -> None:
        raise RuntimeError("forced mid-migration failure")

    monkeypatch.setattr(db, "_backfill_projects", _boom)
    with pytest.raises(RuntimeError, match="forced"):
        db.initialize(app_version="0.1.0", data_dir=data_dir)

    # Atomic rollback: still a working v4, no half-created projects table.
    assert _read(path, "PRAGMA user_version") == [(4,)]
    tables = {r[0] for r in _read(path, "SELECT name FROM sqlite_master WHERE type='table'")}
    assert "projects" not in tables
    assert _read(path, "SELECT COUNT(*) FROM runs") == [(1,)]

    backups = sorted(data_dir.glob("ts_backend.db.pre-v5-*.bak"))
    assert len(backups) == 1
    assert _read(backups[0], "PRAGMA integrity_check") == [("ok",)]
    assert _read(backups[0], "SELECT COUNT(*) FROM runs") == [(1,)]


def test_CTL_STORAGE_02_newer_schema_refuses_and_never_writes(tmp_path: Path) -> None:
    path = _build_v4_db(tmp_path, [("quiz", "2026-01-01T00:00:00+00:00")])
    conn = sqlite3.connect(path)
    try:
        conn.execute(f"PRAGMA user_version = {db.SCHEMA_VERSION + 1}")
        conn.commit()
    finally:
        conn.close()
    before = hashlib.sha256(path.read_bytes()).hexdigest()

    with pytest.raises(db.SchemaTooNewError):
        db.initialize(app_version="0.1.0", data_dir=tmp_path)

    assert hashlib.sha256(path.read_bytes()).hexdigest() == before
    assert sorted(tmp_path.glob("ts_backend.db.pre-v5-*.bak")) == []


def test_CTL_STORAGE_03_connect_enables_foreign_keys(tmp_path: Path) -> None:
    db.initialize(app_version="0.1.0", data_dir=tmp_path)
    conn = db.connect(data_dir=tmp_path)
    try:
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    finally:
        conn.close()


def test_CTL_PROJ_02_fresh_install_lands_on_current_without_backup(tmp_path: Path) -> None:
    data_dir = tmp_path / "fresh"
    db.initialize(app_version="0.1.0", data_dir=data_dir)
    path = data_dir / "ts_backend.db"
    assert _read(path, "PRAGMA user_version") == [(6,)]
    assert _read(path, "SELECT COUNT(*) FROM projects") == [(0,)]
    assert sorted(data_dir.glob("ts_backend.db.pre-v5-*.bak")) == []


def test_backup_counted_under_database_storage_size() -> None:
    path = db.initialize(app_version="0.1.0")  # TS_DATA_DIR = this test's tmp dir
    backup = path.parent / "ts_backend.db.pre-v5-20260101T000000.bak"
    backup.write_bytes(b"x" * 1234)
    expected = 1234
    for candidate in (path, Path(str(path) + "-wal"), Path(str(path) + "-shm")):
        if candidate.exists():
            expected += candidate.stat().st_size
    overview = storage_ops.overview()
    assert overview["categories"]["database"]["bytes"] == expected
