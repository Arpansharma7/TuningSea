"""Hardware detection tests: pure units with injectable seams + one real collection."""

from __future__ import annotations

import json
import platform
import socket
from datetime import datetime

import pytest

from ts_backend.storage import db
from ts_backend.system import hardware
from ts_backend.system.machine_sense import TIER_ORDER, VERDICTS, load_config


def test_parse_nvidia_smi_csv_shapes():
    text = (
        "NVIDIA GeForce RTX 2050, 4096, 3810, 566.36\n"
        "NVIDIA Corporation Second GPU, 24576 , 24000 , 551.86\n"
        "[N/A], [N/A], [N/A], N/A\n"
        "malformed line without commas\n"
        "\n"
    )
    gpus = hardware.parse_nvidia_smi_csv(text)
    assert len(gpus) == 3
    assert gpus[0] == {
        "name": "NVIDIA GeForce RTX 2050",
        "vram_total_mib": 4096.0,
        "vram_free_mib": 3810.0,
        "driver_version": "566.36",
    }
    assert gpus[1]["vram_total_mib"] == 24576.0
    assert gpus[2]["vram_total_mib"] is None and gpus[2]["vram_free_mib"] is None
    assert hardware.parse_nvidia_smi_csv("") == []


def test_bitsandbytes_state_not_installed():
    state = hardware.bitsandbytes_state(True, find_spec=lambda name: None)
    assert state == {
        "installed": False,
        "importable": False,
        "available": False,
        "reason": "bitsandbytes is not installed (4-bit training unavailable)",
    }


def test_bitsandbytes_state_import_failure():
    def boom(name: str) -> object:
        raise RuntimeError("DLL missing")

    state = hardware.bitsandbytes_state(True, find_spec=lambda name: object(), import_module=boom)
    assert state["installed"] is True
    assert state["importable"] is False
    assert state["available"] is False
    assert "failed to import (RuntimeError)" in state["reason"]


def test_bitsandbytes_state_cpu_build():
    state = hardware.bitsandbytes_state(False, find_spec=lambda name: object(), import_module=lambda name: object())
    assert state["installed"] is True and state["importable"] is True
    assert state["available"] is False
    assert "no CUDA support" in state["reason"]


def test_bitsandbytes_state_usable():
    state = hardware.bitsandbytes_state(True, find_spec=lambda name: object(), import_module=lambda name: object())
    assert state["available"] is True


def _closed_local_port() -> int:
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()  # nothing listens on this port anymore -> connection refused
    return port


def test_check_internet_offline_path_is_real():
    result = hardware.check_internet(host="127.0.0.1", port=_closed_local_port(), timeout=1.0)
    assert result["online"] is False
    assert "Couldn't reach" in result["detail"]


def test_check_internet_online_path_is_real():
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    try:
        result = hardware.check_internet(host="127.0.0.1", port=listener.getsockname()[1], timeout=1.0)
        assert result["online"] is True
        assert result["latency_ms"] >= 0
    finally:
        listener.close()


def test_collect_ram_cpu_os_are_measured():
    ram = hardware.collect_ram()
    assert 0 < ram["available_bytes"] <= ram["total_bytes"]
    assert ram["used_bytes"] == ram["total_bytes"] - ram["available_bytes"]

    cpu = hardware.collect_cpu()
    assert cpu["logical_cores"] >= 1
    assert isinstance(cpu["model"], str) and cpu["model"].strip()

    os_info = hardware.collect_os()
    assert os_info["system"] == platform.system()


def test_collect_gpu_without_torch_uses_nvidia_smi(monkeypatch):
    # Hardware detection must work with no torch installed (packaged app,
    # first run): nvidia-smi alone proves the GPU and its VRAM.
    hardware.collect_torch.cache_clear()
    monkeypatch.setattr(
        hardware,
        "query_nvidia_smi",
        lambda: {
            "available": True,
            "detail": "ok",
            "gpus": [
                {
                    "name": "NVIDIA GeForce RTX 2050",
                    "vram_total_mib": 4096,
                    "vram_free_mib": 3500,
                    "driver_version": "616.92",
                }
            ],
        },
    )
    monkeypatch.setattr(
        hardware,
        "collect_torch",
        lambda: {"importable": False, "cuda_build": False, "cuda_available": False, "detail": "no torch"},
    )
    gpu = hardware.collect_gpu()
    assert gpu["present"] is True
    assert gpu["vram_total_bytes"] == 4096 * 1024**2
    assert gpu["cuda_available"] is True  # from nvidia-smi + driver
    assert gpu["torch_available"] is False  # runtime simply not installed yet
    assert gpu["torch_cuda_available"] is False


def test_collect_disk_reports_path_and_usage(tmp_path):
    disk = hardware.collect_disk(str(tmp_path / "not created yet"))
    entry = disk["data_directory"]
    assert entry["path"] == str(tmp_path / "not created yet")
    assert entry["total_bytes"] > 0
    assert entry["free_bytes"] >= 0
    assert isinstance(entry["filesystem"], (str, type(None)))


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def test_collect_hardware_real_machine_shape(data_dir):
    payload = hardware.collect_hardware()

    for key in (
        "schema_version",
        "checked_at",
        "os",
        "cpu",
        "ram",
        "gpu",
        "bitsandbytes",
        "disk",
        "internet",
        "machine_sense",
    ):
        assert key in payload, f"missing {key}"
    assert payload["schema_version"] == db.SCHEMA_VERSION
    datetime.fromisoformat(payload["checked_at"])  # parseable timestamp

    machine = payload["machine_sense"]
    assert machine["tier"] in TIER_ORDER
    assert machine["verdict"] == VERDICTS[machine["tier"]]
    assert machine["unverified"] is True
    assert len(machine["fit"]) == len(load_config()["model_fit_classes"])

    assert payload["gpu"]["present"] in (True, False)
    if payload["gpu"]["present"] and payload["gpu"]["vram_total_bytes"] is not None:
        assert payload["gpu"]["vram_total_bytes"] > 0
    assert payload["internet"]["online"] in (True, False)


def test_save_snapshot_appends_and_never_rewrites(data_dir):
    first = hardware.collect_hardware()
    hardware.save_snapshot(first)
    second = hardware.collect_hardware()
    hardware.save_snapshot(second)

    conn = db.connect(data_dir)
    try:
        rows = conn.execute("SELECT tier, verdict, payload FROM hardware_snapshot ORDER BY id").fetchall()
    finally:
        conn.close()

    assert len(rows) == 2  # append-only: each check is recorded
    for row, payload in zip(rows, (first, second), strict=True):
        assert row["tier"] == payload["machine_sense"]["tier"]
        assert row["verdict"] == payload["machine_sense"]["verdict"]
        decoded = json.loads(row["payload"])
        assert decoded["checked_at"] == payload["checked_at"]
        assert decoded["gpu"]["present"] == payload["gpu"]["present"]
