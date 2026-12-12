"""Machine Sense tiering + preflight with SIMULATED profiles (DESIGN §3.1).

No GPU is needed here: every profile is synthetic. Thresholds are read from the
one config file, so a threshold change cannot land without this suite noticing.
"""

from __future__ import annotations

import json

from ts_backend.system import machine_sense as ms

GB = 1024**3


def profile(
    vram_gb: float | None = 4.0,
    free_gb: float | None = 4.0,
    *,
    present: bool = True,
    cuda: bool = True,
    ram_gb: float = 16.0,
    ram_free_gb: float = 8.0,
    bnb: bool = True,
    gpu_name: str = "NVIDIA GeForce RTX 3060",
) -> dict:
    total = int(vram_gb * GB) if vram_gb is not None else None
    free = int(free_gb * GB) if free_gb is not None else None
    return {
        "gpu": {
            "present": present,
            "vram_total_bytes": total,
            "vram_free_bytes": free,
            "cuda_available": cuda,
            "name": gpu_name,  # display-only: classify must ignore it
        },
        "ram": {"total_bytes": int(ram_gb * GB), "available_bytes": int(ram_free_gb * GB)},
        "bitsandbytes": {
            "available": bnb,
            "reason": "installed and usable" if bnb else "bitsandbytes is not installed (4-bit training unavailable)",
        },
    }


def hardware_payload(*, machine_profile: dict | None = None, disk_free_gb: float = 500.0, online: bool = True) -> dict:
    machine_profile = machine_profile if machine_profile is not None else profile()
    return {
        "machine_sense": ms.classify(machine_profile),
        "disk": {
            "data_directory": {
                "path": "C:\\TuningSea data",
                "free_bytes": int(disk_free_gb * GB),
                "total_bytes": int(1000 * GB),
            }
        },
        "internet": {"online": online, "host": "huggingface.co"},
    }


def test_design_examples_classify_as_documented():
    # DESIGN 3.1 test matrix: {vram:24GB}->High {12GB}->Medium {4GB}->Low
    assert ms.classify(profile(24))["tier"] == "high"
    assert ms.classify(profile(12))["tier"] == "medium"
    assert ms.classify(profile(4))["tier"] == "low"


def test_boundaries_follow_the_single_config():
    config = ms.load_config()
    mins = {tier: config["tiers"][tier]["min_vram_gb"] for tier in ("high", "medium", "low")}

    assert ms.classify(profile(mins["high"]))["tier"] == "high"
    assert ms.classify(profile(mins["high"] - 0.01))["tier"] == "medium"
    assert ms.classify(profile(mins["medium"]))["tier"] == "medium"
    assert ms.classify(profile(mins["medium"] - 0.01))["tier"] == "low"
    assert ms.classify(profile(mins["low"]))["tier"] == "low"

    below = config["unsupported"]["min_vram_gb"] - 0.01
    result = ms.classify(profile(below))
    assert result["tier"] == "unsupported"
    assert result["verdict"] == "Not supported on this computer"
    assert str(config["unsupported"]["min_vram_gb"]) in result["verdict_copy"]


def test_tier_order_is_monotonic_in_measured_vram():
    tiers = [ms.classify(profile(v / 2))["tier"] for v in range(0, 65)]  # 0..32 GB in 0.5 steps
    order = {name: index for index, name in enumerate(ms.TIER_ORDER)}
    ranks = [order[tier] for tier in tiers]
    # higher VRAM must never classify worse: ranks are non-increasing (high=0 is best)
    assert ranks == sorted(ranks, reverse=True), "better hardware must never classify worse"


def test_no_gpu_is_unsupported_with_plain_nvidia_note():
    result = ms.classify(profile(None, None, present=False))
    assert result["tier"] == "unsupported"
    assert result["verdict"] == "Not supported on this computer"
    assert "NVIDIA" in result["cpu_mode"]["note"]
    assert "none was found" in result["verdict_copy"]
    assert "No graphics card was found" in result["graphics_note"]
    assert "turned on" in result["graphics_note"]


def test_graphics_wording_simulated_profiles():
    igpu = ms.classify(profile(cuda=False, gpu_name="Intel UHD Graphics 770"))
    assert igpu["tier"] == "unsupported"
    assert igpu["graphics_note"].startswith("Intel UHD Graphics 770 found; fast training needs an NVIDIA")

    driver = ms.classify(profile(cuda=False))  # default profile name is an NVIDIA card
    assert driver["tier"] == "unsupported"
    assert "driver is not working" in driver["graphics_note"]
    assert "Reinstall the latest NVIDIA driver" in driver["graphics_note"]

    for gb, tier in ((4, "low"), (8, "medium"), (12, "medium"), (24, "high")):
        named = ms.classify(profile(gb, gpu_name="NVIDIA GeForce RTX 4070"))
        assert named["tier"] == tier
        assert "NVIDIA GeForce RTX 4070" in named["graphics_note"]
        assert f"{float(gb)} GB" in named["graphics_note"]
        # Display name never affects tiering (same profile, iGPU name -> same tier when CUDA ok).
        assert ms.classify(profile(gb, gpu_name="Intel UHD Graphics 770"))["tier"] == tier


def test_no_torch_installed_still_classifies_by_smi_gpu():
    # Packaged first run: nvidia-smi sees the GPU, torch is not downloaded yet.
    # Tier comes from measured VRAM; needs_runtime flags the pending setup.
    p = profile(4)
    p["gpu"]["torch_available"] = False
    p["gpu"]["torch_cuda_available"] = False
    result = ms.classify(p)
    assert result["tier"] == "low"
    assert result["needs_runtime"] is True
    assert result["torch_available"] is False
    assert any("not installed" in r for r in result["reasons"])


def test_torch_cpu_build_is_unsupported():
    # GPU visible but torch is a CPU-only build: {torch+cpu} from the design list
    result = ms.classify(profile(cuda=False))
    assert result["tier"] == "unsupported"
    assert "working driver" in result["verdict_copy"]
    assert "driver is not working" in result["graphics_note"]


def test_missing_bitsandbytes_disables_qlora_with_reason():
    result = ms.classify(profile(bnb=False))
    assert result["qlora"]["available"] is False
    assert "bitsandbytes is not installed" in result["qlora"]["reason"]


def test_4bit_fit_rows_need_bitsandbytes():
    # A 4-bit row must never say "fits" when 4-bit training cannot run at all.
    result = ms.classify(profile(24, bnb=False))
    rows = {item["id"]: item for item in result["fit"]}
    four_bit = [item for item in ms.load_config()["model_fit_classes"] if item.get("requires_4bit")]
    assert four_bit, "config marks the 4-bit model classes"
    for entry in four_bit:
        row = rows[entry["id"]]
        assert row["fits"] is False
        assert row["needs_4bit_support"] is True
        assert "4-bit" in row["reason"]
    assert rows["seven_b_full"]["needs_4bit_support"] is False

    # With bitsandbytes available the same 24 GB machine fits them again.
    ok_rows = {item["id"]: item for item in ms.classify(profile(24, bnb=True))["fit"]}
    for entry in four_bit:
        assert ok_rows[entry["id"]]["needs_4bit_support"] is False
        assert ok_rows[entry["id"]]["fits"] is True


def test_low_free_vram_warns_to_close_apps():
    # design list: {vram:4GB, free:1GB} -> Low + ask
    result = ms.classify(profile(4, 1))
    assert result["tier"] == "low"
    assert any("close other apps" in warning for warning in result["warnings"])


def test_low_free_ram_warns():
    result = ms.classify(profile(24, ram_free_gb=1.0))
    assert any("memory is free right now" in warning for warning in result["warnings"])


def test_gpu_name_is_never_used_for_tiering():
    a = ms.classify(profile(12, gpu_name="NVIDIA GeForce RTX 3060"))
    b = ms.classify(profile(12, gpu_name="Totally Different Card 9000"))
    assert a["tier"] == b["tier"]
    assert a["verdict"] == b["verdict"]
    # the name may appear only in the display-only graphics_note, never in tiering fields
    assert "3060" in a["graphics_note"]
    assert "3060" not in json.dumps({k: v for k, v in a.items() if k not in ("fit", "graphics_note")})


def test_verdicts_and_unverified_flag():
    config = ms.load_config()
    known = {"Estimated to fit", "Will be slow", "Not supported on this computer"}
    for vram in (0, 4, 8, 16, 24):
        result = ms.classify(profile(vram))
        assert result["verdict"] in known
        # unverified thresholds never claim readiness
        assert result["verdict"] != "Ready to train"
        assert result["unverified"] is True
        assert result["config_version"] == config["config_version"]
        assert result["reasons"], "every verdict carries measured reasons"
        assert result["limits"]


def test_ready_wording_only_after_a_measured_run(monkeypatch):
    # While estimates are unverified, fitting tiers say "Estimated to fit".
    assert ms.classify(profile(8))["verdict"] == "Estimated to fit"
    assert ms.classify(profile(24))["verdict"] == "Estimated to fit"
    # A measured run flips the config to verified: only then claim readiness.
    real_config = ms.load_config()
    monkeypatch.setattr(ms, "load_config", lambda: {**real_config, "unverified": False})
    assert ms.classify(profile(8))["verdict"] == "Ready to train"
    assert ms.classify(profile(24))["verdict"] == "Ready to train"
    assert ms.classify(profile(4))["verdict"] == "Will be slow"


def test_fit_classes_use_estimates_and_report_freely():
    tiny = ms.classify(profile(4, 4))
    fits = {item["id"]: item for item in tiny["fit"]}
    assert fits["tiny_1b"]["fits"] is True
    assert fits["seven_b_full"]["fits"] is False
    assert "GB" in fits["seven_b_full"]["reason"]
    for item in tiny["fit"]:
        assert item["unverified"] is True

    big = {item["id"]: item for item in ms.classify(profile(24, 24))["fit"]}
    assert all(item["fits"] for item in big.values())

    # fits capacity-wise, but free-now is called out
    busy = {item["id"]: item for item in ms.classify(profile(8, 1))["fit"]}
    assert busy["seven_b_qlora"]["fits"] is True
    assert "free right now" in busy["seven_b_qlora"]["reason"]


def test_config_is_the_single_source_and_stays_honest():
    config = ms.load_config()
    assert config["unverified"] is True
    thresholds = [config["tiers"][tier]["min_vram_gb"] for tier in ("high", "medium", "low")]
    assert thresholds == sorted(thresholds, reverse=True)
    for tier in ("high", "medium", "low"):
        assert config["tiers"][tier]["basis"]
    for model_class in config["model_fit_classes"]:
        assert model_class["basis"]
        assert model_class["estimated_vram_gb"] > 0
    assert config["preflight"]["block_below_disk_free_gb"] > 0


def test_preflight_ok_when_hardware_is_fine():
    result = ms.run_preflight(hardware_payload())
    assert result["ok"] is True
    assert result["blockers"] == []
    assert result["warnings"] == []
    assert result["unverified"] is True


def test_preflight_blocks_unsupported_tier():
    result = ms.run_preflight(hardware_payload(machine_profile=profile(None, None, present=False)))
    assert result["ok"] is False
    assert [blocker["code"] for blocker in result["blockers"]] == ["no_gpu_training"]


def test_preflight_blocks_low_disk_with_path_and_minimum():
    config = ms.load_config()
    result = ms.run_preflight(hardware_payload(disk_free_gb=2.0))
    assert result["ok"] is False
    blocker = next(b for b in result["blockers"] if b["code"] == "low_disk")
    assert "C:\\TuningSea data" in blocker["message"]
    assert str(config["preflight"]["block_below_disk_free_gb"]) in blocker["message"]


def test_preflight_warns_when_offline_and_when_memory_is_busy():
    result = ms.run_preflight(hardware_payload(machine_profile=profile(4, 0.5), disk_free_gb=500.0, online=False))
    codes = {warning["code"] for warning in result["warnings"]}
    assert {"offline", "low_free_memory"} <= codes
    assert result["ok"] is True  # warnings never block
