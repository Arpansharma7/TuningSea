"""Training presets per Machine Sense tier (DESIGN slice 4).

Settings come from presets only. Advanced overrides are limited to a small
validated set (epochs, learning rate, cutoff length, quantization) — arbitrary
training arguments are never accepted from clients.
"""

from __future__ import annotations

from typing import Any

TIERS = ("high", "medium", "low", "unsupported")

PRESETS: dict[str, dict[str, Any]] = {
    "high": {
        "quantization_bit": 4,
        "cutoff_len": 1024,
        "epochs": 2,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 8,
        "save_steps": 20,
    },
    "medium": {
        "quantization_bit": 4,
        "cutoff_len": 512,
        "epochs": 2,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 8,
        "save_steps": 20,
    },
    "low": {
        "quantization_bit": 4,
        "cutoff_len": 256,
        "epochs": 1,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 4,
        "save_steps": 10,
    },
    "unsupported": {
        "quantization_bit": None,
        "cutoff_len": 128,
        "epochs": 1,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 4,
        "save_steps": 50,
    },
}

# tier -> next lower preset (offered after OOM, never applied silently)
LOWER_TIER: dict[str, str] = {"high": "medium", "medium": "low", "low": "unsupported", "unsupported": "unsupported"}

_ALLOWED_LR = {2e-5, 5e-5, 1e-4, 2e-4}
_ALLOWED_CUTOFF = {128, 256, 512, 1024, 2048}
_ALLOWED_QUANTIZATION = {"4bit": 4, "8bit": 8, "none": None}


class PresetError(ValueError):
    """A plain-language validation failure for training settings."""


def validate_overrides(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate the small set of allowed advanced overrides."""
    unknown = sorted(set(payload) - {"epochs", "learning_rate", "cutoff_len", "quantization"})
    if unknown:
        raise PresetError(f"Unknown training setting(s): {', '.join(unknown)}")
    validated: dict[str, Any] = {}
    if "epochs" in payload:
        epochs = payload["epochs"]
        if not isinstance(epochs, int) or isinstance(epochs, bool) or not 1 <= epochs <= 3:
            raise PresetError("Rounds of learning (epochs) must be 1, 2, or 3.")
        validated["epochs"] = epochs
    if "learning_rate" in payload:
        lr = payload["learning_rate"]
        if lr not in _ALLOWED_LR:
            raise PresetError("Learning speed must be one of the preset values.")
        validated["learning_rate"] = lr
    if "cutoff_len" in payload:
        cutoff = payload["cutoff_len"]
        if cutoff not in _ALLOWED_CUTOFF:
            raise PresetError("Text length per example must be one of the preset values.")
        validated["cutoff_len"] = cutoff
    if "quantization" in payload:
        quant = payload["quantization"]
        if quant not in _ALLOWED_QUANTIZATION:
            raise PresetError("Memory-saving mode must be 4bit, 8bit, or none.")
        validated["quantization_bit"] = _ALLOWED_QUANTIZATION[quant]
    return validated


def effective_preset(tier: str, overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    """Preset for a tier with validated overrides applied."""
    if tier not in PRESETS:
        raise PresetError(f"Unknown computer level: {tier}")
    preset = dict(PRESETS[tier])
    if overrides:
        preset.update(validate_overrides(overrides))
    return preset


def lower_preset(tier: str) -> dict[str, Any]:
    """The preset one step below the given tier (for OOM offers)."""
    return dict(PRESETS[LOWER_TIER.get(tier, "unsupported")])
