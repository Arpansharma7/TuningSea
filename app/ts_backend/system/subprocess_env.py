"""Environment construction for backend subprocesses (training/eval/export).

Subprocesses must never inherit backend secrets (`TS_TOKEN`, the Hugging
Face token) or caller-controlled `PYTHON*` variables. The child receives
only a minimal environment plus an explicit, backend-chosen `PYTHONPATH`
and `TS_RUNNER_PATHS` for its bootstrap.
"""

from __future__ import annotations

import os


def runner_env(paths: list[str]) -> dict[str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PYTHON") and not key.upper().startswith("TS_")
    }
    env["PYTHONUTF8"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(paths)
    env["TS_RUNNER_PATHS"] = __import__("json").dumps(paths)
    return env
