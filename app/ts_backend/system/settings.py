"""App settings (DESIGN §4: `App/settings`).

Slice 1 has exactly one real, functional setting: `data_directory` — where
TuningSea will store datasets, outputs and checkpoints, and whose volume the
hardware check reports free space for. Unknown keys are rejected rather than
silently ignored; invalid values raise ValueError, which the API layer maps
to a 422 with the standard error envelope.
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..storage.db import connect, resolve_data_dir

KNOWN_KEYS = frozenset({"data_directory", "mode"})
MODES = frozenset({"simple", "advanced"})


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
    return validated


def get_settings() -> dict[str, Any]:
    settings: dict[str, Any] = {"data_directory": _default_data_directory(), "mode": "simple", "updated_at": None}
    conn = connect()
    try:
        rows = conn.execute("SELECT key, value, updated_at FROM settings ORDER BY key").fetchall()
    finally:
        conn.close()
    for row in rows:
        if row["key"] in KNOWN_KEYS:
            settings[row["key"]] = row["value"]
            settings["updated_at"] = row["updated_at"]
    return settings


def update_settings(payload: dict[str, Any]) -> dict[str, Any]:
    validated = validate_settings(payload)
    if not validated:
        raise ValueError("No settings provided")
    now = datetime.now(UTC).isoformat()
    conn = connect()
    try:
        for key, value in validated.items():
            conn.execute(
                "INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                (key, value, now),
            )
        conn.commit()
    finally:
        conn.close()
    return get_settings()
