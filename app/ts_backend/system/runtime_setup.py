"""First-run heavy runtime downloads for packaged installs (packaging spike).

The installer carries the app, its light Python dependencies and an embeddable
CPython. Heavy pieces (CUDA/CPU torch, bitsandbytes) are downloaded into the
app-data folder on first use: resumable HTTP downloads (Range), retries, a
disk-space check before starting, and a plain offline message. Every wheel is
verified against its sha256 and unpacked into
``<app data>/runtime/site-packages``, which is added to ``sys.path`` so the
backend can import the 4-bit stack afterwards. Installation is also verified
against the *extracted* dist-info versions (see :func:`verify_installed`):
a marker file alone never counts as installed, so a tampered, partial or
stale extraction is repaired by re-downloading only the mismatched pieces.

Nothing here runs training. The torch variant is chosen from the detected
NVIDIA driver and stays a best guess until a real run confirms it.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

from ..observability.logging import get_logger, last_exception_line
from ..storage.db import resolve_data_dir
from .hardware import check_internet
from .subprocess_env import RUNNER_BOOTSTRAP, runner_env, runner_paths

logger = get_logger("runtime")

# Wheel URLs, sizes and sha256 are NEVER hand-written here: they come from
# config/runtime_manifest.json, regenerated from the package indexes by
# scripts/update_runtime_manifest.py (a test fails when the values drift).
MANIFEST_PATH = Path(__file__).resolve().parents[1] / "config" / "runtime_manifest.json"
_SHA256 = re.compile(r"^[0-9a-f]{64}$")


def load_manifest() -> dict[str, dict[str, Any]]:
    document = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    packages = document.get("packages")
    if not isinstance(packages, dict) or not packages:
        raise ValueError("runtime manifest has no packages")
    for name, package in packages.items():
        for key in ("label", "version", "url", "sha256", "size_bytes"):
            if key not in package:
                raise ValueError(f"runtime manifest {name} is missing {key}")
        if not str(package["url"]).startswith("https://"):
            raise ValueError(f"runtime manifest {name}.url must be https")
        if not _SHA256.match(str(package["sha256"])):
            raise ValueError(f"runtime manifest {name}.sha256 is not a sha256 hex digest")
        if not isinstance(package["size_bytes"], int) or package["size_bytes"] <= 0:
            raise ValueError(f"runtime manifest {name}.size_bytes must be a positive integer")
    return packages


PACKAGES: dict[str, dict[str, Any]] = load_manifest()

MIN_FREE_MARGIN_BYTES = 2 * 1024**3
MAX_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 1.0
CHUNK_BYTES = 1024 * 1024

_lock = threading.Lock()
_worker: threading.Thread | None = None
_cancel = threading.Event()
_driver_cache: dict[str, Any] = {"value": None, "at": 0.0}
_state: dict[str, Any] = {
    "state": "idle",
    "message": "",
    "package": None,
    "downloaded": 0,
    "total": 0,
    "percent": 0,
    "packages": [],
    "variant": None,
    "smoke": None,
}


def runtime_dir() -> Path:
    return resolve_data_dir() / "runtime"


def site_packages_dir() -> Path:
    return runtime_dir() / "site-packages"


def downloads_dir() -> Path:
    return runtime_dir() / "downloads"


def _marker_path() -> Path:
    return runtime_dir() / "installed.json"


def _smoke_marker_path() -> Path:
    return runtime_dir() / "smoke.json"


def _read_smoke_result() -> dict[str, Any] | None:
    try:
        data = json.loads(_smoke_marker_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _write_smoke_result(result: dict[str, Any]) -> None:
    try:
        _smoke_marker_path().parent.mkdir(parents=True, exist_ok=True)
        _smoke_marker_path().write_text(json.dumps(result, indent=2), encoding="utf-8")
    except OSError:
        pass  # the in-memory state still carries the result for this session


def _smoke_passed_for_current() -> bool:
    """True only when a past smoke train passed on the current transformers pin."""
    result = _read_smoke_result()
    if not result or not result.get("ok"):
        return False
    transformers = PACKAGES.get("transformers") or {}
    return not transformers or result.get("transformers_version") == transformers.get("version")


def _smoke_needed_for(names: list[str]) -> bool:
    """A full training-runtime install must prove itself with a smoke train.

    Scoped installs that don't include transformers (unit-test fakes, single
    light packages) skip the gate — there is no training stack to prove.
    """
    return "transformers" in PACKAGES and "transformers" in names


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


def _torch_builds() -> list[tuple[str, list[str], int]]:
    """(build, [torch, torchvision, torchaudio], min driver major), newest first."""
    builds: list[tuple[str, list[str], int]] = []
    for suffix in ("cuda", "cu126"):
        names = [f"torch_{suffix}", f"torchvision_{suffix}", f"torchaudio_{suffix}"]
        if all(name in PACKAGES for name in names):
            key = "torch_cuda" if suffix == "cuda" else "torch_cu126"
            builds.append((suffix, names, int(PACKAGES[key].get("min_driver_major") or 0)))
    builds.sort(key=lambda item: item[2], reverse=True)
    return builds


# Manifest keys for the torch wheel variants (all builds). Everything else —
# including torchdata, which an earlier ``startswith("torch")`` filter
# silently dropped from every install — is a training-closure package.
_TORCH_VARIANT_KEYS = frozenset(
    {
        "torch_cuda",
        "torchvision_cuda",
        "torchaudio_cuda",
        "torch_cu126",
        "torchvision_cu126",
        "torchaudio_cu126",
        "torch_cpu",
        "torchvision_cpu",
        "torchaudio_cpu",
    }
)
_TORCH_DIST_NAMES = {
    "torch_cuda": "torch",
    "torch_cu126": "torch",
    "torch_cpu": "torch",
    "torchvision_cuda": "torchvision",
    "torchvision_cu126": "torchvision",
    "torchvision_cpu": "torchvision",
    "torchaudio_cuda": "torchaudio",
    "torchaudio_cu126": "torchaudio",
    "torchaudio_cpu": "torchaudio",
}


def _normalize_dist_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", str(name)).lower()


def _dist_name_for(name: str, entry: Any = None) -> str:
    """Distribution name on disk for a manifest key (marker wins, then torch trio)."""
    if isinstance(entry, dict) and entry.get("dist_name"):
        return _normalize_dist_name(str(entry["dist_name"]))
    if name in _TORCH_DIST_NAMES:
        return _TORCH_DIST_NAMES[name]
    return _normalize_dist_name(name)


def _on_disk_versions() -> dict[str, str]:
    """Normalized dist name -> version, parsed from ``*.dist-info`` directory names."""
    site = site_packages_dir()
    versions: dict[str, str] = {}
    if not site.is_dir():
        return versions
    for info in site.glob("*.dist-info"):
        if not info.is_dir():
            continue
        base = info.name[: -len(".dist-info")]
        dist, sep, version = base.rpartition("-")
        if sep and dist and version:
            versions[_normalize_dist_name(dist)] = version
    return versions


def _on_disk_version(name: str, entry: Any = None) -> str | None:
    return _on_disk_versions().get(_dist_name_for(name, entry))


def verify_installed(names: list[str] | None = None) -> dict[str, dict[str, Any]]:
    """Compare extracted dist-info versions against the manifest, per package.

    This is the runtime's source of truth — the ``installed.json`` marker is
    only a download receipt. ``state`` is ``ok`` | ``missing`` | ``mismatch``.
    """
    wanted = list(names) if names is not None else list(_plan()["packages"])
    installed = _installed()
    versions = _on_disk_versions()
    result: dict[str, dict[str, Any]] = {}
    for name in wanted:
        package = PACKAGES.get(name)
        if package is None:
            continue
        found = versions.get(_dist_name_for(name, installed.get(name)))
        state = "ok" if found == package["version"] else ("missing" if found is None else "mismatch")
        result[name] = {
            "label": package["label"],
            "expected_version": package["version"],
            "found_version": found,
            "ok": state == "ok",
            "state": state,
        }
    return result


def _training_package_names() -> list[str]:
    """Every non-torch-variant manifest package (bitsandbytes + the training closure)."""
    rest = [name for name in PACKAGES if name not in _TORCH_VARIANT_KEYS]
    ordered = (["bitsandbytes"] if "bitsandbytes" in rest else []) + sorted(n for n in rest if n != "bitsandbytes")
    return ordered


def select_torch_variant(gpu_present: bool, driver: str | None) -> dict[str, Any]:
    """Pick the torch wheel trio from the detected GPU + driver (estimate to verify).

    Never falls back to the CPU build silently when a GPU is present: either a
    CUDA build matching the driver is offered, or the user is told exactly
    which driver version to update to.
    """
    cpu_names = [name for name in ("torch_cpu", "torchvision_cpu", "torchaudio_cpu") if name in PACKAGES]
    if not gpu_present:
        return {
            "packages": cpu_names,
            "package": cpu_names[0] if cpu_names else None,
            "build": "cpu",
            "blocked": False,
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
    builds = _torch_builds()
    if major is not None:
        for build, names, minimum in builds:
            if major >= minimum:
                return {
                    "packages": names,
                    "package": names[0],
                    "build": build,
                    "blocked": False,
                    "message": f"NVIDIA driver {driver} supports the {PACKAGES[names[0]]['version']} build.",
                }
    minimum = builds[0][2] if builds else 0
    if major is None:
        message = f"Could not read your NVIDIA driver version. Update the driver to {minimum} or newer, then try again."
    else:
        message = (
            f"Your NVIDIA driver ({driver}) is too old for GPU training. "
            f"Update it to {minimum} or newer, then try again."
        )
    return {"packages": [], "package": None, "build": None, "blocked": True, "message": message}


def _gpu_present() -> bool:
    return shutil.which("nvidia-smi") is not None


def _installed() -> dict[str, Any]:
    try:
        return json.loads(_marker_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _is_installed(name: str) -> bool:
    """Installed means: marker matches AND the extracted dist-info version matches.

    A lock/manifest update that changes one wheel therefore re-downloads only
    that piece; everything else stays (the runtime lives in app data, outside
    the installer, so app updates never touch it).

    Markers written before sha256 was recorded are migrated in place when the
    version still matches, instead of forcing a full re-download after an app
    update.
    """
    entry = _installed().get(name)
    if not isinstance(entry, dict):
        return False
    package = PACKAGES.get(name) or {}
    expected = package.get("sha256")
    if not expected or entry.get("version") != package.get("version"):
        return False
    # The marker is a receipt, not proof: the extracted dist-info must also
    # carry the manifest version. Without this, a stale/tampered extraction
    # (or a manifest bump) reads as "installed" forever.
    if _on_disk_version(name, entry) != package.get("version"):
        return False
    if entry.get("sha256") == expected:
        return True
    if not entry.get("sha256"):
        with _lock:
            installed = _installed()
            current = installed.get(name)
            if isinstance(current, dict) and current.get("version") == package.get("version"):
                current["sha256"] = expected
                _marker_path().parent.mkdir(parents=True, exist_ok=True)
                _marker_path().write_text(json.dumps(installed, indent=2), encoding="utf-8")
        return True
    return False


def ensure_runtime_path() -> bool:
    """Put the downloaded runtime on sys.path when it exists (survives restarts)."""
    site = str(site_packages_dir())
    if site_packages_dir().is_dir() and site not in sys.path:
        sys.path.insert(0, site)
        return True
    return False


def _set_state(**changes: Any) -> None:
    with _lock:
        _state.update(changes)


def _add_progress(count: int, package: str) -> None:
    with _lock:
        _state["downloaded"] += count
        total = int(_state["total"]) or 1
        _state["percent"] = min(100, round(_state["downloaded"] * 100 / total))
        _state["package"] = package


def _driver_cached() -> str | None:
    """Driver version, cached for a minute (status is polled once a second)."""
    now = time.monotonic()
    if now - float(_driver_cache["at"]) > 60.0:
        _driver_cache["value"] = driver_version()
        _driver_cache["at"] = now
    return _driver_cache["value"]


def _part_path(name: str, pkg: dict[str, Any]) -> Path:
    dest = downloads_dir() / f"{name}-{pkg['version'].replace('+', '_')}.whl"
    return dest.with_suffix(dest.suffix + ".part")


def _remaining_bytes(name: str) -> int:
    """Bytes still to transfer for one package, credit for any partial file."""
    pkg = PACKAGES[name]
    part = _part_path(name, pkg)
    have = part.stat().st_size if part.exists() else 0
    return max(0, int(pkg["size_bytes"]) - have)


def _plan() -> dict[str, Any]:
    """What the next install would do - shown to the user before consenting."""
    variant = select_torch_variant(_gpu_present(), _driver_cached())
    names = list(variant.get("packages") or []) + _training_package_names()
    names = [name for name in names if name in PACKAGES]
    missing = [name for name in names if not _is_installed(name)]
    return {
        "variant": variant,
        "blocked": bool(variant.get("blocked")),
        "packages": names,
        "missing": missing,
        "total_bytes": sum(_remaining_bytes(name) for name in missing),
        "full_bytes": sum(int(PACKAGES[name]["size_bytes"]) for name in missing),
    }


def status() -> dict[str, Any]:
    """Current download state plus what is installed and what fits on disk."""
    with _lock:
        state = dict(_state)
    if state.get("smoke") is None:
        state["smoke"] = _read_smoke_result()
    plan = _plan()
    state.update(
        {
            "installed": _installed(),
            "site_packages": str(site_packages_dir()),
            "online": bool(check_internet().get("online")),
            "disk_free_bytes": _disk_free(),
            "plan": plan,
            "verification": verify_installed(plan["packages"]),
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

    _cancel.clear()
    variant = select_torch_variant(_gpu_present(), _driver_cached())
    if packages is None or "bitsandbytes" in packages:
        # The button asks for 4-bit support; that means the whole training
        # runtime: matching torch trio + bitsandbytes + the training closure.
        names = list(variant.get("packages") or []) + _training_package_names()
    else:
        names = list(packages)
    needs_torch = any(name in _TORCH_VARIANT_KEYS for name in names) or "bitsandbytes" in names
    if variant["blocked"] and needs_torch:
        _set_state(
            state="driver_too_old",
            message=variant["message"],
            package=None,
            total=0,
            percent=0,
            variant=variant,
        )
        return status()
    if "bitsandbytes" in names and not any(name in _TORCH_VARIANT_KEYS for name in names):
        names = list(variant.get("packages") or []) + names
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

    # "Ready" requires proof, not just downloads: a full install must pass the
    # gradient-checkpointing smoke train first (see run_smoke_training).
    smoke_needed = _smoke_needed_for(names) and (bool(missing) or not _smoke_passed_for_current())
    _set_state(
        state="downloading" if missing else ("smoke_testing" if smoke_needed else "ready"),
        message=(
            variant["message"]
            if missing
            else ("Checking training works…" if smoke_needed else "4-bit support is already installed.")
        ),
        package=None,
        downloaded=0,
        total=total,
        percent=0,
        packages=missing,
        variant=variant,
    )
    if missing or smoke_needed:
        _worker = threading.Thread(
            target=_run, args=(missing,), kwargs={"smoke": smoke_needed}, name="runtime-download", daemon=True
        )
        _worker.start()
    return status()


def cancel() -> dict[str, Any]:
    """Stop an in-flight download; the partial file is kept so retry resumes."""
    _cancel.set()
    return status()


class _Cancelled(Exception):
    pass


def _run(names: list[str], smoke: bool = False) -> None:
    for name in names:
        if _cancel.is_set():
            _set_state(state="cancelled", message="Download cancelled. Retry resumes where it stopped.")
            return
        pkg = PACKAGES[name]
        _set_state(package=name, message=f"Downloading {pkg['label']}…")
        try:
            wheel = _download(name, pkg)
            _set_state(state="installing", message=f"Installing {pkg['label']}…")
            dist_name, _dist_version = _wheel_dist_info(wheel) or (_dist_name_for(name), pkg["version"])
            _extract(wheel, dist_name)
            _mark_installed(name, pkg, dist_name)
        except _Cancelled:
            _set_state(state="cancelled", message="Download cancelled. Retry resumes where it stopped.")
            return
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
    # The hardware check caches its torch probe; forget the pre-install
    # "torch missing" answer so the next check sees the downloaded runtime.
    try:
        from .hardware import collect_torch

        collect_torch.cache_clear()
    except Exception:  # noqa: BLE001 - cache invalidation is best-effort
        pass
    # Verify what actually landed on disk before declaring success: the
    # download receipt (marker) is not proof the extracted version matches.
    mismatched = [name for name, result in verify_installed(names).items() if not result["ok"]]
    if mismatched:
        labels = ", ".join(str(PACKAGES[name]["label"]) for name in mismatched)
        _set_state(
            state="error",
            message=f"Some installed parts don't match the expected versions ({labels}). Use Fix to repair them.",
            package=mismatched[0],
            percent=100,
        )
        return
    if smoke:
        _set_state(state="smoke_testing", message="Checking training works…", package=None, percent=100)
        result = run_smoke_training()
        result["transformers_version"] = (PACKAGES.get("transformers") or {}).get("version")
        result["checked_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        _write_smoke_result(result)
        if not result.get("ok"):
            reason = str(result.get("error") or "the training check failed")
            logger.warning("runtime smoke training failed", extra={"extra": {"reason": reason}})
            _set_state(
                state="smoke_failed",
                message=f"Training check failed: {reason} Use Fix to repair the training parts.",
                package=None,
                percent=100,
                smoke=result,
            )
            return
        _set_state(smoke=result)
    # Installed + verified: the downloaded wheels/partials are pure temp
    # files now (the marker is keyed by sha256, so a later repair simply
    # re-downloads a changed/mismatched piece). Delete them so the first-run
    # download does not leave a second full copy of the runtime on disk.
    cleanup_temp_files()
    _set_state(
        state="ready",
        message=(
            "4-bit support is installed and training was checked on this computer."
            if smoke
            else "4-bit support is installed. Run the computer check again."
        ),
        percent=100,
    )


def cleanup_temp_files() -> int:
    """Delete downloaded wheels + partials in the runtime downloads folder.

    Returns freed bytes. Only called after a verified install (never while
    a download could still resume from a .part file).
    """
    folder = downloads_dir()
    freed = 0
    if not folder.is_dir():
        return 0
    for entry in folder.iterdir():
        if entry.is_file() and (entry.suffix == ".whl" or entry.name.endswith(".whl.part")):
            try:
                freed += int(entry.stat().st_size)
                entry.unlink()
            except OSError:
                continue
    if freed:
        logger.info("runtime temp files deleted", extra={"extra": {"freed_bytes": freed}})
    return freed


def _download(name: str, pkg: dict[str, Any]) -> Path:
    downloads_dir().mkdir(parents=True, exist_ok=True)
    dest = downloads_dir() / f"{name}-{pkg['version'].replace('+', '_')}.whl"
    part = _part_path(name, pkg)
    # Credit already-downloaded bytes so progress/percent stay truthful on resume.
    if part.exists():
        _add_progress(min(part.stat().st_size, int(pkg["size_bytes"])), name)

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
                if _cancel.is_set():
                    raise _Cancelled()
                # read1 returns after a single recv, so a stalled/trickling
                # connection surfaces as a socket timeout instead of hanging
                # forever waiting to fill a full buffer.
                chunk = response.read1(CHUNK_BYTES) if hasattr(response, "read1") else response.read(CHUNK_BYTES)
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


def _wheel_dist_info(wheel: Path) -> tuple[str, str] | None:
    """(dist name, version) from the wheel's own METADATA, or None."""
    try:
        with zipfile.ZipFile(wheel) as archive:
            for member in archive.namelist():
                if member.endswith(".dist-info/METADATA"):
                    text = archive.read(member).decode("utf-8", "replace")
                    name = version = ""
                    for line in text.splitlines():
                        if line.startswith("Name:"):
                            name = line.split(":", 1)[1].strip()
                        elif line.startswith("Version:"):
                            version = line.split(":", 1)[1].strip()
                        if name and version:
                            return name, version
                    return None
    except (OSError, zipfile.BadZipFile):
        return None
    return None


def _remove_installed_files(dist_name: str) -> None:
    """Remove a package's previously extracted files (via its RECORD) before repair.

    Extracting over the top of an older version leaves stale modules behind;
    deleting the RECORD-listed files (and the dist-info itself) first makes a
    repair a clean replacement instead of a merge.
    """
    site = site_packages_dir()
    if not site.is_dir():
        return
    site_resolved = site.resolve()
    wanted = _normalize_dist_name(dist_name)
    for info in list(site.glob("*.dist-info")):
        if not info.is_dir():
            continue
        base = info.name[: -len(".dist-info")]
        dist, sep, _version = base.rpartition("-")
        if not sep or _normalize_dist_name(dist) != wanted:
            continue
        record = info / "RECORD"
        affected_parents: set[Path] = set()
        if record.is_file():
            try:
                lines = record.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                lines = []
            for line in lines:
                relative = line.split(",", 1)[0].strip()
                if not relative or relative.startswith(("/", "\\")) or ".." in Path(relative).parts:
                    continue
                target = site / relative
                try:
                    if target.is_file() and target.resolve().is_relative_to(site_resolved):
                        target.unlink(missing_ok=True)
                        affected_parents.add(target.parent)
                except OSError:
                    continue
        shutil.rmtree(info, ignore_errors=True)
        # Prune directories left empty by the removal (never the site root).
        for parent in sorted(affected_parents, key=lambda p: len(str(p)), reverse=True):
            current = parent
            while current != site and current.is_relative_to(site):
                try:
                    current.rmdir()
                except OSError:
                    break
                current = current.parent


def _extract(wheel: Path, dist_name: str | None = None) -> None:
    target = site_packages_dir()
    target.mkdir(parents=True, exist_ok=True)
    if dist_name:
        _remove_installed_files(dist_name)
    with zipfile.ZipFile(wheel) as archive:
        for member in archive.infolist():
            # wheel "scripts" belong in the interpreter's Scripts dir, not here
            if ".data/scripts/" in member.filename:
                continue
            archive.extract(member, target)


def _mark_installed(name: str, pkg: dict[str, Any], dist_name: str | None = None) -> None:
    with _lock:
        installed = _installed()
        entry: dict[str, Any] = {
            "version": pkg["version"],
            "sha256": pkg["sha256"],
            "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        if dist_name:
            entry["dist_name"] = dist_name
        installed[name] = entry
        _marker_path().parent.mkdir(parents=True, exist_ok=True)
        _marker_path().write_text(json.dumps(installed, indent=2), encoding="utf-8")


def _spike_yaml(stage: Path, cuda: bool) -> Path:
    quant = "quantization_bit: 4\n" if cuda else ""
    precision = "fp16: true\n" if cuda else "fp16: false\nbf16: false\n"
    yaml_path = stage / "train.yaml"
    yaml_path.write_text(
        f"""do_train: true
model_name_or_path: {(stage / 'tiny-model').as_posix()}
dataset: tiny_spike
dataset_dir: {(stage / 'data').as_posix()}
template: default
cutoff_len: 64
max_samples: 16
per_device_train_batch_size: 2
gradient_accumulation_steps: 1
learning_rate: 0.001
num_train_epochs: 1.0
logging_steps: 1
save_strategy: epoch
output_dir: {(stage / 'out').as_posix()}
overwrite_output_dir: true
{precision}{quant}optim: adamw_torch
report_to: []
logging_first_step: true
""",
        encoding="utf-8",
    )
    return yaml_path


def _tiny_rows() -> list[dict[str, str]]:
    return [
        {"instruction": "Say hello", "output": "hello there"},
        {"instruction": "Add one and one", "output": "two"},
        {"instruction": "Name a color", "output": "the sky is blue"},
        {"instruction": "Say goodbye", "output": "goodbye now"},
    ] * 4


def _build_tiny_stage(stage: Path, dataset_name: str) -> bool:
    """Write a tiny random Llama + tokenizer + 16-row dataset under `stage`.

    Returns whether CUDA is available. Raises ImportError when the training
    runtime is not importable in this process.
    """
    import torch
    from tokenizers import Tokenizer, models, pre_tokenizers
    from transformers import LlamaConfig, LlamaForCausalLM, PreTrainedTokenizerFast

    cuda = bool(torch.cuda.is_available())
    rows = _tiny_rows()
    (stage / "data").mkdir(parents=True, exist_ok=True)
    (stage / "tiny-model").mkdir(parents=True, exist_ok=True)
    (stage / "data" / "tiny.jsonl").write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
    (stage / "data" / "dataset_info.json").write_text(
        json.dumps(
            {
                dataset_name: {
                    "file_name": "tiny.jsonl",
                    "formatting": "alpaca",
                    "columns": {"prompt": "instruction", "response": "output"},
                }
            }
        ),
        encoding="utf-8",
    )
    words = sorted({w for r in rows for w in (r["instruction"] + " " + r["output"]).split()})
    vocab = {"[PAD]": 0, "[UNK]": 1, "[BOS]": 2, "[EOS]": 3}
    vocab.update({w: i + 4 for i, w in enumerate(words)} | {"<s>": 2, "</s>": 3})
    tokenizer = Tokenizer(models.WordLevel(vocab=vocab, unk_token="[UNK]"))
    tokenizer.pre_tokenizer = pre_tokenizers.Whitespace()
    fast = PreTrainedTokenizerFast(
        tokenizer_object=tokenizer, pad_token="[PAD]", unk_token="[UNK]", bos_token="[BOS]", eos_token="[EOS]"
    )
    fast.save_pretrained(stage / "tiny-model")
    config = LlamaConfig(
        vocab_size=len(vocab),
        hidden_size=64,
        intermediate_size=128,
        num_hidden_layers=2,
        num_attention_heads=4,
        num_key_value_heads=4,
        max_position_embeddings=128,
    )
    LlamaForCausalLM(config).save_pretrained(stage / "tiny-model")
    return cuda


def run_spike_training() -> dict[str, Any]:
    """Tiny LlamaFactory run_exp through a subprocess (packaging-spike proof).

    Builds a random tiny Llama + tokenizer + 16-row dataset under app data,
    then runs llamafactory-cli train (4-bit when CUDA is available, plain
    full-precision on CPU). Returns loss lines, artifacts and log tails.
    """
    ensure_runtime_path()
    stage = resolve_data_dir() / "spike-training"
    if stage.exists():
        shutil.rmtree(stage)

    try:
        cuda = _build_tiny_stage(stage, "tiny_spike")
        import torch
    except ImportError as exc:
        return {"ok": False, "error": f"training runtime is not installed yet ({exc})", "stage_dir": str(stage)}

    yaml_path = _spike_yaml(stage, cuda)
    # Spike variant: same ordered paths, minus the app root (the child only
    # needs LlamaFactory CLI, and bootstraps sys.path order-preservingly).
    paths = runner_paths(include_app_root=False)
    env = runner_env(paths)

    # The embeddable interpreter ignores PYTHONPATH when a _pth file is present,
    # so the child bootstraps its own sys.path (runtime site-packages first).
    bootstrap = (
        "import sys; "
        f"sys.path[:0] = {paths!r}; "
        "from llamafactory.cli import main; main()"
    )
    result = subprocess.run(
        [sys.executable, "-X", "utf8", "-c", bootstrap, "train", str(yaml_path)],
        capture_output=True,
        text=True,
        timeout=1800,
        cwd=str(stage),
        env=env,
    )
    combined = (result.stdout or "") + (result.stderr or "")
    loss_lines = [ln.strip() for ln in combined.splitlines() if "'loss'" in ln][-8:]
    artifacts = sorted(
        str(p.relative_to(stage)) for p in (stage / "out").rglob("*") if p.is_file()
    ) if (stage / "out").exists() else []
    return {
        "ok": result.returncode == 0 and bool(loss_lines),
        "exit_code": result.returncode,
        "cuda": cuda,
        "torch_version": torch.__version__,
        "loss_lines": loss_lines,
        "artifacts": artifacts,
        "stage_dir": str(stage),
        "stdout_tail": (result.stdout or "")[-2000:],
        "stderr_tail": (result.stderr or "")[-2000:],
    }


SMOKE_RUNNER_TEMPLATE = (
    """import json
import os
import sys
from pathlib import Path

"""
    + RUNNER_BOOTSTRAP
    + '''
from llamafactory.train.tuner import run_exp  # noqa: E402

job_file = Path(sys.argv[1])
payload = json.loads(job_file.read_text(encoding="utf-8"))
run_exp(payload["args"])
'''
)


def run_smoke_training() -> dict[str, Any]:
    """Two-step proof train through the exact user code path, GC on.

    Builds the same tiny stage as the spike, then runs a subprocess with a
    ``run_exp`` args payload carrying ``gradient_checkpointing: True`` (the
    Guided low/medium setting that crash-looped on transformers 5.17) and
    ``max_steps: 2`` — the smallest run that still exercises
    ``Trainer.train()``'s gradient-checkpointing call against LlamaFactory's
    monkey-patch. Only a verified-ok result lets the installer say "ready".
    """
    ensure_runtime_path()
    stage = resolve_data_dir() / "smoke-training"
    if stage.exists():
        shutil.rmtree(stage)
    try:
        cuda = _build_tiny_stage(stage, "tiny_smoke")
        import torch
    except ImportError as exc:
        return {"ok": False, "error": f"training parts are missing ({exc})", "stage_dir": str(stage)}
    except Exception as exc:  # noqa: BLE001 - plain reason for the UI
        return {"ok": False, "error": str(exc)[:300], "stage_dir": str(stage)}

    args: dict[str, Any] = {
        "stage": "sft",
        "do_train": True,
        "model_name_or_path": str(stage / "tiny-model"),
        "dataset": "tiny_smoke",
        "dataset_dir": str(stage / "data"),
        "template": "default",
        "cutoff_len": 64,
        "max_steps": 2,
        "per_device_train_batch_size": 2,
        "gradient_accumulation_steps": 1,
        "learning_rate": 0.001,
        "logging_steps": 1,
        "save_strategy": "steps",
        "save_steps": 2,
        "output_dir": str(stage / "out"),
        "overwrite_output_dir": True,
        "report_to": [],
        "logging_first_step": True,
        "optim": "adamw_torch",
        "gradient_checkpointing": True,
        "fp16": bool(cuda),
        "bf16": False,
    }
    if cuda:
        args["quantization_bit"] = 4
    payload_path = stage / "smoke_job.json"
    payload_path.write_text(json.dumps({"args": args}), encoding="utf-8")
    runner = stage / "smoke_runner.py"
    runner.write_text(SMOKE_RUNNER_TEMPLATE, encoding="utf-8")

    paths = runner_paths()
    env = runner_env(paths)
    try:
        result = subprocess.run(
            [sys.executable, "-X", "utf8", str(runner), str(payload_path)],
            capture_output=True,
            text=True,
            timeout=900,
            cwd=str(stage),
            env=env,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "the training check timed out", "stage_dir": str(stage), "cuda": cuda}
    combined = (result.stdout or "") + (result.stderr or "")
    loss_lines = [ln.strip() for ln in combined.splitlines() if "'loss'" in ln][-4:]
    ok = result.returncode == 0 and bool(loss_lines)
    failure = None
    if not ok:
        failure = last_exception_line(combined) or "training ended without learning steps"
    return {
        "ok": ok,
        "error": failure,
        "exit_code": result.returncode,
        "cuda": cuda,
        "torch_version": torch.__version__,
        "loss_lines": loss_lines,
        "stage_dir": str(stage),
    }


def _reset_for_tests() -> None:
    global _worker
    _cancel.clear()
    _driver_cache["at"] = 0.0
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
                "smoke": None,
            }
        )
