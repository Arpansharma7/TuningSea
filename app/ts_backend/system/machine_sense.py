"""Machine Sense: capability tiers, plain-language verdicts, preflight (DESIGN §3.1).

Pure functions over a *measured* profile - no I/O, no GPU-name inference: tiering
uses only measured VRAM/CUDA capability, never the model string (a 4 GB RTX 2050
and any other 4 GB card classify identically). Thresholds live in ONE config
file (`config/machine_sense.json`) and every threshold stays `unverified: true`
until real runs confirm it (DESIGN §10). Model presets/recommendations arrive in
slice 3; this module only classifies and explains what was measured.
"""

from __future__ import annotations

import json
import math
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from typing import Any

CONFIG_PATH = Path(__file__).resolve().parents[1] / "config" / "machine_sense.json"

# Best-to-worst tier order; must match the descending min_vram_gb thresholds.
TIER_ORDER = ("high", "medium", "low", "unsupported")

VERDICTS = {
    "high": "Ready to train",
    "medium": "Ready to train",
    "low": "Will be slow",
    "unsupported": "Not supported on this computer",
}

# While thresholds are estimates (config `unverified`), never claim readiness:
# "Ready to train" is reserved for after a measured run confirms the tier.
VERDICTS_ESTIMATED = {
    **VERDICTS,
    "high": "Estimated to fit",
    "medium": "Estimated to fit",
}

# What each tier constrains, in plain words (§3.1 UI: "what it limits").
TIER_LIMITS = {
    "high": "Nothing in particular: larger models, longer text and bigger batches are within reach.",
    "medium": "About 7B-class models in memory-saving mode; much larger models are out of reach.",
    "low": "Smaller models, shorter text and conservative memory settings - expect slow progress.",
    "unsupported": "GPU training is not available here; only the slow CPU path can be used.",
}

_GB = 1024**3


def _config_number(config: dict[str, Any], section: str, key: str) -> float:
    """Read a required numeric config value, failing with a clear ValueError."""
    try:
        value = config[section][key]
    except (KeyError, TypeError) as exc:
        raise ValueError(f"machine_sense config is missing {section}.{key}") from exc
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        raise ValueError(f"machine_sense config {section}.{key} must be a finite number, got {value!r}")
    return float(value)


@lru_cache(maxsize=1)
def load_config() -> dict[str, Any]:
    with CONFIG_PATH.open(encoding="utf-8") as handle:
        config = json.load(handle)
    if not isinstance(config, dict):
        raise ValueError("machine_sense config must be a JSON object")
    required = (
        "config_version",
        "unverified",
        "tiers",
        "unsupported",
        "model_fit_classes",
        "preflight",
        "free_memory",
    )
    missing = [key for key in required if key not in config]
    if missing:
        raise ValueError(f"machine_sense config is missing: {', '.join(missing)}")
    if not isinstance(config["tiers"], dict) or not set(TIER_ORDER[:-1]) <= set(config["tiers"]):
        raise ValueError("machine_sense config tiers must define high/medium/low")
    thresholds = [_config_number(config["tiers"], tier, "min_vram_gb") for tier in TIER_ORDER[:-1]]
    if any(a <= b for a, b in zip(thresholds, thresholds[1:])):
        raise ValueError("machine_sense tier thresholds must strictly descend high -> low")
    # The unsupported verdict copy quotes this number, while the tier boundary
    # itself comes from `low` - keep them equal or the copy would lie.
    if _config_number(config, "unsupported", "min_vram_gb") != thresholds[-1]:
        raise ValueError("machine_sense config unsupported.min_vram_gb must equal the low tier threshold")
    _config_number(config, "free_memory", "min_free_vram_gb")
    _config_number(config, "free_memory", "min_free_ram_gb")
    _config_number(config, "preflight", "block_below_disk_free_gb")
    fit_classes = config["model_fit_classes"]
    if not isinstance(fit_classes, list) or not fit_classes:
        raise ValueError("machine_sense config model_fit_classes must be a non-empty list")
    for item in fit_classes:
        if not isinstance(item, dict) or not item.get("id") or not item.get("label"):
            raise ValueError("machine_sense config model_fit_classes entries need id and label")
        estimate = item.get("estimated_vram_gb")
        if (
            not isinstance(estimate, (int, float))
            or isinstance(estimate, bool)
            or not math.isfinite(estimate)
            or estimate <= 0
        ):
            raise ValueError("machine_sense config model_fit_classes estimated_vram_gb must be a positive number")
    if config["unverified"] is not True:
        raise ValueError("machine_sense config must stay unverified until measured runs exist (DESIGN 10)")
    return config


def _gb(value_bytes: int | float | None) -> float | None:
    return None if value_bytes is None else round(value_bytes / _GB, 2)


def _tier_for(vram_bytes: int, config: dict[str, Any]) -> str:
    vram_gb = vram_bytes / _GB
    for tier in TIER_ORDER[:-1]:
        if vram_gb >= config["tiers"][tier]["min_vram_gb"]:
            return tier
    return "unsupported"


def classify(profile: dict[str, Any]) -> dict[str, Any]:
    """Classify a measured hardware profile.

    Expected profile keys:
      gpu: {present, vram_total_bytes, vram_free_bytes, cuda_available,
            torch_available, torch_cuda_available}
      (cuda_available is hardware capability from nvidia-smi/driver and must
      not depend on torch being installed; torch_available reports whether
      the training runtime itself is present yet.)
      ram: {total_bytes, available_bytes}
      bitsandbytes: {available, reason}
    """
    config = load_config()
    gpu = profile.get("gpu") or {}
    ram = profile.get("ram") or {}
    bnb = profile.get("bitsandbytes") or {}

    present = bool(gpu.get("present"))
    cuda_ok = bool(gpu.get("cuda_available"))
    # Missing keys mean "unknown" (older callers/tests): assume torch present.
    torch_available = gpu.get("torch_available", True) is not False
    total = gpu.get("vram_total_bytes")
    free = gpu.get("vram_free_bytes")
    ram_total = ram.get("total_bytes")
    ram_free = ram.get("available_bytes")

    reasons: list[str] = []
    warnings: list[str] = []

    # Plain graphics wording (display only; tiering above/below never reads
    # the name). Fast training needs an NVIDIA card — CPU mode is undecided
    # (measured separately; do not promise it here).
    gpu_name = str(gpu.get("name") or "").strip()
    is_nvidia_name = "nvidia" in gpu_name.lower() or "geforce" in gpu_name.lower()
    if not present:
        tier = "unsupported"
        graphics_note = (
            "No graphics card was found. Fast training needs an NVIDIA graphics card — "
            "if this PC has one, check it is turned on and its driver is installed."
        )
        verdict_copy = "Fast training needs an NVIDIA graphics card, and none was found."
    elif not cuda_ok:
        tier = "unsupported"
        if is_nvidia_name:
            graphics_note = (
                f"{gpu_name} was found, but its driver is not working. "
                "Reinstall the latest NVIDIA driver, then check again."
            )
        elif gpu_name:
            graphics_note = f"{gpu_name} found; fast training needs an NVIDIA graphics card."
        else:
            graphics_note = (
                "A graphics card was found, but it cannot be used for fast training. "
                "Fast training needs an NVIDIA graphics card."
            )
        verdict_copy = "Fast training needs an NVIDIA graphics card with a working driver."
    elif total is None:
        tier = "unsupported"
        label = gpu_name or "The graphics card"
        graphics_note = (
            f"{label} was found, but its memory size could not be read. "
            "Fast training needs an NVIDIA graphics card."
            if is_nvidia_name or gpu_name
            else "A graphics card was found, but its memory size could not be read. "
            "Fast training needs an NVIDIA graphics card."
        )
        verdict_copy = "The graphics card's memory size could not be read, so fast training cannot start."
    else:
        tier = _tier_for(total, config)
        graphics_note = (
            f"{gpu_name} found with {_gb(total)} GB of graphics memory."
            if gpu_name
            else f"Graphics card found with {_gb(total)} GB of graphics memory."
        )
        if tier == "unsupported":
            minimum = config["unsupported"]["min_vram_gb"]
            verdict_copy = (
                f"Graphics memory is {_gb(total)} GB, below the {minimum} GB needed. "
                f"Fast training needs an NVIDIA graphics card with at least {minimum} GB."
            )
        elif tier == "low":
            verdict_copy = f"You have {_gb(total)} GB of graphics memory, so we'll use smaller models and shorter text."
        elif tier == "medium":
            verdict_copy = f"{_gb(total)} GB of graphics memory - about 7B models in memory-saving mode should fit."
        else:
            verdict_copy = (
                f"{_gb(total)} GB of graphics memory - enough for larger models, longer text and bigger batches."
            )

    if present and total is not None:
        free_text = "unknown" if free is None else f"{_gb(free)} GB free right now"
        reasons.append(f"Graphics memory: {_gb(total)} GB total, {free_text}.")
    if ram_total is not None:
        ram_free_text = "unknown" if ram_free is None else f"{_gb(ram_free)} GB free right now"
        reasons.append(f"Memory (RAM): {_gb(ram_total)} GB total, {ram_free_text}.")
    reasons.append(f"Memory-saving 4-bit training: {bnb.get('reason', 'unknown state')}.")
    if not torch_available:
        reasons.append("PyTorch is not installed yet — the first-run setup will add it.")

    free_now_cfg = config["free_memory"]
    if tier != "unsupported" and free is not None and free < free_now_cfg["min_free_vram_gb"] * _GB:
        warnings.append(f"Only {_gb(free)} GB of graphics memory is free right now - close other apps before training.")
    if ram_free is not None and ram_free < free_now_cfg["min_free_ram_gb"] * _GB:
        warnings.append(f"Only {_gb(ram_free)} GB of memory is free right now - close other apps before training.")

    bnb_available = bool(bnb.get("available"))
    fit: list[dict[str, Any]] = []
    for model_class in config["model_fit_classes"]:
        estimate = float(model_class["estimated_vram_gb"])
        requires_4bit = bool(model_class.get("requires_4bit"))
        needs_4bit = requires_4bit and not bnb_available
        if needs_4bit:
            # Without bitsandbytes a 4-bit row cannot run at all - never say "Fits".
            fits = False
            reason = "Needs 4-bit support (bitsandbytes is not installed)."
        elif tier == "unsupported" or total is None:
            fits = False
            reason = "Fast training needs an NVIDIA graphics card."
        else:
            fits = estimate <= total / _GB
            if not fits:
                reason = f"Needs about {estimate} GB; this computer has {_gb(total)} GB."
            elif free is not None and estimate > free / _GB:
                reason = f"Fits this card ({_gb(total)} GB), but only {_gb(free)} GB is free right now."
            else:
                reason = f"About {estimate} GB of your {_gb(total)} GB graphics memory."
        fit.append(
            {
                "id": model_class["id"],
                "label": model_class["label"],
                "estimated_vram_gb": estimate,
                "unverified": True,
                "requires_4bit": requires_4bit,
                "needs_4bit_support": needs_4bit,
                "fits": fits,
                "reason": reason,
            }
        )

    unverified = bool(config["unverified"])
    result: dict[str, Any] = {
        "tier": tier,
        "unverified": unverified,
        "config_version": config["config_version"],
        "verdict": (VERDICTS_ESTIMATED if unverified else VERDICTS)[tier],
        "verdict_copy": verdict_copy,
        "graphics_note": graphics_note,
        "reasons": reasons,
        "limits": TIER_LIMITS[tier],
        "warnings": warnings,
        "qlora": {
            "available": bnb_available,
            "reason": bnb.get("reason") if bnb.get("reason") else "bitsandbytes state unknown",
        },
        "cpu_mode": {
            "note": (
                "Fast training needs an NVIDIA graphics card."
                if tier == "unsupported"
                else "Fast training uses the graphics card."
            )
        },
        "torch_available": torch_available,
        "needs_runtime": not torch_available,
        "fit": fit,
    }
    if free is not None:
        result["vram_free_now_gb"] = _gb(free)
    if total is not None:
        result["vram_total_gb"] = _gb(total)
    return result


def run_preflight(hardware: dict[str, Any]) -> dict[str, Any]:
    """Hardware-only readiness check: what can start *right now* (DESIGN §3).

    Slice 1 scope: GPU/tier, disk, free memory, internet. Dataset/model checks
    arrive with the slices that own them.
    """
    config = load_config()
    machine_sense = hardware["machine_sense"]
    disk = hardware["disk"]["data_directory"]
    internet = hardware["internet"]

    blockers: list[dict[str, str]] = []
    warnings: list[dict[str, str]] = []

    if machine_sense["tier"] == "unsupported":
        blockers.append({"code": "no_gpu_training", "message": machine_sense["verdict_copy"]})

    disk_free_gb = disk["free_bytes"] / _GB
    block_below = float(config["preflight"]["block_below_disk_free_gb"])
    if disk_free_gb < block_below:
        blockers.append(
            {
                "code": "low_disk",
                "message": (
                    f"Only {round(disk_free_gb, 1)} GB free on {disk['path']}; "
                    f"training saves checkpoints and needs at least {block_below} GB."
                ),
            }
        )

    for warning in machine_sense["warnings"]:
        warnings.append({"code": "low_free_memory", "message": warning})
    if not internet.get("online"):
        warnings.append(
            {
                "code": "offline",
                "message": (
                    "No internet connection right now. Local work still runs, but downloading a model would fail."
                ),
            }
        )

    return {
        "checked_at": datetime.now(UTC).isoformat(),
        "ok": not blockers,
        "blockers": blockers,
        "warnings": warnings,
        "tier": machine_sense["tier"],
        "unverified": machine_sense["unverified"],
    }
