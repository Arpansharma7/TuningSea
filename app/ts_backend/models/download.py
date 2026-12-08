"""Resumable first-run model downloads from Hugging Face (DESIGN slice 3).

Only allowlist repo ids (catalog.py) can be downloaded, at the pinned
revision. Downloads run on a background thread with progress, HTTP Range
resume, retries, a disk check and an offline message; files already present
at the right size are skipped (offline cache). Files with a recorded sha256
(catalog, from HF LFS) are hash-verified after download, when skipping a
present file, and in installed_models(); size alone suffices only for
legacy catalog entries without a hash. `trust_remote_code` is never
used: model files are data, executed by transformers/llamafactory loaders
only. Gated models need a token (TS_HF_TOKEN, set by Electron main from the
OS secure store); without one the state explains how to get access.
"""

from __future__ import annotations

import hashlib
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

# Actual per-file digests, keyed by path -> (size, mtime_ns, sha256). Caching
# by (size, mtime) keeps repeat status polls / preflight checks from
# re-hashing multi-GB weights; a rewritten file changes mtime and re-hashes.
_hash_cache: dict[str, tuple[int, int, str]] = {}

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
_token_override: str | None = None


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


def _sha256_of(path: Path) -> str:
    """Hex sha256 of a file's actual bytes (cached by path/size/mtime)."""
    try:
        stat = path.stat()
    except OSError:
        return ""
    key = str(path)
    cached = _hash_cache.get(key)
    if cached is not None and cached[0] == stat.st_size and cached[1] == stat.st_mtime_ns:
        return cached[2]
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK_BYTES), b""):
            hasher.update(chunk)
    digest = hasher.hexdigest()
    _hash_cache[key] = (stat.st_size, stat.st_mtime_ns, digest)
    return digest


def _expected_sha256(file_info: dict[str, Any]) -> str | None:
    sha = str(file_info.get("sha256") or "").strip().lower()
    return sha or None


def _file_matches(dest: Path, file_info: dict[str, Any]) -> bool:
    """Present at the catalogued size and, when a sha256 is recorded, by hash.

    Size alone is sufficient only for legacy entries without a recorded
    hash; a same-size corrupt file never passes when a hash is known.
    """
    try:
        if not dest.exists() or dest.stat().st_size != int(file_info["size_bytes"]):
            return False
    except OSError:
        return False
    expected_sha = _expected_sha256(file_info)
    if expected_sha is None:
        return True
    return _sha256_of(dest) == expected_sha


def _set_state(**changes: Any) -> None:
    with _lock:
        _state.update(changes)


def set_hf_token(token: str) -> bool:
    """Store a live HF token delivered by Electron main after a Settings save.

    The backend's spawn-time environment cannot change, so main pushes new
    tokens here over its authenticated localhost endpoint. This value lives
    only in backend memory, is never logged or returned, and subprocess
    runners strip ``TS_*`` variables so it cannot leak into training/eval.
    """
    global _token_override
    cleaned = token.strip() if isinstance(token, str) else ""
    with _lock:
        _token_override = cleaned or None
    return bool(cleaned)


def _hf_token() -> str:
    with _lock:
        override = _token_override
    if override:
        return override
    return os.environ.get("TS_HF_TOKEN", "").strip()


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
        complete = all(_file_matches(model_dir / f["path"], f) for f in model["files"])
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
    token = _hf_token()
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
            if _file_matches(dest, file_info):
                _add_progress(expected)
                continue
            url = f"{HF_BASE_URL}/{model['id']}/resolve/{model['revision']}/{file_info['path']}"
            _download_file(url, dest, expected, token, _expected_sha256(file_info))
            _set_state(message=f"Downloading {model['display_name']}… {file_info['path']}")
    except _Cancelled:
        _set_state(state="cancelled", message="Download cancelled. Retry resumes where it stopped.")
        return
    except Exception as exc:  # noqa: BLE001 - surfaced in the UI with a retry
        logger.exception("model download failed", extra={"extra": {"repo_id": model["id"]}})
        _set_state(state="error", message=f"Download failed: {exc}. Retry resumes the download.")
        return
    _set_state(state="ready", message=f"{model['display_name']} is ready to use.", percent=100)


def _download_file(
    url: str, dest: Path, expected: int, token: str, expected_sha256: str | None = None
) -> None:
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
        if expected_sha256 is not None:
            # Hash-recorded file arrived short: keep the partial prefix for
            # resume, but never install it as if it were complete.
            raise RuntimeError("downloaded file is incomplete; retry resumes the download")
    part.replace(dest)
    if expected_sha256 is not None and _sha256_of(dest) != expected_sha256:
        # Same-size corruption (bit flip, wrong bytes, padded-truncated
        # body): do not leave the bad file masquerading as installed. Status
        # polls may briefly hold the file open to hash it on Windows, so
        # retry the unlink instead of surfacing a raw locking error.
        message = f"sha256 mismatch for {dest.name}: downloaded file does not match the catalog hash; retry"
        for attempt in range(5):
            try:
                dest.unlink(missing_ok=True)
                break
            except PermissionError as exc:
                if attempt == 4:
                    raise RuntimeError(message) from exc
                time.sleep(0.05 * (attempt + 1))
        _hash_cache.pop(str(dest), None)
        raise RuntimeError(message)


def _reset_for_tests() -> None:
    global _worker, _token_override
    _cancel.clear()
    _hash_cache.clear()
    with _lock:
        _worker = None
        _token_override = None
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
