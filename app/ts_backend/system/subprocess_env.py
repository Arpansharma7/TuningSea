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


_CACHE_ENV_KEYS = (
    "HF_HOME",
    "HF_HUB_CACHE",
    "HUGGINGFACE_HUB_CACHE",
    "TRANSFORMERS_CACHE",
    "HF_DATASETS_CACHE",
    "HF_ASSETS_CACHE",
    "TORCH_HOME",
    "XDG_CACHE_HOME",
)


def runner_env(paths: list[str]) -> dict[str, str]:
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PYTHON")
        and not key.upper().startswith("TS_")
        and key.upper() not in _CACHE_ENV_KEYS
    }
    env["PYTHONUTF8"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(paths)
    env["TS_RUNNER_PATHS"] = json.dumps(paths)
    # Everything heavy follows the chosen data root: caches and temp files
    # for training/eval/export subprocesses live under <root>/cache, never
    # in the per-user C: cache by accident. TS_DATA_DIR pins the child's
    # own root resolution to the same directory the parent resolved.
    root = resolve_data_dir()
    cache = root / "cache"
    hf_home = cache / "huggingface"
    tmp_dir = cache / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    env.update(
        {
            "TS_DATA_DIR": str(root),
            "HF_HOME": str(hf_home),
            "HF_HUB_CACHE": str(hf_home / "hub"),
            "HUGGINGFACE_HUB_CACHE": str(hf_home / "hub"),
            "TRANSFORMERS_CACHE": str(hf_home / "hub"),
            "HF_DATASETS_CACHE": str(hf_home / "datasets"),
            "HF_ASSETS_CACHE": str(hf_home / "assets"),
            "TORCH_HOME": str(cache / "torch"),
            "XDG_CACHE_HOME": str(cache),
            "TEMP": str(tmp_dir),
            "TMP": str(tmp_dir),
            "TMPDIR": str(tmp_dir),
        }
    )
    return env
