"""Slice 4 training jobs: presets, preflight, stop callback, failure paths."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ts_backend.storage import db
from ts_backend.training import jobs as jobs_mod
from ts_backend.training.presets import PresetError, effective_preset, lower_preset, validate_overrides


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


MODEL = {
    "id": "TestOrg/tiny-test",
    "display_name": "tiny-test",
    "params_b": 0.5,
    "license": "apache-2.0",
    "gated": False,
    "template": "qwen",
    "size_bytes": 1000,
    "weights_bytes": 900,
    "est_4bit_gb": 2.32,
    "revision": "abc",
    "files": [],
}


def test_presets_are_tier_bound_and_overrides_validated() -> None:
    assert effective_preset("low")["quantization_bit"] == 4
    assert effective_preset("low", {"epochs": 3})["epochs"] == 3
    with pytest.raises(PresetError):
        effective_preset("low", {"epochs": 9})
    with pytest.raises(PresetError):
        validate_overrides({"learning_rate": 0.5})
    with pytest.raises(PresetError):
        validate_overrides({"anything_else": 1})
    assert lower_preset("medium")["cutoff_len"] == 256
    assert lower_preset("unsupported")["quantization_bit"] is None


def test_preflight_reports_each_blocker(data_dir: Path, monkeypatch) -> None:
    preset = effective_preset("low")
    monkeypatch.setattr(jobs_mod.model_download, "installed_models", lambda: {})
    monkeypatch.setattr(jobs_mod, "_free_disk_bytes", lambda: 10**12)
    monkeypatch.setattr(jobs_mod, "collect_gpu", lambda: {"present": True, "vram_free_bytes": 8 * 1024**3})
    monkeypatch.setattr(jobs_mod, "collect_ram", lambda: {"available_bytes": 8 * 1024**3, "total_bytes": 16 * 1024**3})

    blockers = jobs_mod.preflight(MODEL["id"], "missing-dataset", MODEL, preset)
    codes = {b["code"] for b in blockers}
    assert "model_not_installed" in codes
    assert "dataset_invalid" in codes

    # dataset present + model installed -> clean
    datasets = Path(data_dir) / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    (datasets / "tiny-train.jsonl").write_text(
        "".join(json.dumps({"instruction": "Q", "output": "A"}) + "\n" for _ in range(5)), encoding="utf-8"
    )
    monkeypatch.setattr(
        jobs_mod.model_download,
        "installed_models",
        lambda: {MODEL["id"]: {"downloaded": True, "path": "x"}},
    )
    assert jobs_mod.preflight(MODEL["id"], "tiny", MODEL, preset) == []


def test_preflight_disk_and_running_job(data_dir: Path, monkeypatch) -> None:
    preset = effective_preset("low")
    monkeypatch.setattr(jobs_mod.model_download, "installed_models", lambda: {MODEL["id"]: {"downloaded": True}})
    monkeypatch.setattr(jobs_mod, "_free_disk_bytes", lambda: 0)
    monkeypatch.setattr(jobs_mod, "collect_gpu", lambda: {"present": False, "vram_free_bytes": None})
    monkeypatch.setattr(jobs_mod, "collect_ram", lambda: {"available_bytes": 8 * 1024**3, "total_bytes": 16 * 1024**3})
    datasets = Path(data_dir) / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    (datasets / "tiny-train.jsonl").write_text("{}\n", encoding="utf-8")

    codes = {b["code"] for b in jobs_mod.preflight(MODEL["id"], "tiny", MODEL, preset)}
    assert "low_disk" in codes

    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('running', 'x', 'y', 'low', '4bit', '{}', '', '')"
        )
        conn.commit()
    finally:
        conn.close()
    codes = {b["code"] for b in jobs_mod.preflight(MODEL["id"], "tiny", MODEL, preset)}
    assert "job_running" in codes


def test_stop_callback_sets_should_training_stop(tmp_path: Path) -> None:
    stop_file = tmp_path / "STOP"

    class Control:
        should_training_stop = False

    callback = jobs_mod.StopFileCallback(stop_file)
    # transformers calls every on_* event; ours must not crash on the others
    assert hasattr(callback, "on_init_end")
    control = Control()
    callback.on_step_end(None, None, control)
    assert control.should_training_stop is False
    stop_file.write_text("stop\n", encoding="utf-8")
    callback.on_step_end(None, None, control)
    assert control.should_training_stop is True


def test_classify_failure_oom_disk_crash() -> None:
    code, message, _ = jobs_mod.classify_failure("torch.OutOfMemoryError: CUDA out of memory")
    assert code == "out_of_memory"
    assert "saved progress is safe" in message
    code, _, _ = jobs_mod.classify_failure("OSError: [Errno 28] No space left on device")
    assert code == "low_disk"
    code, _, _ = jobs_mod.classify_failure("boom")
    assert code == "crashed"


def test_reconcile_marks_running_jobs_interrupted(data_dir: Path) -> None:
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('running', 'x', 'y', 'low', '4bit', '{}', '', '')"
        )
        conn.commit()
    finally:
        conn.close()
    assert jobs_mod.reconcile() == 1
    jobs = jobs_mod.list_jobs()
    assert jobs[0]["status"] == "interrupted"
    assert "continue" in jobs[0]["error_plain"]


def test_build_train_args_includes_resume_and_quantization(tmp_path: Path) -> None:
    job = {"dataset_stem": "tiny", "output_dir": str(tmp_path / "out")}
    args = jobs_mod.build_train_args(
        job, effective_preset("low"), MODEL, tmp_path / "model", tmp_path, "/x/checkpoint-10"
    )
    assert args["quantization_bit"] == 4
    assert args["template"] == "qwen"
    assert args["resume_from_checkpoint"] == "/x/checkpoint-10"
    assert args["do_train"] is True
