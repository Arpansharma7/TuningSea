"""Storage + settings tests (slice 1): migrations, idempotence, validation."""

from __future__ import annotations

import os
import sqlite3
import string
from pathlib import Path

import pytest

from ts_backend.storage import db
from ts_backend.system import settings as settings_mod


def _tables(path) -> set[str]:
    conn = sqlite3.connect(path)
    try:
        rows = conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        return {r[0] for r in rows}
    finally:
        conn.close()


def test_CTL_STORAGE_01_initialize_creates_schema_app_row_and_wal(tmp_path):
    path = db.initialize(app_version="9.9.9", data_dir=tmp_path)
    assert path == tmp_path / "ts_backend.db"
    assert path.exists()

    conn = sqlite3.connect(path)
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION
        assert conn.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"

        migrations = conn.execute("SELECT version, sql FROM schema_migrations ORDER BY version").fetchall()
        assert [m[0] for m in migrations] == list(range(1, db.SCHEMA_VERSION + 1))
        assert "CREATE TABLE" in migrations[0][1]

        app_row = conn.execute("SELECT app_version, schema_version FROM app WHERE id = 1").fetchone()
        assert app_row == ("9.9.9", db.SCHEMA_VERSION)
    finally:
        conn.close()

    assert {"app", "settings", "hardware_snapshot", "schema_migrations"} <= _tables(path)


def test_initialize_is_idempotent_and_tracks_app_version(tmp_path):
    db.initialize(app_version="0.1.0", data_dir=tmp_path)
    db.initialize(app_version="0.1.0", data_dir=tmp_path)  # second run: no error, no duplicate rows
    db.initialize(app_version="0.2.0", data_dir=tmp_path)  # app upgrade keeps schema intact

    conn = sqlite3.connect(tmp_path / "ts_backend.db")
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION
        assert conn.execute("SELECT COUNT(*) FROM schema_migrations").fetchone()[0] == db.SCHEMA_VERSION
        assert conn.execute("SELECT app_version FROM app WHERE id = 1").fetchone()[0] == "0.2.0"
    finally:
        conn.close()


def test_upgrade_from_v3_preserves_rows(tmp_path):
    # Build a v3 database by hand, then let initialize() apply migration 4.
    path = tmp_path / "ts_backend.db"
    conn = sqlite3.connect(path)
    try:
        for version in (1, 2, 3):
            conn.executescript(db.MIGRATIONS[version])
            conn.execute(f"PRAGMA user_version = {version}")
        conn.execute(
            "INSERT INTO settings(key, value, updated_at) VALUES ('mode', 'advanced', '2026-01-01T00:00:00+00:00')"
        )
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('completed', 'Qwen/Qwen2.5-0.5B-Instruct', 'tiny', 'low', '4bit', '{}', '/tmp/out', '/tmp/log')"
        )
        run_id = int(cursor.lastrowid)
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at) "
            "VALUES (?, 'validation', '{}', '2026-01-01T00:00:00+00:00')",
            (run_id,),
        )
        conn.commit()
    finally:
        conn.close()

    db.initialize(app_version="0.1.0", data_dir=tmp_path)

    conn = sqlite3.connect(path)
    try:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == db.SCHEMA_VERSION == 4
        assert conn.execute("SELECT value FROM settings WHERE key = 'mode'").fetchone()[0] == "advanced"
        repo = conn.execute("SELECT repo_id FROM runs WHERE id = ?", (run_id,)).fetchone()[0]
        assert repo == "Qwen/Qwen2.5-0.5B-Instruct"
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"artifacts", "exports"} <= tables
        columns = {r[1] for r in conn.execute("PRAGMA table_info(evaluation_scores)")}
        assert {"status", "split_fingerprint", "adapter_fingerprint"} <= columns
    finally:
        conn.close()


def test_data_dir_supports_spaces_and_non_ascii(tmp_path, monkeypatch):
    target = tmp_path / "tuning sea data" / "данные §1"
    monkeypatch.setenv("TS_DATA_DIR", str(target))
    assert db.resolve_data_dir() == target
    path = db.initialize(app_version="0.1.0")
    assert path.exists()
    assert settings_mod.get_settings()["data_directory"] == str(target)


def test_settings_roundtrip_persists(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")

    default = settings_mod.get_settings()
    assert default["data_directory"] == str(tmp_path)
    assert default["updated_at"] is None

    new_dir = tmp_path / "training outputs"
    updated = settings_mod.update_settings({"data_directory": str(new_dir)})
    assert updated["data_directory"] == str(new_dir)
    assert updated["updated_at"] is not None

    # persisted across reads (a new connection sees it)
    assert settings_mod.get_settings()["data_directory"] == str(new_dir)


def test_mode_defaults_to_simple_and_persists(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")

    assert settings_mod.get_settings()["mode"] == "simple"

    updated = settings_mod.update_settings({"mode": "advanced"})
    assert updated["mode"] == "advanced"
    assert settings_mod.get_settings()["mode"] == "advanced"

    with pytest.raises(ValueError, match="mode"):
        settings_mod.update_settings({"mode": "everything"})
    with pytest.raises(ValueError, match="mode"):
        settings_mod.update_settings({"mode": 3})
    assert settings_mod.get_settings()["mode"] == "advanced"


def test_settings_reject_invalid_payloads(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")

    with pytest.raises(ValueError, match="Unknown setting"):
        settings_mod.update_settings({"telemetry": "on"})
    with pytest.raises(ValueError, match="absolute path"):
        settings_mod.update_settings({"data_directory": "relative/path"})
    with pytest.raises(ValueError, match="absolute path"):
        settings_mod.update_settings({"data_directory": "C:subfolder"})  # drive-relative, not absolute
    with pytest.raises(ValueError, match="non-empty"):
        settings_mod.update_settings({"data_directory": "   "})
    with pytest.raises(ValueError, match="No settings"):
        settings_mod.update_settings({})
    with pytest.raises(ValueError, match="Unknown setting"):
        settings_mod.validate_settings({"nope": 1})

    # a drive that does not exist must be rejected (pick a letter with no root);
    # drive-root semantics are Windows-specific, so this block is nt-only.
    if os.name == "nt":
        free_drive = next(
            (f"{letter}:\\" for letter in string.ascii_uppercase if not Path(f"{letter}:\\").exists()),
            None,
        )
        if free_drive is not None:
            with pytest.raises(ValueError, match="does not exist"):
                settings_mod.update_settings({"data_directory": free_drive + "__tuningsea_missing"})

    # nothing was persisted by the failed attempts
    assert settings_mod.get_settings()["data_directory"] == str(tmp_path)


@pytest.mark.skipif(os.name != "nt", reason="Windows path normalization (trailing backslash) is nt-only")
def test_validation_is_normalizing_not_lossy(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    new_dir = tmp_path / "with trailing" / "sub"
    validated = settings_mod.validate_settings({"data_directory": f"{new_dir}\\"})
    assert validated["data_directory"] == str(new_dir)
