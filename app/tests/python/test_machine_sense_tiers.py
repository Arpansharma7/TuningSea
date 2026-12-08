"""Machine Sense tier matrix for the DESIGN §3.1 example profiles (simulated).

No GPU needed: every profile is synthetic, and the GPU name is never used for
tiering. Expected tiers are written out explicitly so a threshold change in
config/machine_sense.json cannot land silently - this matrix notices.
Every result must stay `unverified: True` until real training runs confirm
the thresholds (DESIGN §10).
"""

from __future__ import annotations

import pytest

from ts_backend.system import machine_sense as ms

GB = 1024**3


def profile(vram_gb: float | None, *, present: bool = True) -> dict:
    total = int(vram_gb * GB) if vram_gb is not None else None
    return {
        "gpu": {
            "present": present,
            "vram_total_bytes": total,
            "vram_free_bytes": total,
            "cuda_available": present,
            "name": "NVIDIA GeForce RTX 3060",  # display-only: must not affect tiering
        },
        "ram": {"total_bytes": 16 * GB, "available_bytes": 8 * GB},
        "bitsandbytes": {"available": True, "reason": "installed and usable"},
    }


@pytest.mark.parametrize(
    ("profile_vram_gb", "present", "expected_tier"),
    [
        pytest.param(None, False, "unsupported", id="no-gpu"),
        pytest.param(2, True, "unsupported", id="2gb"),
        pytest.param(4, True, "low", id="4gb"),
        pytest.param(8, True, "medium", id="8gb"),
        pytest.param(12, True, "medium", id="12gb"),
        pytest.param(24, True, "high", id="24gb"),
    ],
)
def test_simulated_profile_tier(profile_vram_gb: float | None, present: bool, expected_tier: str) -> None:
    result = ms.classify(profile(profile_vram_gb, present=present))
    assert result["tier"] == expected_tier
    # thresholds are ESTIMATES until measured runs exist: never claim verified
    assert result["unverified"] is True
    assert result["verdict"] != "Ready to train"
    if expected_tier in {"high", "medium"}:
        assert result["verdict"] == "Estimated to fit"
    assert result["verdict_copy"]
    assert result["reasons"]
