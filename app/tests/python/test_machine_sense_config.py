"""Machine Sense config loader validation (malformed config -> ValueError).

A broken config must fail loudly with a clear message, not surface later as a
bare KeyError inside a request handler.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from ts_backend.system import machine_sense as ms


def _write_config(tmp_path: Path, mutate) -> Path:
    config = copy.deepcopy(ms.load_config())
    mutate(config)
    path = tmp_path / "machine_sense.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    return path


def _load_from(tmp_path: Path, mutate) -> None:
    path = _write_config(tmp_path, mutate)
    ms.load_config.cache_clear()
    original = ms.CONFIG_PATH
    ms.CONFIG_PATH = path  # type: ignore[misc]
    try:
        ms.load_config()
    finally:
        ms.CONFIG_PATH = original  # type: ignore[misc]
        ms.load_config.cache_clear()


def test_missing_unsupported_section_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="unsupported"):
        _load_from(tmp_path, lambda c: c.pop("unsupported"))


def test_missing_nested_threshold_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match=r"free_memory\.min_free_ram_gb"):
        _load_from(tmp_path, lambda c: c["free_memory"].pop("min_free_ram_gb"))


def test_equal_tier_thresholds_are_rejected(tmp_path: Path) -> None:
    def mutate(config: dict) -> None:
        config["tiers"]["medium"]["min_vram_gb"] = config["tiers"]["high"]["min_vram_gb"]

    with pytest.raises(ValueError, match="strictly descend"):
        _load_from(tmp_path, mutate)


def test_unsupported_must_match_low_threshold(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="unsupported.min_vram_gb must equal"):
        _load_from(tmp_path, lambda c: c["unsupported"].update(min_vram_gb=2.0))


def test_fit_class_without_estimate_is_rejected(tmp_path: Path) -> None:
    def mutate(config: dict) -> None:
        config["model_fit_classes"][0].pop("estimated_vram_gb")

    with pytest.raises(ValueError, match="estimated_vram_gb"):
        _load_from(tmp_path, mutate)


def test_string_and_bool_thresholds_are_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="finite number"):
        _load_from(tmp_path, lambda c: c["tiers"]["high"].update(min_vram_gb="16"))
    with pytest.raises(ValueError, match="finite number"):
        _load_from(tmp_path, lambda c: c["preflight"].update(block_below_disk_free_gb=True))


def test_nan_values_are_rejected(tmp_path: Path) -> None:
    # Python's json accepts NaN/Infinity tokens; they must not pass validation
    # (NaN comparisons would silently defeat the descending-threshold check).
    with pytest.raises(ValueError, match="finite number"):
        _load_from(tmp_path, lambda c: c["tiers"]["high"].update(min_vram_gb=float("nan")))
    with pytest.raises(ValueError, match="positive number"):
        _load_from(tmp_path, lambda c: c["model_fit_classes"][0].update(estimated_vram_gb=float("inf")))
