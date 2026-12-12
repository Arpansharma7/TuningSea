"""Real hardware detection for GET /v1/system/hardware (DESIGN §3.1).

Measured, never hard-coded: RAM/CPU/disk via psutil, GPU via nvidia-smi plus
torch.cuda, OS via platform/registry, internet via a socket probe. The GPU
model name is display-only - tiering uses measured VRAM only
(`machine_sense.classify`). torch and bitsandbytes imports are lazy and
cached because both are heavy; any import failure degrades to an honest
reported state instead of raising.
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import os
import platform
import shutil
import socket
import subprocess
import time
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from typing import Any

import psutil

from ..storage.db import SCHEMA_VERSION, connect, resolve_data_dir
from .machine_sense import classify
from .settings import get_settings

_MIB = 1024**2
_INTERNET_CACHE_SECONDS = 60.0
_INTERNET_HOST = "huggingface.co"
_INTERNET_PORT = 443

# Cache only the default probe (explicit host/port calls are tests/diagnostics).
_internet_cache: dict[str, Any] = {"result": None, "at": 0.0}


def collect_ram() -> dict[str, int]:
    memory = psutil.virtual_memory()
    return {
        "total_bytes": int(memory.total),
        "available_bytes": int(memory.available),
        "used_bytes": int(memory.total - memory.available),
    }


def collect_cpu() -> dict[str, Any]:
    return {
        "model": platform.processor() or platform.machine(),
        "logical_cores": psutil.cpu_count(logical=True) or 0,
        "physical_cores": psutil.cpu_count(logical=False),
    }


def collect_os() -> dict[str, Any]:
    info: dict[str, Any] = {
        "system": platform.system(),
        "release": platform.release(),
        "version": platform.version(),
        "machine": platform.machine(),
    }
    if os.name == "nt":
        try:
            import winreg

            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
            try:
                info["product"] = str(winreg.QueryValueEx(key, "ProductName")[0])
                info["edition"] = str(winreg.QueryValueEx(key, "EditionID")[0])
            finally:
                winreg.CloseKey(key)
        except OSError:
            pass  # registry read is best-effort; platform/version above still report the OS
    return info


def _parse_smi_number(raw: str) -> float | None:
    cleaned = raw.strip()
    if cleaned in {"", "[N/A]", "N/A", "[Not Supported]"}:
        return None
    try:
        return float(cleaned)
    except ValueError:
        return None


def parse_nvidia_smi_csv(text: str) -> list[dict[str, Any]]:
    """Parse `nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version --format=csv,noheader,nounits`."""
    gpus: list[dict[str, Any]] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        parts = [part.strip() for part in stripped.split(",")]
        if len(parts) != 4:
            continue
        name, total_mib, free_mib, driver = parts
        gpus.append(
            {
                "name": name,
                "vram_total_mib": _parse_smi_number(total_mib),
                "vram_free_mib": _parse_smi_number(free_mib),
                "driver_version": driver,
            }
        )
    return gpus


def query_nvidia_smi(timeout: float = 3.0) -> dict[str, Any]:
    executable = shutil.which("nvidia-smi")
    if not executable:
        return {"available": False, "gpus": [], "detail": "nvidia-smi not found on PATH"}
    try:
        proc = subprocess.run(
            [
                executable,
                "--query-gpu=name,memory.total,memory.free,driver_version",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"available": False, "gpus": [], "detail": f"nvidia-smi failed: {type(exc).__name__}"}
    if proc.returncode != 0:
        return {"available": False, "gpus": [], "detail": f"nvidia-smi exited {proc.returncode}"}
    return {"available": True, "gpus": parse_nvidia_smi_csv(proc.stdout), "detail": "ok"}


@lru_cache(maxsize=1)
def collect_torch() -> dict[str, Any]:
    """torch state: build (CUDA or CPU-only), cuda availability, device info. Cached."""
    try:
        torch = importlib.import_module("torch")
    except Exception as exc:  # noqa: BLE001 - any import failure must degrade to an honest state
        return {
            "importable": False,
            "cuda_build": False,
            "cuda_available": False,
            "detail": f"torch import failed: {type(exc).__name__}",
        }
    info: dict[str, Any] = {
        "importable": True,
        "version": str(torch.__version__),
        "cuda_build": torch.version.cuda is not None,
        "cuda_build_version": torch.version.cuda,
        "cuda_available": bool(torch.cuda.is_available()),
    }
    if info["cuda_available"]:
        try:
            info["device_count"] = int(torch.cuda.device_count())
            info["device_capability"] = list(torch.cuda.get_device_capability(0))
            info["device_name"] = str(torch.cuda.get_device_name(0))
        except Exception as exc:  # noqa: BLE001 - report, never crash the check
            info["detail"] = f"cuda query failed: {type(exc).__name__}"
    return info


def bitsandbytes_state(
    cuda_build: bool,
    *,
    find_spec: Any = None,
    import_module: Any = None,
) -> dict[str, Any]:
    """Is bitsandbytes importable, and is its CUDA path usable?

    `available` means: installed AND importable AND this torch has a CUDA build.
    A deeper 4-bit runtime probe needs bitsandbytes installed (it is not in this
    environment yet); that lands when training (slice 4) adds the dependency.
    """
    find_spec = find_spec or importlib.util.find_spec
    import_module = import_module or importlib.import_module
    try:
        spec = find_spec("bitsandbytes")
    except (ImportError, ValueError):
        spec = None
    if spec is None:
        return {
            "installed": False,
            "importable": False,
            "available": False,
            "reason": "bitsandbytes is not installed (4-bit training unavailable)",
        }
    try:
        import_module("bitsandbytes")
    except Exception as exc:  # noqa: BLE001 - report the failure, never crash the check
        return {
            "installed": True,
            "importable": False,
            "available": False,
            "reason": f"bitsandbytes is installed but failed to import ({type(exc).__name__})",
        }
    if not cuda_build:
        return {
            "installed": True,
            "importable": True,
            "available": False,
            "reason": "bitsandbytes is installed but this PyTorch build has no CUDA support",
        }
    return {"installed": True, "importable": True, "available": True, "reason": "installed and usable"}


def check_internet(host: str | None = None, port: int = _INTERNET_PORT, timeout: float = 2.0) -> dict[str, Any]:
    """TCP reachability probe (default huggingface.co:443). Default target cached for 60s."""
    target = host or _INTERNET_HOST
    default_target = host is None
    if default_target:
        cached = _internet_cache["result"]
        if cached is not None and time.monotonic() - float(_internet_cache["at"]) < _INTERNET_CACHE_SECONDS:
            return dict(cached)
    started = time.monotonic()
    try:
        with socket.create_connection((target, port), timeout=timeout):
            pass
        result: dict[str, Any] = {
            "online": True,
            "host": target,
            "latency_ms": round((time.monotonic() - started) * 1000, 1),
        }
    except OSError as exc:
        result = {"online": False, "host": target, "detail": f"Couldn't reach {target}: {type(exc).__name__}"}
    if default_target:
        _internet_cache["result"] = result
        _internet_cache["at"] = time.monotonic()
    return dict(result)


def _filesystem_for(path: Path) -> str | None:
    try:
        partitions = psutil.disk_partitions(all=True)
    except OSError:
        return None
    target = str(path).lower()
    best_mount = ""
    best_fs: str | None = None
    for partition in partitions:
        mount = partition.mountpoint
        if target.startswith(mount.lower()) and len(mount) >= len(best_mount):
            best_mount, best_fs = mount, partition.fstype
    return best_fs


def _usage(path: Path) -> dict[str, Any]:
    probe = Path(path)
    while not probe.exists() and probe.parent != probe:
        probe = probe.parent
    usage = shutil.disk_usage(probe)
    return {
        "path": str(path),
        "free_bytes": int(usage.free),
        "total_bytes": int(usage.total),
        "used_bytes": int(usage.used),
        "filesystem": _filesystem_for(probe),
    }


def _model_cache_dir() -> Path:
    override = os.environ.get("HF_HOME", "").strip()
    if override:
        return Path(override)
    # Caches follow the chosen data root (<root>/cache/huggingface), so the
    # reported cache is the one the app actually writes to — not ~/.cache.
    from ..storage.db import cache_root

    return cache_root() / "huggingface"


def collect_disk(data_directory: str) -> dict[str, Any]:
    return {
        "data_directory": _usage(Path(data_directory)),
        "app_data": _usage(resolve_data_dir()),
        "model_cache": _usage(_model_cache_dir()),
    }


def collect_gpu() -> dict[str, Any]:
    smi = query_nvidia_smi()
    torch_info = collect_torch()
    gpus = smi.get("gpus", [])
    device_count = int(torch_info.get("device_count", 0) or 0)
    # CUDA capability must not depend on torch being installed (the packaged
    # app detects hardware before the first-run runtime download): a GPU
    # reported by nvidia-smi with a driver version is CUDA-capable hardware,
    # while torch availability is reported separately.
    smi_usable = bool(gpus) and bool(gpus[0].get("driver_version"))
    result: dict[str, Any] = {
        "present": bool(gpus) or device_count > 0,
        "name": None,
        "vram_total_bytes": None,
        "vram_free_bytes": None,
        "driver_version": None,
        "nvidia_smi": bool(smi.get("available")),
        "nvidia_smi_detail": smi.get("detail"),
        "cuda_available": smi_usable or bool(torch_info.get("cuda_available")),
        "torch_available": bool(torch_info.get("importable")),
        "torch_cuda_available": bool(torch_info.get("cuda_available")),
        "torch": {
            key: torch_info.get(key)
            for key in (
                "importable",
                "version",
                "cuda_build",
                "cuda_build_version",
                "cuda_available",
                "device_count",
                "device_capability",
                "detail",
            )
        },
    }
    if gpus:
        primary = gpus[0]
        result["name"] = primary["name"]
        result["driver_version"] = primary["driver_version"]
        if primary["vram_total_mib"] is not None:
            result["vram_total_bytes"] = int(primary["vram_total_mib"] * _MIB)
        if primary["vram_free_mib"] is not None:
            result["vram_free_bytes"] = int(primary["vram_free_mib"] * _MIB)
    elif result["cuda_available"]:
        try:
            torch = importlib.import_module("torch")
            free_bytes, total_bytes = torch.cuda.mem_get_info(0)
            result["name"] = str(torch.cuda.get_device_name(0))
            result["vram_total_bytes"] = int(total_bytes)
            result["vram_free_bytes"] = int(free_bytes)
        except Exception as exc:  # noqa: BLE001 - report, never crash the check
            result["detail"] = f"cuda memory query failed: {type(exc).__name__}"
    return result


def collect_hardware() -> dict[str, Any]:
    """Full measured snapshot + Machine Sense classification."""
    settings = get_settings()
    ram = collect_ram()
    gpu = collect_gpu()
    bnb = bitsandbytes_state(bool((gpu["torch"] or {}).get("cuda_build")))
    disk = collect_disk(str(settings["data_directory"]))
    internet = check_internet()

    machine_sense = classify(
        {
            "gpu": {
                "present": gpu["present"],
                "vram_total_bytes": gpu["vram_total_bytes"],
                "vram_free_bytes": gpu["vram_free_bytes"],
                "cuda_available": gpu["cuda_available"],
                "torch_available": gpu.get("torch_available", True),
                "torch_cuda_available": gpu.get("torch_cuda_available", gpu["cuda_available"]),
            },
            "ram": {"total_bytes": ram["total_bytes"], "available_bytes": ram["available_bytes"]},
            "bitsandbytes": {"available": bnb["available"], "reason": bnb["reason"]},
        }
    )

    return {
        "schema_version": SCHEMA_VERSION,
        "checked_at": datetime.now(UTC).isoformat(),
        "os": collect_os(),
        "cpu": collect_cpu(),
        "ram": ram,
        "gpu": gpu,
        "bitsandbytes": bnb,
        "disk": disk,
        "internet": internet,
        "machine_sense": machine_sense,
    }


def save_snapshot(payload: dict[str, Any]) -> None:
    """Persist the check (DESIGN §4: HardwareSnapshot) - append-only, never rewritten."""
    machine = payload["machine_sense"]
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO hardware_snapshot(captured_at, tier, verdict, payload) VALUES (?, ?, ?, ?)",
            (payload["checked_at"], machine["tier"], machine["verdict"], json.dumps(payload, ensure_ascii=False)),
        )
        conn.commit()
    finally:
        conn.close()
