"""Training presets per Machine Sense tier (DESIGN slice 4).

Settings come from presets only. Advanced overrides are limited to a small
validated set (epochs, learning rate, cutoff length, quantization) — arbitrary
training arguments are never accepted from clients.
"""

from __future__ import annotations

import json
from typing import Any

TIERS = ("high", "medium", "low", "unsupported")

# gradient_checkpointing / precision (DESIGN §3.1 tier docs + §0.4a):
# - medium/low enable gradient checkpointing as the tier docs promise;
#   high (>=16 GB measured) leaves it off for speed, matching "bigger
#   batch" intent; unsupported is the tiny CPU path where checkpointing
#   only recomputes activations for nothing.
# - CUDA tiers use fp16 mixed precision, the exact recipe of the verified
#   packaging-spike run (fp16 on CUDA, neither flag on CPU); bf16 stays an
#   accepted stored value for future presets but no preset selects it yet,
#   since fp16 is the verified-compatible choice on older GPUs.
# Quantization, save cadence and epochs are unchanged from the verified run.
PRESETS: dict[str, dict[str, Any]] = {
    "high": {
        "quantization_bit": 4,
        "cutoff_len": 1024,
        "epochs": 2,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 8,
        "save_steps": 20,
        "gradient_checkpointing": False,
        "precision": "fp16",
    },
    "medium": {
        "quantization_bit": 4,
        "cutoff_len": 512,
        "epochs": 2,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 8,
        "save_steps": 20,
        "gradient_checkpointing": True,
        "precision": "fp16",
    },
    "low": {
        "quantization_bit": 4,
        "cutoff_len": 256,
        "epochs": 1,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 4,
        "save_steps": 10,
        "gradient_checkpointing": True,
        "precision": "fp16",
    },
    "unsupported": {
        "quantization_bit": None,
        "cutoff_len": 128,
        "epochs": 1,
        "learning_rate": 5e-5,
        "per_device_train_batch_size": 1,
        "gradient_accumulation_steps": 4,
        "save_steps": 50,
        "gradient_checkpointing": False,
        "precision": "none",
    },
}

# tier -> next lower preset (offered after OOM, never applied silently)
LOWER_TIER: dict[str, str] = {"high": "medium", "medium": "low", "low": "unsupported", "unsupported": "unsupported"}

_ALLOWED_LR = {2e-5, 5e-5, 1e-4, 2e-4}
_ALLOWED_CUTOFF = {128, 256, 512, 1024, 2048}
_ALLOWED_QUANTIZATION = {"4bit": 4, "8bit": 8, "none": None}
_ALLOWED_PRECISION = {"fp16", "bf16", "none"}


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


# Guided goals (slice 8): each goal card maps to one validated preset.
# Settings stay hidden in Guided; the effective preset is stored on the run
# and visible in Advanced (training form + job details). Values are client-
# form overrides, always re-validated through validate_overrides below.
GOAL_PRESETS: dict[str, dict[str, Any]] = {
    "answer": {"epochs": 2, "learning_rate": 5e-5, "cutoff_len": 512, "quantization": "4bit"},
    "style": {"epochs": 3, "learning_rate": 1e-4, "cutoff_len": 512, "quantization": "4bit"},
    "extract": {"epochs": 2, "learning_rate": 5e-5, "cutoff_len": 1024, "quantization": "4bit"},
    "summarize": {"epochs": 1, "learning_rate": 2e-5, "cutoff_len": 2048, "quantization": "8bit"},
}
GOALS = tuple(GOAL_PRESETS)


def goal_overrides(goal: str) -> dict[str, Any]:
    """Validated client-form overrides for a Guided goal (PresetError if unknown)."""
    if goal not in GOAL_PRESETS:
        raise PresetError(f"Unknown goal: {goal}")
    # Round-trip through the same validator every override passes.
    validate_overrides(dict(GOAL_PRESETS[goal]))
    return dict(GOAL_PRESETS[goal])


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


PRESET_KEYS = frozenset(
    {
        "quantization_bit",
        "cutoff_len",
        "epochs",
        "learning_rate",
        "per_device_train_batch_size",
        "gradient_accumulation_steps",
        "save_steps",
        "gradient_checkpointing",
        "precision",
    }
)
def parse_stored_preset(raw: Any, tier: Any) -> dict[str, Any] | None:
    """Parse stored preset JSON and revalidate it (None when invalid)."""
    try:
        preset = json.loads(str(raw or "{}"))
    except (TypeError, ValueError):
        return None
    if not isinstance(preset, dict) or not isinstance(tier, str):
        return None
    try:
        return validate_stored_preset(preset, tier)
    except (PresetError, KeyError, TypeError):
        return None


def validate_stored_preset(preset: Any, tier: str) -> dict[str, Any]:
    """Revalidate a preset loaded from the database before it is reused.

    Stored JSON is data, not trusted code/config: a tampered or older row
    must fail closed instead of smuggling arbitrary training arguments into
    a later resume. Decision: presets stored before the
    gradient_checkpointing/precision fields existed fail closed (missing
    keys) rather than being silently migrated, so a resumed leg never runs
    with different memory/precision settings than the validated preset;
    the user starts a new run with current presets instead.
    """
    if tier not in PRESETS:
        raise PresetError(f"Unknown computer level: {tier}")
    if not isinstance(preset, dict) or set(preset) != PRESET_KEYS:
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    quant = preset["quantization_bit"]
    if quant not in (4, 8, None) or isinstance(quant, bool):
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    if preset["cutoff_len"] not in _ALLOWED_CUTOFF:
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    if preset["learning_rate"] not in _ALLOWED_LR:
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    epochs = preset["epochs"]
    if not isinstance(epochs, int) or isinstance(epochs, bool) or not 1 <= epochs <= 3:
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    if preset["per_device_train_batch_size"] != 1:
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    if preset["gradient_accumulation_steps"] not in (4, 8):
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    if preset["save_steps"] not in (10, 20, 50):
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    if not isinstance(preset["gradient_checkpointing"], bool):
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    if preset["precision"] not in _ALLOWED_PRECISION:
        raise PresetError("Saved training settings are invalid. Start a new run instead.")
    return dict(preset)
