"""Real health check. No fake data."""

from __future__ import annotations

import os
import platform
import time

APP_VERSION = "0.1.0"
SCHEMA_VERSION = 1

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
        # Slice 0: training never runs here; no jobs yet.
        "training_in_process": False,
        "database": False,
    }
