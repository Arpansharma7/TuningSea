"""First-run heavy runtime downloads for packaged installs (packaging spike).

The installer carries the app, its light Python dependencies and an embeddable
CPython. Heavy pieces (CUDA/CPU torch, bitsandbytes) are downloaded into the
app-data folder on first use: resumable HTTP downloads (Range), retries, a
disk-space check before starting, and a plain offline message. Every wheel is
verified against its sha256 and unpacked into
``<app data>/runtime/site-packages``, which is added to ``sys.path`` so the
backend can import the 4-bit stack afterwards.

Nothing here runs training. The torch variant is chosen from the detected
NVIDIA driver and stays a best guess until a real run confirms it.
"""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

from ..observability.logging import get_logger
from ..storage.db import resolve_data_dir
from .hardware import check_internet

logger = get_logger("runtime")

# Resolved wheel URLs, sizes and sha256 (torch from the pinned cu128 index in
# uv.lock; CPU torch + bitsandbytes from PyPI).
PACKAGES: dict[str, dict[str, Any]] = {
    "torch_cuda": {
        "label": "PyTorch (CUDA 12.8)",
        "version": "2.11.0+cu128",
        "url": "https://download-r2.pytorch.org/whl/cu128/torch-2.11.0%2Bcu128-cp313-cp313-win_amd64.whl",
        "sha256": "6f367e62fd81b75cdf23ca4b75ced834d2db2cf98d1588ac935bde345de9de23",
        "size_bytes": 2_753_196_039,
    },
    "torch_cpu": {
        "label": "PyTorch (CPU only)",
        "version": "2.11.0",
        "url": "https://files.pythonhosted.org/packages/66/82/3e3fcdd388fbe54e29fd3f991f36846ff4ac90b0d0181e9c8f7236565f82/torch-2.11.0-cp313-cp313-win_amd64.whl",
        "sha256": "4dda3b3f52d121063a731ddb835f010dc137b920d7fec2778e52f60d8e4bf0cd",
        "size_bytes": 114_555_842,
    },
    "bitsandbytes": {
        "label": "4-bit support (bitsandbytes)",
        "version": "0.50.2",
        "url": "https://files.pythonhosted.org/packages/72/82/742dc27a1feab90c8f87f2ed14e6d72d05f9e1cf764b4d2ba30aa9b4a2cb/bitsandbytes-0.50.2-py3-none-win_amd64.whl",
        "sha256": "c697963c8fda3dcd0d7ebd9b5211ae4067feef7cd06e0350d4e816a434fe683d",
        "size_bytes": 39_096_375,
    },
}

# Minimum NVIDIA driver major for the CUDA 12.8 build - an estimate until a
# real GPU run verifies it (never used for tiering, only for wheel choice).
MIN_CUDA_DRIVER_MAJOR = 570
MIN_FREE_MARGIN_BYTES = 2 * 1024**3
MAX_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 1.0
CHUNK_BYTES = 1024 * 1024

_lock = threading.Lock()
_worker: threading.Thread | None = None
_state: dict[str, Any] = {
    "state": "idle",
    "message": "",
    "package": None,
    "downloaded": 0,
    "total": 0,
    "percent": 0,
    "packages": [],
    "variant": None,
}


def runtime_dir() -> Path:
    return resolve_data_dir() / "runtime"


def site_packages_dir() -> Path:
    return runtime_dir() / "site-packages"


def downloads_dir() -> Path:
    return runtime_dir() / "downloads"


def _marker_path() -> Path:
    return runtime_dir() / "installed.json"


def _disk_free() -> int:
    target = resolve_data_dir()
    target.mkdir(parents=True, exist_ok=True)
    return int(shutil.disk_usage(target).free)


def _gb(value: int | float) -> str:
    return f"{value / 1024**3:.1f} GB"


def driver_version() -> str | None:
    """NVIDIA driver version via nvidia-smi, or None when unavailable."""
    try:
        result = subprocess.run(
            ["nvidia-smi", "--query-gpu=driver_version", "--format=csv,noheader"],
            capture_output=True,
            text=True,
            timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0:
        return None
    first = result.stdout.strip().splitlines()[0].strip() if result.stdout.strip() else ""
    return first or None


def select_torch_variant(gpu_present: bool, driver: str | None) -> dict[str, Any]:
    """Pick the torch wheel from the detected GPU + driver (estimate to verify)."""
    if not gpu_present:
        return {
            "package": "torch_cpu",
            "message": (
                "No NVIDIA graphics card was detected, so the CPU-only build will be used. "
                "Training will be slow."
            ),
        }
    major: int | None = None
    if driver:
        try:
            major = int(driver.split(".")[0])
        except ValueError:
            major = None
    if major is None:
        return {
            "package": "torch_cpu",
            "message": "Could not read the NVIDIA driver version, so the CPU-only build will be used.",
        }
    if major >= MIN_CUDA_DRIVER_MAJOR:
        return {"package": "torch_cuda", "message": f"NVIDIA driver {driver} supports the CUDA 12.8 build."}
    return {
        "package": "torch_cpu",
        "message": (
            f"NVIDIA driver {driver} is too old for the CUDA build - update it. "
            "The CPU-only build will be used until then."
        ),
    }


def _gpu_present() -> bool:
    return shutil.which("nvidia-smi") is not None


def _installed() -> dict[str, Any]:
    try:
        return json.loads(_marker_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _is_installed(name: str) -> bool:
    return name in _installed()


def _set_state(**changes: Any) -> None:
    with _lock:
        _state.update(changes)


def _add_progress(count: int, package: str) -> None:
    with _lock:
        _state["downloaded"] += count
        total = int(_state["total"]) or 1
        _state["percent"] = min(100, round(_state["downloaded"] * 100 / total))
        _state["package"] = package


def status() -> dict[str, Any]:
    """Current download state plus what is installed and what fits on disk."""
    with _lock:
        state = dict(_state)
    state.update(
        {
            "installed": _installed(),
            "site_packages": str(site_packages_dir()),
            "online": bool(check_internet().get("online")),
            "disk_free_bytes": _disk_free(),
            "packages": {
                name: {"label": pkg["label"], "version": pkg["version"], "size_bytes": pkg["size_bytes"]}
                for name, pkg in PACKAGES.items()
            },
        }
    )
    return state


def install(packages: list[str] | None = None) -> dict[str, Any]:
    """Start (or resume) downloading the heavy runtime; returns current status."""
    global _worker
    with _lock:
        if _worker is not None and _worker.is_alive():
            return dict(_state)

    variant = select_torch_variant(_gpu_present(), driver_version())
    names = list(packages) if packages else [variant["package"], "bitsandbytes"]
    # bitsandbytes is useless without torch: always bring the matching torch.
    if any(name == "bitsandbytes" for name in names) and not any(name.startswith("torch") for name in names):
        names.insert(0, variant["package"])
    unknown = [name for name in names if name not in PACKAGES]
    if unknown:
        raise ValueError(f"Unknown package(s): {', '.join(unknown)}")

    missing = [name for name in names if not _is_installed(name)]
    total = sum(int(PACKAGES[name]["size_bytes"]) for name in missing)

    if missing and not check_internet().get("online"):
        _set_state(
            state="offline",
            message="No internet connection. Connect and try again - the download resumes where it stopped.",
            package=None,
            downloaded=0,
            total=total,
            percent=0,
            packages=missing,
            variant=variant,
        )
        return status()
    free = _disk_free()
    if missing and free < total + MIN_FREE_MARGIN_BYTES:
        _set_state(
            state="no_disk",
            message=(
                f"Not enough disk space: {_gb(free)} free, about {_gb(total + MIN_FREE_MARGIN_BYTES)} needed. "
                "Free up space and try again."
            ),
            package=None,
            downloaded=0,
            total=total,
            percent=0,
            packages=missing,
            variant=variant,
        )
        return status()

    _set_state(
        state="downloading" if missing else "ready",
        message=variant["message"] if missing else "4-bit support is already installed.",
        package=None,
        downloaded=0,
        total=total,
        percent=0,
        packages=missing,
        variant=variant,
    )
    if missing:
        _worker = threading.Thread(target=_run, args=(missing,), name="runtime-download", daemon=True)
        _worker.start()
    return status()


def _run(names: list[str]) -> None:
    for name in names:
        pkg = PACKAGES[name]
        _set_state(package=name, message=f"Downloading {pkg['label']}…")
        try:
            wheel = _download(name, pkg)
            _set_state(state="installing", message=f"Installing {pkg['label']}…")
            _extract(wheel)
            _mark_installed(name, pkg)
        except Exception as exc:  # noqa: BLE001 - surfaced in the UI with a retry
            logger.exception("runtime download failed", extra={"extra": {"package": name}})
            _set_state(
                state="error",
                message=f"{pkg['label']} download failed: {exc}. Retry resumes the download.",
                package=name,
            )
            return
    site = str(site_packages_dir())
    if site not in sys.path:
        sys.path.insert(0, site)
    _set_state(state="ready", message="4-bit support is installed. Run the computer check again.", percent=100)


def _download(name: str, pkg: dict[str, Any]) -> Path:
    downloads_dir().mkdir(parents=True, exist_ok=True)
    dest = downloads_dir() / f"{name}-{pkg['version'].replace('+', '_')}.whl"
    part = dest.with_suffix(dest.suffix + ".part")

    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            _fetch_resumable(pkg["url"], part, pkg, name)
            break
        except (OSError, TimeoutError) as exc:
            if attempt == MAX_ATTEMPTS:
                raise RuntimeError(str(exc)) from exc
            logger.warning("download attempt failed; retrying", extra={"extra": {"attempt": attempt}})
            time.sleep(RETRY_DELAY_SECONDS * attempt)

    digest = _sha256(part)
    if digest != pkg["sha256"]:
        part.unlink(missing_ok=True)
        raise RuntimeError("checksum mismatch - the partial file was removed, retry to download again")
    part.replace(dest)
    return dest


def _fetch_resumable(url: str, part: Path, pkg: dict[str, Any], name: str) -> None:
    offset = part.stat().st_size if part.exists() else 0
    if offset > int(pkg["size_bytes"]):
        part.unlink()
        offset = 0
    if offset and offset >= int(pkg["size_bytes"]):
        return
    request = urllib.request.Request(url, headers={"Range": f"bytes={offset}-"} if offset else {})
    with urllib.request.urlopen(request, timeout=30) as response:
        http_status = getattr(response, "status", 200)
        if offset and http_status != 206:
            offset = 0  # server ignored Range: restart this file cleanly
        with part.open("ab" if offset else "wb") as handle:
            while True:
                chunk = response.read(CHUNK_BYTES)
                if not chunk:
                    break
                handle.write(chunk)
                _add_progress(len(chunk), name)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(CHUNK_BYTES), b""):
            digest.update(block)
    return digest.hexdigest()


def _extract(wheel: Path) -> None:
    target = site_packages_dir()
    target.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(wheel) as archive:
        for member in archive.infolist():
            # wheel "scripts" belong in the interpreter's Scripts dir, not here
            if ".data/scripts/" in member.filename:
                continue
            archive.extract(member, target)


def _mark_installed(name: str, pkg: dict[str, Any]) -> None:
    with _lock:
        installed = _installed()
        installed[name] = {
            "version": pkg["version"],
            "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        _marker_path().parent.mkdir(parents=True, exist_ok=True)
        _marker_path().write_text(json.dumps(installed, indent=2), encoding="utf-8")


def _reset_for_tests() -> None:
    global _worker
    with _lock:
        _worker = None
        _state.clear()
        _state.update(
            {
                "state": "idle",
                "message": "",
                "package": None,
                "downloaded": 0,
                "total": 0,
                "percent": 0,
                "packages": [],
                "variant": None,
            }
        )
