"""Resumable first-run model downloads from Hugging Face (DESIGN slice 3).

Only allowlist repo ids (catalog.py) can be downloaded, at the pinned
revision. Downloads run on a background thread with progress, HTTP Range
resume, retries, a disk check and an offline message; files already present
at the right size are skipped (offline cache). `trust_remote_code` is never
used: model files are data, executed by transformers/llamafactory loaders
only. Gated models need a token (TS_HF_TOKEN, set by Electron main from the
OS secure store); without one the state explains how to get access.
"""

from __future__ import annotations

import os
import shutil
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from ..observability.logging import get_logger
from ..storage.db import resolve_data_dir
from ..system.hardware import check_internet
from .catalog import get_model

logger = get_logger("models")

HF_BASE_URL = "https://huggingface.co"
MIN_FREE_MARGIN_BYTES = 2 * 1024**3
MAX_ATTEMPTS = 3
CHUNK_BYTES = 1024 * 1024

_lock = threading.Lock()
_worker: threading.Thread | None = None
_cancel = threading.Event()
_state: dict[str, Any] = {
    "state": "idle",
    "message": "",
    "repo_id": None,
    "downloaded": 0,
    "total": 0,
    "percent": 0,
    "quantization": "4bit",
}


class _Cancelled(Exception):
    pass


def models_dir() -> Path:
    return resolve_data_dir() / "models"


def _repo_dir(repo_id: str) -> Path:
    return models_dir() / repo_id


def _disk_free() -> int:
    target = resolve_data_dir()
    target.mkdir(parents=True, exist_ok=True)
    return int(shutil.disk_usage(target).free)


def _gb(value: int | float) -> str:
    return f"{value / 1024**3:.1f} GB"


def _set_state(**changes: Any) -> None:
    with _lock:
        _state.update(changes)


def _add_progress(count: int) -> None:
    with _lock:
        _state["downloaded"] += count
        total = int(_state["total"]) or 1
        _state["percent"] = min(100, round(_state["downloaded"] * 100 / total))


def installed_models() -> dict[str, Any]:
    out: dict[str, Any] = {}
    for model_dir in sorted(models_dir().glob("*/*")) if models_dir().exists() else []:
        repo_id = f"{model_dir.parent.name}/{model_dir.name}"
        model = get_model(repo_id)
        if not model:
            continue
        complete = all(
            (model_dir / f["path"]).exists() and (model_dir / f["path"]).stat().st_size == f["size_bytes"]
            for f in model["files"]
        )
        out[repo_id] = {"downloaded": complete, "path": str(model_dir)}
    return out


def status() -> dict[str, Any]:
    with _lock:
        state = dict(_state)
    state["installed"] = installed_models()
    state["online"] = bool(check_internet().get("online"))
    state["disk_free_bytes"] = _disk_free()
    return state


def start_download(repo_id: str, quantization: str = "4bit") -> dict[str, Any]:
    """Start (or resume) downloading one allowlist model; returns status."""
    global _worker
    with _lock:
        if _worker is not None and _worker.is_alive():
            return dict(_state)
    model = get_model(repo_id)
    if model is None:
        raise ValueError(f"Unknown model: {repo_id}")
    _cancel.clear()
    total = int(model["size_bytes"])
    token = os.environ.get("TS_HF_TOKEN", "").strip()
    if model.get("gated") and not token:
        _set_state(
            state="needs_token",
            message=(
                "This model needs permission from Hugging Face. Create a free account at "
                "huggingface.co/settings/tokens, accept the model license there, copy your token into "
                "Settings → Hugging Face token, then try again."
            ),
            repo_id=repo_id,
            total=total,
            downloaded=0,
            percent=0,
            quantization=quantization,
        )
        return status()
    if not check_internet().get("online"):
        _set_state(
            state="offline",
            message="No internet connection. Connect and try again - the download resumes where it stopped.",
            repo_id=repo_id,
            total=total,
            downloaded=0,
            percent=0,
            quantization=quantization,
        )
        return status()
    free = _disk_free()
    if free < total + MIN_FREE_MARGIN_BYTES:
        _set_state(
            state="no_disk",
            message=(
                f"Not enough disk space: {_gb(free)} free, about {_gb(total + MIN_FREE_MARGIN_BYTES)} needed. "
                "Free up space and try again."
            ),
            repo_id=repo_id,
            total=total,
            downloaded=0,
            percent=0,
            quantization=quantization,
        )
        return status()
    _set_state(
        state="downloading",
        message=f"Downloading {model['display_name']}…",
        repo_id=repo_id,
        total=total,
        downloaded=0,
        percent=0,
        quantization=quantization,
    )
    _worker = threading.Thread(target=_run, args=(model, token), name="model-download", daemon=True)
    _worker.start()
    return status()


def cancel() -> dict[str, Any]:
    """Stop an in-flight model download; partial files are kept for resume."""
    _cancel.set()
    return status()


def _run(model: dict[str, Any], token: str) -> None:
    dest_root = _repo_dir(model["id"])
    dest_root.mkdir(parents=True, exist_ok=True)
    try:
        for file_info in model["files"]:
            if _cancel.is_set():
                raise _Cancelled()
            dest = dest_root / file_info["path"]
            dest.parent.mkdir(parents=True, exist_ok=True)
            expected = int(file_info["size_bytes"])
            if dest.exists() and dest.stat().st_size == expected:
                _add_progress(expected)
                continue
            url = f"{HF_BASE_URL}/{model['id']}/resolve/{model['revision']}/{file_info['path']}"
            _download_file(url, dest, expected, token)
            _set_state(message=f"Downloading {model['display_name']}… {file_info['path']}")
    except _Cancelled:
        _set_state(state="cancelled", message="Download cancelled. Retry resumes where it stopped.")
        return
    except Exception as exc:  # noqa: BLE001 - surfaced in the UI with a retry
        logger.exception("model download failed", extra={"extra": {"repo_id": model["id"]}})
        _set_state(state="error", message=f"Download failed: {exc}. Retry resumes the download.")
        return
    _set_state(state="ready", message=f"{model['display_name']} is ready to use.", percent=100)


def _download_file(url: str, dest: Path, expected: int, token: str) -> None:
    part = dest.with_suffix(dest.suffix + ".part")
    if part.exists():
        _add_progress(min(part.stat().st_size, expected))
    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            offset = part.stat().st_size if part.exists() else 0
            if expected and offset >= expected:
                break
            headers = {"Range": f"bytes={offset}-"} if offset else {}
            if token:
                headers["Authorization"] = f"Bearer {token}"
            request = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(request, timeout=60) as response:
                http_status = getattr(response, "status", 200)
                if offset and http_status != 206:
                    # Server ignored Range: drop our progress credit and restart this file.
                    with _lock:
                        _state["downloaded"] = max(0, int(_state["downloaded"]) - offset)
                    offset = 0
                with part.open("ab" if offset else "wb") as handle:
                    while True:
                        if _cancel.is_set():
                            raise _Cancelled()
                        chunk = (
                            response.read1(CHUNK_BYTES) if hasattr(response, "read1") else response.read(CHUNK_BYTES)
                        )
                        if not chunk:
                            break
                        handle.write(chunk)
                        _add_progress(len(chunk))
            break
        except _Cancelled:
            raise
        except (OSError, urllib.error.URLError, TimeoutError) as exc:
            if attempt == MAX_ATTEMPTS:
                raise RuntimeError(str(exc)) from exc
            time.sleep(1.0 * attempt)
    if expected and part.exists() and part.stat().st_size != expected:
        # A truncated body must not be cached as complete; keep the partial
        # only when it is a prefix we can resume from, else remove it.
        if part.stat().st_size > expected:
            part.unlink(missing_ok=True)
            raise RuntimeError("downloaded file is larger than expected; retry")
    part.replace(dest)


def _reset_for_tests() -> None:
    global _worker
    _cancel.clear()
    with _lock:
        _worker = None
        _state.clear()
        _state.update(
            {
                "state": "idle",
                "message": "",
                "repo_id": None,
                "downloaded": 0,
                "total": 0,
                "percent": 0,
                "quantization": "4bit",
            }
        )
