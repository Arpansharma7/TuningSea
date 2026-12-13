"""App settings (DESIGN §4: `App/settings`).

Slice 1 has exactly one real, functional setting: `data_directory` — where
TuningSea will store datasets, outputs and checkpoints, and whose volume the
hardware check reports free space for. Unknown keys are rejected rather than
silently ignored; invalid values raise ValueError, which the API layer maps
to a 422 with the standard error envelope.
"""

from __future__ import annotations

import os
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..storage.db import connect, default_data_dir, resolve_data_dir, write_pointer

KNOWN_KEYS = frozenset(
    {"data_directory", "mode", "keep_all_checkpoints", "storage_location_chosen", "active_project_id"}
)
MODES = frozenset({"simple", "advanced"})
_BOOL_KEYS = frozenset({"keep_all_checkpoints", "storage_location_chosen"})


def _default_data_directory() -> str:
    return str(resolve_data_dir())


def validate_settings(payload: dict[str, Any]) -> dict[str, str]:
    """Validate a settings patch. Returns the normalized values to persist."""
    unknown = sorted(set(payload) - KNOWN_KEYS)
    if unknown:
        raise ValueError(f"Unknown setting(s): {', '.join(unknown)}")
    validated: dict[str, str] = {}
    if "data_directory" in payload:
        raw = payload["data_directory"]
        if not isinstance(raw, str) or not raw.strip():
            raise ValueError("data_directory must be a non-empty path string")
        candidate = raw.strip()
        if "\0" in candidate:
            raise ValueError("data_directory contains an invalid character")
        path = Path(candidate)
        if not path.is_absolute():
            raise ValueError("data_directory must be an absolute path (for example C:\\Users\\you\\TuningSea)")
        if path.anchor and not Path(path.anchor).exists():
            raise ValueError(f"Drive or root does not exist: {path.anchor}")
        validated["data_directory"] = str(path)
    if "mode" in payload:
        raw_mode = payload["mode"]
        if raw_mode not in MODES:
            raise ValueError("mode must be 'simple' or 'advanced'")
        validated["mode"] = str(raw_mode)
    for key in sorted(_BOOL_KEYS & payload.keys()):
        raw_bool = payload[key]
        if isinstance(raw_bool, bool):
            validated[key] = "true" if raw_bool else "false"
        elif isinstance(raw_bool, str) and raw_bool.strip().lower() in {"true", "false"}:
            validated[key] = raw_bool.strip().lower()
        else:
            raise ValueError(f"{key} must be true or false")
    if "active_project_id" in payload:
        raw_project = payload["active_project_id"]
        if raw_project is None:
            validated["active_project_id"] = ""  # cleared (row deleted on save)
        elif isinstance(raw_project, bool) or not isinstance(raw_project, int) or raw_project <= 0:
            raise ValueError("active_project_id must be a project number or null")
        else:
            validated["active_project_id"] = str(raw_project)
    return validated


def get_settings() -> dict[str, Any]:
    settings: dict[str, Any] = {
        "data_directory": _default_data_directory(),
        "mode": "simple",
        "keep_all_checkpoints": False,
        "storage_location_chosen": False,
        "active_project_id": None,
        "managed_root": str(resolve_data_dir()),
        "managed_root_is_default": resolve_data_dir() == default_data_dir(),
        "updated_at": None,
    }
    conn = connect()
    try:
        rows = conn.execute("SELECT key, value, updated_at FROM settings ORDER BY key").fetchall()
    finally:
        conn.close()
    for row in rows:
        if row["key"] in KNOWN_KEYS:
            settings[row["key"]] = row["value"]
            settings["updated_at"] = row["updated_at"]
    for key in _BOOL_KEYS:
        settings[key] = str(settings.get(key)).lower() == "true"
    raw_active = settings.get("active_project_id")
    settings["active_project_id"] = (
        int(raw_active) if isinstance(raw_active, str) and raw_active.isdigit() else None
    )
    return settings


def update_settings(payload: dict[str, Any]) -> dict[str, Any]:
    validated = validate_settings(payload)
    if not validated:
        raise ValueError("No settings provided")
    now = datetime.now(UTC).isoformat()
    conn = connect()
    try:
        active_value = validated.get("active_project_id")
        if active_value:
            # The active project must exist and not be archived (checked here
            # because validate_settings stays a pure function).
            try:
                row = conn.execute(
                    "SELECT archived FROM projects WHERE id = ?", (int(active_value),)
                ).fetchone()
            except Exception:  # noqa: BLE001 - pre-v5 database has no projects table
                row = None
            if row is None:
                raise ValueError("Choose a project from the list first, then try again.")
            if int(row[0]) != 0:
                raise ValueError("That project is archived. Unarchive it first.")
        for key, value in validated.items():
            if key == "active_project_id" and value == "":
                conn.execute("DELETE FROM settings WHERE key = 'active_project_id'")
                continue
            conn.execute(
                "INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                (key, value, now),
            )
        conn.commit()
    finally:
        conn.close()
    current = get_settings()
    # Mirror the chosen locations into the pointer file (uninstall and the
    # next boot read it before the DB exists under the new root). Skipped
    # under a TS_DATA_DIR test override unless a pointer path is explicit:
    # tests must never write into the real default app-data folder.
    if not os.environ.get("TS_DATA_DIR", "").strip():
        try:
            write_pointer(current["managed_root"], current["data_directory"])
        except OSError:
            pass  # the DB setting is authoritative; the pointer is a mirror
    return current
