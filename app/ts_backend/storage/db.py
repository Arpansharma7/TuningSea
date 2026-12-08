"""SQLite storage: app-data location, forward-only migrations, connections (DESIGN §4).

The schema grows per slice — slice 1 lands `App`/`settings`/`hardware_snapshot`.
Journal is WAL; `PRAGMA user_version` tracks the schema level; `schema_migrations`
is the audit log. Migrations are forward-only and idempotent to re-run: nothing
ever drops or rewrites user data.
"""

from __future__ import annotations

import os
import sqlite3
from datetime import UTC, datetime
from pathlib import Path

from ..observability.logging import get_logger

logger = get_logger("storage")

# Highest version present in MIGRATIONS.
SCHEMA_VERSION = 4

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
    CREATE TABLE IF NOT EXISTS active_slot (
        slot       INTEGER PRIMARY KEY CHECK (slot = 1),
        kind       TEXT NOT NULL,
        entity_id  INTEGER NOT NULL,
        claimed_at TEXT NOT NULL
    );
    """,
}


def resolve_data_dir() -> Path:
    """App-data directory: TS_DATA_DIR override (tests), else per-user app data."""
    override = os.environ.get("TS_DATA_DIR", "").strip()
    if override:
        return Path(override)
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA", "")
        base = Path(local) if local else Path.home() / "AppData" / "Local"
        return base / "TuningSea"
    xdg = os.environ.get("XDG_DATA_HOME", "")
    base = Path(xdg) if xdg else Path.home() / ".local" / "share"
    return base / "tuningsea"


def db_path(data_dir: Path | None = None) -> Path:
    return (data_dir or resolve_data_dir()) / "ts_backend.db"


def connect(data_dir: Path | None = None) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path(data_dir), timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def initialize(app_version: str, data_dir: Path | None = None) -> Path:
    """Create or upgrade the database. Idempotent; forward-only."""
    target_dir = data_dir or resolve_data_dir()
    target_dir.mkdir(parents=True, exist_ok=True)
    path = target_dir / "ts_backend.db"
    conn = sqlite3.connect(path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        current = int(conn.execute("PRAGMA user_version").fetchone()[0])
        for version in sorted(MIGRATIONS):
            if version <= current:
                continue
            sql = MIGRATIONS[version]
            conn.executescript(sql)
            conn.execute(
                "INSERT INTO schema_migrations(version, applied, sql) VALUES (?, ?, ?)",
                (version, datetime.now(UTC).isoformat(), sql),
            )
            conn.execute(f"PRAGMA user_version = {version}")
            conn.commit()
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
        conn.commit()

        applied = int(conn.execute("PRAGMA user_version").fetchone()[0])
        if applied != SCHEMA_VERSION:
            raise RuntimeError(f"database schema is at version {applied}, expected {SCHEMA_VERSION}")
    finally:
        conn.close()
    return path
