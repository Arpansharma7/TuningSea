"""Real health check. No fake data."""

from __future__ import annotations

import os
import platform
import time

from ..storage.db import SCHEMA_VERSION  # noqa: F401 - single source of truth (storage.db)

# Keep in sync with pyproject.toml [project] version and package.json version.
APP_VERSION = "0.1.0"

START_MONOTONIC = time.monotonic()
START_WALL = time.time()


def health() -> dict[str, object]:
    return {
        "status": "ok",
        "service": "ts_backend",
        "app_version": APP_VERSION,
        "schema_version": SCHEMA_VERSION,
        "pid": os.getpid(),
        "uptime_seconds": round(time.monotonic() - START_MONOTONIC, 3),
        "started_unix": round(START_WALL, 3),
        "bind": {"host": "127.0.0.1", "localhost_only": True},
        "platform": platform.system(),
        "python": platform.python_version(),
        # Training never runs in this process (slice 0+); DB comes up in slice 1
        # (init failure aborts boot, so reaching health means storage is up).
        "training_in_process": False,
        "database": True,
    }
