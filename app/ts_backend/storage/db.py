"""SQLite storage: app-data location, forward-only migrations, connections (DESIGN §4).

The schema grows per slice — slice 1 lands `App`/`settings`/`hardware_snapshot`.
Journal is WAL; `PRAGMA user_version` tracks the schema level; `schema_migrations`
is the audit log. Migrations are forward-only and idempotent to re-run: nothing
ever drops or rewrites user data.
"""

from __future__ import annotations

import contextlib
import json
import os
import sqlite3
import threading
from datetime import UTC, datetime
from pathlib import Path

from ..observability.logging import get_logger

logger = get_logger("storage")

# Highest version present in MIGRATIONS.
SCHEMA_VERSION = 6


class SchemaTooNewError(RuntimeError):
    """The database was written by a newer TuningSea than this app (A4).

    Raised before anything is written: a newer database is never migrated,
    downgraded or touched by this build.
    """


_migration_state_lock = threading.Lock()
_migration_depth = 0


def migration_in_progress() -> bool:
    """True while initialize() is creating/upgrading the database."""
    with _migration_state_lock:
        return _migration_depth > 0


@contextlib.contextmanager
def _migration_guard():
    global _migration_depth
    with _migration_state_lock:
        _migration_depth += 1
    try:
        yield
    finally:
        with _migration_state_lock:
            _migration_depth -= 1

MIGRATIONS: dict[int, str] = {
    1: """
    CREATE TABLE IF NOT EXISTS schema_migrations (
        version    INTEGER PRIMARY KEY,
        applied    TEXT NOT NULL,
        sql        TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app (
        id             INTEGER PRIMARY KEY CHECK (id = 1),
        app_version    TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        created_at     TEXT NOT NULL,
        updated_at     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hardware_snapshot (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        captured_at TEXT NOT NULL,
        tier        TEXT NOT NULL,
        verdict     TEXT NOT NULL,
        payload     TEXT NOT NULL
    );
    """,
    2: """
    CREATE TABLE IF NOT EXISTS runs (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        status          TEXT NOT NULL,
        repo_id         TEXT NOT NULL,
        dataset_stem    TEXT NOT NULL,
        tier            TEXT NOT NULL,
        quantization    TEXT NOT NULL,
        preset_json     TEXT NOT NULL,
        output_dir      TEXT NOT NULL,
        log_path        TEXT NOT NULL,
        started_at      TEXT,
        finished_at     TEXT,
        exit_code       INTEGER,
        error_code      TEXT,
        error_plain     TEXT,
        pause_requested INTEGER NOT NULL DEFAULT 0,
        resume_of       INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
    """,
    3: """
    CREATE TABLE IF NOT EXISTS evaluation_scores (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id      INTEGER NOT NULL REFERENCES runs(id),
        split       TEXT NOT NULL,
        metrics_json TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        UNIQUE(run_id, split)
    );
    """,
    4: """
    ALTER TABLE runs ADD COLUMN pid INTEGER;
    ALTER TABLE runs ADD COLUMN dataset_fingerprint TEXT;
    ALTER TABLE runs ADD COLUMN adapter_fingerprint TEXT;
    ALTER TABLE evaluation_scores ADD COLUMN status TEXT NOT NULL DEFAULT 'succeeded'
        CHECK (status IN ('running', 'succeeded', 'failed'));
    ALTER TABLE evaluation_scores ADD COLUMN split_fingerprint TEXT;
    ALTER TABLE evaluation_scores ADD COLUMN adapter_fingerprint TEXT;
    CREATE TABLE IF NOT EXISTS artifacts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id      INTEGER NOT NULL REFERENCES runs(id),
        kind        TEXT NOT NULL CHECK (kind IN ('adapter', 'merged')),
        path        TEXT NOT NULL,
        size_bytes  INTEGER NOT NULL,
        sha256      TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        UNIQUE(run_id, kind, path)
    );
    CREATE TABLE IF NOT EXISTS exports (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id          INTEGER NOT NULL REFERENCES runs(id),
        kind            TEXT NOT NULL CHECK (kind IN ('adapter', 'merged')),
        status          TEXT NOT NULL CHECK (status IN (
                            'queued', 'validating', 'running', 'verifying',
                            'completed', 'failed', 'cancelled')),
        dest_path       TEXT NOT NULL,
        staging_path    TEXT,
        size_bytes      INTEGER,
        sha256          TEXT,
        error_code      TEXT,
        error_plain     TEXT,
        log_path        TEXT,
        idempotency_key TEXT UNIQUE,
        created_at      TEXT NOT NULL,
        started_at      TEXT,
        finished_at     TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_exports_run_kind ON exports(run_id, kind, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_exports_single_flight
        ON exports(run_id, kind)
        WHERE status IN ('queued', 'validating', 'running', 'verifying');
    """,
    5: """
    CREATE TABLE IF NOT EXISTS projects (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        name         TEXT NOT NULL,
        goal         TEXT NOT NULL DEFAULT '',
        dataset_stem TEXT,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL,
        archived     INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_name_nocase
        ON projects(name COLLATE NOCASE);
    ALTER TABLE runs ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
    ALTER TABLE exports ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
    CREATE INDEX IF NOT EXISTS idx_runs_project ON runs(project_id);
    CREATE INDEX IF NOT EXISTS idx_exports_project ON exports(project_id);
    """,
    6: """
    ALTER TABLE runs ADD COLUMN sample_rows INTEGER;
    """,
}


def default_data_dir() -> Path:
    """The always-known default app-data directory (no env/pointer override).

    On Windows this is ``%LOCALAPPDATA%\\TuningSea`` — the C: location the
    first-run choice offers by default, and where the small pointer file
    that records a chosen non-default location lives.
    """
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA", "")
        base = Path(local) if local else Path.home() / "AppData" / "Local"
        return base / "TuningSea"
    xdg = os.environ.get("XDG_DATA_HOME", "")
    base = Path(xdg) if xdg else Path.home() / ".local" / "share"
    return base / "tuningsea"


def pointer_path() -> Path:
    """Where the data-location pointer file lives (survives a move).

    Mirrors ``main.cjs`` storagePointerPath(): an explicit TS_STORAGE_POINTER
    wins, then a TS_DATA_DIR test override keeps its pointer inside the test
    directory (tests must never write the real user pointer), else the default
    app-data folder.
    """
    override = os.environ.get("TS_STORAGE_POINTER", "").strip()
    if override:
        return Path(override)
    test_root = os.environ.get("TS_DATA_DIR", "").strip()
    if test_root:
        return Path(test_root) / "storage-location.json"
    return default_data_dir() / "storage-location.json"


def read_pointer() -> dict | None:
    """Parsed storage-location pointer, or None when absent/invalid."""
    try:
        data = json.loads(pointer_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    root = data.get("managed_root")
    if not isinstance(root, str) or not root.strip() or not Path(root).is_absolute():
        return None
    return data


def write_pointer(managed_root: Path | str, data_directory: str | None = None) -> Path:
    """Record the chosen managed root in the pointer file (atomic replace)."""
    target = pointer_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    payload: dict[str, object] = {"managed_root": str(managed_root), "version": 1}
    if data_directory:
        payload["data_directory"] = str(data_directory)
    tmp = target.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    tmp.replace(target)
    return target


def resolve_data_dir() -> Path:
    """App-data directory: TS_DATA_DIR override (tests), else the pointer
    file's chosen location, else the per-user default app data."""
    override = os.environ.get("TS_DATA_DIR", "").strip()
    if override:
        return Path(override)
    pointer = read_pointer()
    if pointer is not None:
        return Path(str(pointer["managed_root"]))
    return default_data_dir()


def cache_root() -> Path:
    """All library caches (HF hub/datasets, torch) live under the data root."""
    return resolve_data_dir() / "cache"


def apply_cache_env(root: Path | None = None, *, force: bool = False) -> dict[str, str]:
    """Point HF/torch cache env vars at ``<data root>/cache`` (idempotent).

    Pre-existing values (Electron main already resolved the same roots, or a
    user deliberately set HF_HOME) are respected unless ``force`` is set —
    the storage-move path forces them onto the new root. Returns the values.
    """
    base = Path(root) if root is not None else resolve_data_dir()
    cache = base / "cache"
    hf_home = cache / "huggingface"
    values = {
        "HF_HOME": str(hf_home),
        "HF_HUB_CACHE": str(hf_home / "hub"),
        "HUGGINGFACE_HUB_CACHE": str(hf_home / "hub"),
        "TRANSFORMERS_CACHE": str(hf_home / "hub"),
        "HF_DATASETS_CACHE": str(hf_home / "datasets"),
        "HF_ASSETS_CACHE": str(hf_home / "assets"),
        "TORCH_HOME": str(cache / "torch"),
        "XDG_CACHE_HOME": str(cache),
    }
    for key, value in values.items():
        if force or not os.environ.get(key, "").strip():
            os.environ[key] = value
    return values


def db_path(data_dir: Path | None = None) -> Path:
    return (data_dir or resolve_data_dir()) / "ts_backend.db"


def connect(data_dir: Path | None = None) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path(data_dir), timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def _split_statements(sql: str) -> list[str]:
    """Split a migration script into single statements (no executescript)."""
    statements: list[str] = []
    pending = ""
    for chunk in sql.splitlines(keepends=True):
        pending += chunk
        if sqlite3.complete_statement(pending):
            statement = pending.strip()
            if statement:
                statements.append(statement)
            pending = ""
    if pending.strip():
        statements.append(pending.strip())
    return statements


def _backup_before_v5(conn: sqlite3.Connection, path: Path) -> Path:
    """Copy the live v4 database beside itself and verify the copy (A5).

    Uses SQLite's backup API after folding the WAL in. The backup is kept
    forever (no automatic cleanup may delete it) and moves with the data
    folder like any other file there. Any failure aborts the migration.
    """
    try:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    except sqlite3.Error:
        pass  # the backup API still copies committed content consistently
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    dest = path.parent / f"ts_backend.db.pre-v5-{stamp}.bak"
    counter = 1
    while dest.exists():
        dest = path.parent / f"ts_backend.db.pre-v5-{stamp}-{counter}.bak"
        counter += 1
    try:
        backup_conn = sqlite3.connect(dest, timeout=30.0)
        try:
            conn.backup(backup_conn)
            integrity = backup_conn.execute("PRAGMA integrity_check").fetchone()[0]
            version = int(backup_conn.execute("PRAGMA user_version").fetchone()[0])
        finally:
            backup_conn.close()
    except (sqlite3.Error, OSError) as exc:
        try:
            dest.unlink(missing_ok=True)
        except OSError:
            pass
        raise RuntimeError(
            "TuningSea couldn't back up your data before updating it, so nothing was changed."
        ) from exc
    if integrity != "ok" or version != 4:
        raise RuntimeError(
            "TuningSea couldn't verify its backup before updating your data, so nothing was changed."
        )
    logger.info("pre-v5 database backup written", extra={"extra": {"backup": str(dest)}})
    return dest


def _backfill_projects(conn: sqlite3.Connection) -> None:
    """One project per existing dataset stem (runs by stem, exports by run)."""
    from ..projects.names import dedupe_project_name, normalize_name_key, sanitize_project_name

    now = datetime.now(UTC).isoformat()
    taken = {
        normalize_name_key(str(row[0]))
        for row in conn.execute("SELECT name FROM projects").fetchall()
    }
    stems = conn.execute(
        "SELECT dataset_stem, MIN(started_at), MIN(id) FROM runs "
        "GROUP BY dataset_stem ORDER BY MIN(started_at) IS NULL, MIN(started_at), MIN(id)"
    ).fetchall()
    for stem_raw, first_started, _first_id in stems:
        stem = str(stem_raw)
        name = dedupe_project_name(sanitize_project_name(stem), taken)
        taken.add(normalize_name_key(name))
        created = str(first_started) if first_started else now
        cursor = conn.execute(
            "INSERT INTO projects(name, goal, dataset_stem, created_at, updated_at, archived) "
            "VALUES (?, '', ?, ?, ?, 0)",
            (name, stem, created, created),
        )
        row_id = cursor.lastrowid
        if row_id is None:
            raise RuntimeError("project migration insert did not return an id")
        conn.execute("UPDATE runs SET project_id = ? WHERE dataset_stem = ?", (int(row_id), stem))
    conn.execute(
        "UPDATE exports SET project_id = (SELECT project_id FROM runs WHERE runs.id = exports.run_id)"
    )


def _initialize_database(app_version: str, data_dir: Path | None = None) -> Path:
    """Create or upgrade the database. Idempotent; forward-only.

    The connection runs with ``isolation_level=None`` and every migration is
    one explicit ``BEGIN IMMEDIATE`` … ``COMMIT`` transaction with statements
    executed one by one, so a failure mid-migration rolls back cleanly. A
    database newer than this build is refused before anything is written.
    """
    target_dir = data_dir or resolve_data_dir()
    target_dir.mkdir(parents=True, exist_ok=True)
    path = target_dir / "ts_backend.db"
    existed_before = path.exists() and path.stat().st_size > 0
    conn = sqlite3.connect(path, timeout=30.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    try:
        current = int(conn.execute("PRAGMA user_version").fetchone()[0])
        if current > SCHEMA_VERSION:
            raise SchemaTooNewError(
                "This data was made by a newer TuningSea. "
                "Nothing was changed."
            )
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys = ON")
        for version in sorted(MIGRATIONS):
            if version <= current:
                continue
            if version == 5 and existed_before:
                # Re-read: a chain starting below 4 has just landed on 4.
                at_five_gate = int(conn.execute("PRAGMA user_version").fetchone()[0])
                if at_five_gate == 4:
                    _backup_before_v5(conn, path)
            sql = MIGRATIONS[version]
            conn.execute("BEGIN IMMEDIATE")
            try:
                for statement in _split_statements(sql):
                    conn.execute(statement)
                if version == 5:
                    _backfill_projects(conn)
                conn.execute(
                    "INSERT INTO schema_migrations(version, applied, sql) VALUES (?, ?, ?)",
                    (version, datetime.now(UTC).isoformat(), sql),
                )
                conn.execute(f"PRAGMA user_version = {version}")
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            logger.info("migration applied", extra={"extra": {"version": version}})

        now = datetime.now(UTC).isoformat()
        row = conn.execute("SELECT app_version, schema_version FROM app WHERE id = 1").fetchone()
        if row is None:
            conn.execute(
                "INSERT INTO app(id, app_version, schema_version, created_at, updated_at) VALUES (1, ?, ?, ?, ?)",
                (app_version, SCHEMA_VERSION, now, now),
            )
        elif row["app_version"] != app_version or int(row["schema_version"]) != SCHEMA_VERSION:
            conn.execute(
                "UPDATE app SET app_version = ?, schema_version = ?, updated_at = ? WHERE id = 1",
                (app_version, SCHEMA_VERSION, now),
            )

        applied = int(conn.execute("PRAGMA user_version").fetchone()[0])
        if applied != SCHEMA_VERSION:
            raise RuntimeError(f"database schema is at version {applied}, expected {SCHEMA_VERSION}")
    finally:
        conn.close()
    return path


def initialize(app_version: str, data_dir: Path | None = None) -> Path:
    """Create or upgrade the database (guarded by migration_in_progress())."""
    with _migration_guard():
        return _initialize_database(app_version, data_dir)
