"""Environment + runner path construction for backend subprocesses.

Subprocesses must never inherit backend secrets (`TS_TOKEN`, the Hugging
Face token) or caller-controlled `PYTHON*` variables. The child receives
only a minimal environment plus an explicit, backend-chosen `PYTHONPATH`
and `TS_RUNNER_PATHS` for its bootstrap.

`runner_paths()` preserves the historical construction order exactly
(downloaded runtime site-packages, bundled runtime when it carries
LlamaFactory, then the app root) and `RUNNER_BOOTSTRAP` preserves the
historical insert-at-head loop semantics. Do not "fix" the precedence
without a packaged embeddable-interpreter proof (TD-02).
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from ..storage.db import resolve_data_dir

APP_ROOT = Path(__file__).resolve().parents[2]

RUNNER_BOOTSTRAP = (
    'for p in json.loads(os.environ.get("TS_RUNNER_PATHS", "[]")):\n'
    "    if p not in sys.path:\n"
    "        sys.path.insert(0, p)\n"
)


def runner_paths(*, include_app_root: bool = True) -> list[str]:
    """Ordered runner search paths: downloaded runtime, bundle, app root."""
    paths = [str(resolve_data_dir() / "runtime" / "site-packages")]
    bundle_runtime = APP_ROOT / "runtime"
    if (bundle_runtime / "llamafactory").is_dir():
        paths.append(str(bundle_runtime))
    if include_app_root:
        paths.append(str(APP_ROOT))
    return paths


def runner_env(paths: list[str]) -> dict[str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PYTHON") and not key.upper().startswith("TS_")
    }
    env["PYTHONUTF8"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(paths)
    env["TS_RUNNER_PATHS"] = json.dumps(paths)
    return env
