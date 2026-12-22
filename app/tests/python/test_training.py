"""Slice 4 training jobs: presets, preflight, stop callback, failure paths."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from ts_backend.storage import db
from ts_backend.system.settings import update_settings
from ts_backend.training import jobs as jobs_mod
from ts_backend.training.presets import (
    PRESETS,
    PresetError,
    effective_preset,
    lower_preset,
    validate_overrides,
    validate_stored_preset,
)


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


def test_CTL_TRAIN_02_stop_callback_sets_should_save_and_should_training_stop(tmp_path: Path) -> None:
    stop_file = tmp_path / "STOP"

    class Control:
        should_training_stop = False
        should_save = False
        should_epoch_stop = False

    callback = jobs_mod.StopFileCallback(stop_file)
    # transformers calls every on_* event (on_init_end via TrainerCallback);
    # ours must inherit the no-op defaults, not crash on the others.
    assert hasattr(callback, "on_init_end")
    assert callable(callback.on_init_end)
    control = Control()
    # Call a range of Trainer hooks to prove we don't AttributeError.
    for hook in ("on_init_end", "on_train_begin", "on_train_end", "on_epoch_begin",
                 "on_epoch_end", "on_log", "on_prediction_step", "on_save", "on_evaluate"):
        fn = getattr(callback, hook)
        # Most hooks return control or None; they must not raise.
        try:
            fn(None, None, control)
        except TypeError:
            # Some hooks have different signatures; try the common alternatives.
            try:
                fn(None, None, None, control)
            except TypeError:
                fn()
    assert callback.on_step_end(None, None, control) is control
    assert control.should_training_stop is False
    assert control.should_save is False
    assert control.should_epoch_stop is False
    stop_file.write_text("stop\n", encoding="utf-8")
    callback.on_step_end(None, None, control)
    # DESIGN A-0.4c: checkpoint now AND stop, so pause keeps recent progress.
    assert control.should_training_stop is True
    assert control.should_save is True
    assert control.should_epoch_stop is True
    # The substep path (gradient-accumulation steps) behaves the same.
    substep_control = Control()
    callback.on_substep_end(None, None, substep_control)
    assert substep_control.should_training_stop is True
    assert substep_control.should_save is True


def test_CTL_TRAIN_02b_missing_transformers_gives_clear_runtime_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import builtins
    import sys

    real_import = builtins.__import__

    def fake_import(name, *a, **k):
        if name == "transformers" or name.startswith("transformers."):
            raise ModuleNotFoundError("No module named 'transformers'")
        return real_import(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    for mod in list(sys.modules):
        if mod == "transformers" or mod.startswith("transformers."):
            monkeypatch.delitem(sys.modules, mod, raising=False)

    cb = jobs_mod.StopFileCallback(tmp_path / "STOP")
    with pytest.raises(RuntimeError) as ei:
        cb.on_init_end(None, None, None)
    msg = str(ei.value).lower()
    assert "training runtime" in msg and "missing" in msg
    # must be a clear runtime error, not a hook AttributeError
    assert not isinstance(ei.value, AttributeError)

def test_classify_failure_oom_disk_crash() -> None:
    code, message, _ = jobs_mod.classify_failure("torch.OutOfMemoryError: CUDA out of memory", has_checkpoint=True)
    assert code == "out_of_memory"
    assert "saved progress is safe" in message
    code, _, _ = jobs_mod.classify_failure("OSError: [Errno 28] No space left on device")
    assert code == "low_disk"
    code, _, _ = jobs_mod.classify_failure("boom")
    assert code == "crashed"


def test_classify_failure_traceback_names_last_exception_never_generic_crash() -> None:
    log = (
        "INFO start\n"
        "Traceback (most recent call last):\n"
        '  File "trainer.py", line 1468, in train\n'
        "TypeError: _gradient_checkpointing_enable() got an unexpected keyword argument 'every_n_layers'\n"
    )
    code, message, _ = jobs_mod.classify_failure(log)
    assert code != "crashed"
    assert "every_n_layers" in message
    assert "Nothing was saved yet" in message
    assert "saved progress is safe" not in message

    code, message, _ = jobs_mod.classify_failure(log, has_checkpoint=True)
    assert code != "crashed"
    assert "saved progress is safe" in message

    detail = jobs_mod.traceback_detail(log)
    assert detail is not None and "TypeError" in detail and "Traceback" in detail


def test_detailed_job_checkpoint_fields_and_error_detail(data_dir: Path) -> None:
    preset_json = json.dumps(effective_preset("low"))
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('failed', 'Qwen/Qwen2.5-0.5B-Instruct', 'tiny', 'low', '4bit', ?, ?, ?)",
            (
                preset_json,
                str(data_dir / "runs" / "7" / "output"),
                str(data_dir / "runs" / "7" / "train.log"),
            ),
        )
        no_cp_id = int(cursor.lastrowid)
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('failed', 'Qwen/Qwen2.5-0.5B-Instruct', 'tiny', 'low', '4bit', ?, ?, ?)",
            (
                preset_json,
                str(data_dir / "runs" / "8" / "output"),
                str(data_dir / "runs" / "8" / "train.log"),
            ),
        )
        with_cp_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    traceback = "Traceback (most recent call last):\nTypeError: boom at step 0\n"
    for run_dir in ("7", "8"):
        log = data_dir / "runs" / run_dir / "train.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        log.write_text(traceback, encoding="utf-8")
    (data_dir / "runs" / "8" / "output" / "checkpoint-10").mkdir(parents=True)
    (data_dir / "runs" / "8" / "output" / "checkpoint-10" / "trainer_state.json").write_text("{}", encoding="utf-8")

    no_cp = jobs_mod.detailed_job(no_cp_id)
    assert no_cp is not None and no_cp["has_checkpoint"] is False and no_cp["resumable"] is False
    assert no_cp["error_detail"] is not None and "TypeError: boom at step 0" in no_cp["error_detail"]
    with_cp = jobs_mod.detailed_job(with_cp_id)
    assert with_cp is not None and with_cp["has_checkpoint"] is True and with_cp["resumable"] is True
    assert with_cp["checkpoint"] and with_cp["checkpoint"].endswith("checkpoint-10")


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
    # No checkpoint exists for this run, so it must not claim progress is safe.
    assert "Nothing was saved yet" in jobs[0]["error_plain"]
    assert "saved progress is safe" not in jobs[0]["error_plain"]


def test_detailed_job_log_tail_hides_dataset_text_with_fake_secret(data_dir: Path) -> None:
    secret = "FAKE-DATASET-SECRET-do-not-leak-67890"
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('failed', 'Qwen/Qwen2.5-0.5B-Instruct', 'tiny', 'low', '4bit', '{}', ?, ?)",
            (str(data_dir / "runs" / "9" / "output"), str(data_dir / "runs" / "9" / "train.log")),
        )
        job_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    log = data_dir / "runs" / "9" / "train.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text(
        "training example:\n"
        "input_ids:\n[111, 222, 333]\n"
        "inputs:\n"
        f"question containing {secret}\n"
        "labels:\n"
        f"{secret} answer\n"
        "[INFO|2026-01-01] after example\n"
        "Traceback (most recent call last):\n"
        "TypeError: synthetic failure\n",
        encoding="utf-8",
    )
    job = jobs_mod.detailed_job(job_id)
    assert job is not None
    joined = "\n".join(job["log_tail"])
    assert secret not in joined and "111, 222" not in joined
    assert "[hidden]" in joined
    assert job["error_detail"] is not None and secret not in job["error_detail"]


def test_reconcile_with_checkpoint_says_progress_is_safe(data_dir: Path) -> None:
    output = data_dir / "runs" / "3" / "output"
    (output / "checkpoint-5").mkdir(parents=True)
    (output / "checkpoint-5" / "trainer_state.json").write_text("{}", encoding="utf-8")
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('running', 'x', 'y', 'low', '4bit', '{}', ?, '')",
            (str(output),),
        )
        conn.commit()
    finally:
        conn.close()
    assert jobs_mod.reconcile() == 1
    job = jobs_mod.list_jobs()[0]
    assert "saved progress is safe" in job["error_plain"]


def test_terminate_orphan_requires_exact_runner_path(monkeypatch) -> None:
    calls: list[str] = []

    class FakeProc:
        def __init__(self, pid: int) -> None:
            self.pid = pid

        def status(self) -> str:
            return "running"

        def cmdline(self) -> list[str]:
            return ["python", r"C:\runs\123\runner.py", r"C:\runs\123\job.json"]

        def children(self, recursive: bool = False) -> list:
            return []

        def terminate(self) -> None:
            calls.append("terminate")

        def kill(self) -> None:
            calls.append("kill")

    monkeypatch.setattr(jobs_mod.psutil, "Process", FakeProc)
    monkeypatch.setattr(jobs_mod.psutil, "wait_procs", lambda procs, timeout=None: (list(procs), []))

    jobs_mod._terminate_orphan(1, 4242)
    assert calls == [], "job 1 must not terminate job 123's runner on a recycled pid"
    jobs_mod._terminate_orphan(123, 4242)
    assert calls == ["terminate"]


def test_build_train_args_includes_resume_and_quantization(tmp_path: Path) -> None:
    job = {"dataset_stem": "tiny", "output_dir": str(tmp_path / "out")}
    args = jobs_mod.build_train_args(
        job, effective_preset("low"), MODEL, tmp_path / "model", tmp_path, "/x/checkpoint-10"
    )
    assert args["quantization_bit"] == 4
    assert args["template"] == "qwen"
    assert args["resume_from_checkpoint"] == "/x/checkpoint-10"
    assert args["do_train"] is True
    assert args["overwrite_output_dir"] is False


def test_job_progress_reads_current_steps_keys(data_dir: Path, tmp_path: Path) -> None:
    out = tmp_path / "output"
    out.mkdir(parents=True)
    (out / "trainer_log.jsonl").write_text(
        '{"loss": 1.5, "current_steps": 7, "total_steps": 48, "epoch": 0.1}\n'
        '{"loss": 1.2, "current_steps": 9, "total_steps": 48, "epoch": 0.2}\n'
        '{"current_steps": 48, "total_steps": 48}\n',
        encoding="utf-8",
    )
    progress = jobs_mod.job_progress(
        {"output_dir": str(out), "dataset_stem": "missing", "preset": {}, "started_at": None}
    )
    assert progress["current_step"] == 9
    assert progress["total_steps"] == 48
    assert len(progress["losses"]) == 2


def test_latest_checkpoint_is_numeric_and_requires_trainer_state(tmp_path: Path) -> None:
    out = tmp_path / "output"
    for name in ("checkpoint-2", "checkpoint-10", "checkpoint-9"):
        directory = out / name
        directory.mkdir(parents=True)
        (directory / "trainer_state.json").write_text("{}", encoding="utf-8")
    partial = out / "checkpoint-99"
    partial.mkdir(parents=True)  # no trainer_state.json: must be ignored
    latest = jobs_mod._latest_checkpoint(out)
    assert latest is not None and latest.name == "checkpoint-10"


def test_resume_rejects_completed_and_missing_checkpoint(data_dir: Path) -> None:
    preset_json = json.dumps(effective_preset("low"))
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('completed', 'Qwen/Qwen2.5-0.5B-Instruct', 'tiny', 'low', '4bit', ?, ?, '')",
            (preset_json, str(data_dir / "runs" / "1" / "output")),
        )
        completed_id = int(cursor.lastrowid)
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES ('paused', 'Qwen/Qwen2.5-0.5B-Instruct', 'tiny', 'low', '4bit', ?, ?, '')",
            (preset_json, str(data_dir / "runs" / "2" / "output")),
        )
        paused_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    (data_dir / "runs" / "2" / "output").mkdir(parents=True, exist_ok=True)

    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.resume_job(completed_id)
    assert exc.value.code == "invalid_transition"

    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.resume_job(paused_id)
    assert exc.value.code == "no_checkpoint"
    assert "Nothing was saved yet" in exc.value.message


def test_tier_presets_carry_gradient_checkpointing_and_precision() -> None:
    # Aligned to tier docs WITHOUT changing quantization/save behaviour:
    # medium/low checkpoint activations, CUDA tiers use the verified fp16
    # spike recipe, unsupported (CPU) uses neither.
    assert PRESETS["high"]["gradient_checkpointing"] is False
    assert PRESETS["high"]["precision"] == "fp16"
    for tier in ("medium", "low"):
        assert effective_preset(tier)["gradient_checkpointing"] is True
        assert effective_preset(tier)["precision"] == "fp16"
        assert effective_preset(tier)["quantization_bit"] == 4
    unsupported = effective_preset("unsupported")
    assert unsupported["gradient_checkpointing"] is False
    assert unsupported["precision"] == "none"
    assert unsupported["quantization_bit"] is None


def test_validate_stored_preset_accepts_new_keys_and_fails_closed_on_old() -> None:
    current = effective_preset("low")
    assert validate_stored_preset(current, "low") == current
    # bf16 remains an accepted stored precision (future presets), still closed otherwise.
    assert validate_stored_preset({**current, "precision": "bf16"}, "low")["precision"] == "bf16"

    # Decision (presets.py): pre-field stored presets fail closed - no silent
    # migration of memory/precision settings mid-resume.
    old_style = {k: v for k, v in current.items() if k not in ("gradient_checkpointing", "precision")}
    with pytest.raises(PresetError):
        validate_stored_preset(old_style, "low")
    with pytest.raises(PresetError):
        validate_stored_preset({**current, "precision": "fp32"}, "low")
    with pytest.raises(PresetError):
        validate_stored_preset({**current, "gradient_checkpointing": 1}, "low")
    with pytest.raises(PresetError):
        validate_stored_preset({**current, "smuggled": True}, "low")


def test_build_train_args_gradient_checkpointing_and_precision(tmp_path: Path) -> None:
    job = {"dataset_stem": "tiny", "output_dir": str(tmp_path / "out")}

    low_args = jobs_mod.build_train_args(job, effective_preset("low"), MODEL, tmp_path / "model", tmp_path, None)
    assert low_args["gradient_checkpointing"] is True
    assert low_args["fp16"] is True
    assert low_args["bf16"] is False
    assert low_args["quantization_bit"] == 4  # quantization behaviour preserved

    high_args = jobs_mod.build_train_args(job, effective_preset("high"), MODEL, tmp_path / "model", tmp_path, None)
    assert high_args["gradient_checkpointing"] is False
    assert high_args["fp16"] is True
    assert high_args["bf16"] is False

    unsupported_args = jobs_mod.build_train_args(
        job, effective_preset("unsupported"), MODEL, tmp_path / "model", tmp_path, None
    )
    assert unsupported_args["gradient_checkpointing"] is False
    assert unsupported_args["fp16"] is False
    assert unsupported_args["bf16"] is False
    assert "quantization_bit" not in unsupported_args


@pytest.mark.parametrize(
    "requested,measured,expected",
    [
        ("high", "high", "high"),
        ("high", "medium", "medium"),
        ("high", "low", "low"),
        ("high", "unsupported", "unsupported"),
        ("medium", "high", "medium"),  # below measured is allowed
        ("low", "high", "low"),
        ("low", "medium", "low"),
        ("unsupported", "high", "unsupported"),
    ],
)
def test_CTL_TRAIN_01_cap_tier_never_exceeds_measured(requested: str, measured: str, expected: str) -> None:
    assert jobs_mod._cap_tier(requested, measured) == expected


def _stub_start_job(monkeypatch, data_dir: Path, measured_tier: str) -> dict:
    spawned: dict = {}
    monkeypatch.setattr(jobs_mod, "get_model", lambda repo_id: MODEL)
    monkeypatch.setattr(jobs_mod, "collect_hardware", lambda: {"machine_sense": {"tier": measured_tier}})
    monkeypatch.setattr(jobs_mod, "preflight", lambda *args, **kwargs: [])
    monkeypatch.setattr(jobs_mod, "_spawn", lambda job, args: spawned.update(job=job, args=args))
    monkeypatch.setattr(jobs_mod.model_download, "models_dir", lambda: Path(data_dir) / "models")
    return spawned


def test_training_estimate_large_data_offers_sample(data_dir: Path, monkeypatch) -> None:
    monkeypatch.setattr(jobs_mod, "get_model", lambda repo_id: MODEL)
    datasets = Path(data_dir) / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    (datasets / "big-train.jsonl").write_text(
        "".join(json.dumps({"instruction": "Q", "output": "A"}) + "\n" for _ in range(3000)), encoding="utf-8"
    )
    estimate = jobs_mod.training_estimate(MODEL["id"], "big", "low")
    assert estimate["total_rows"] == 3000 and estimate["rows"] == 3000
    assert estimate["total_steps"] == 750  # ceil(3000 / (1*4)) * 1 epoch (low)
    assert estimate["estimated_minutes"] > 0
    assert estimate["large"] is True and estimate["sample_rows"] == 500
    assert "3,000 examples" in estimate["message"]

    sampled = jobs_mod.training_estimate(MODEL["id"], "big", "low", sample_rows=500)
    assert sampled["rows"] == 500 and sampled["sample_applied"] == 500
    assert sampled["total_steps"] == 125 and sampled["large"] is False

    percent = jobs_mod.training_estimate(MODEL["id"], "big", "low", sample_rows=300)
    assert percent["rows"] == 300 and percent["sample_applied"] == 300

    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.training_estimate(MODEL["id"], "big", "low", sample_rows=0)
    assert exc.value.code == "invalid_settings"


def test_start_job_sample_rows_caps_max_samples(data_dir: Path, monkeypatch) -> None:
    spawned = _stub_start_job(monkeypatch, data_dir, "low")
    result = jobs_mod.start_job(
        {"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "sample_rows": 500}
    )
    assert spawned["args"]["max_samples"] == 500
    assert result["id"]

    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "sample_rows": "500"})
    assert exc.value.code == "invalid_settings"


def test_sample_rows_persist_and_cap_steps(data_dir: Path, monkeypatch) -> None:
    spawned = _stub_start_job(monkeypatch, data_dir, "low")
    datasets = Path(data_dir) / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    (datasets / "tiny-train.jsonl").write_text(
        "".join(json.dumps({"instruction": "Q", "output": "A"}) + "\n" for _ in range(8)), encoding="utf-8"
    )
    result = jobs_mod.start_job(
        {"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "sample_rows": 2}
    )
    assert spawned["args"]["max_samples"] == 2
    assert result["sample_rows"] == 2
    assert result["total_steps"] == 1
    detailed = jobs_mod.detailed_job(int(result["id"]))
    assert detailed is not None and detailed["sample_rows"] == 2 and detailed["total_steps"] == 1


def test_start_job_caps_client_tier_to_measured(data_dir: Path, monkeypatch) -> None:
    spawned = _stub_start_job(monkeypatch, data_dir, "low")
    result = jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "high"})
    assert result["tier"] == "low"  # effective tier stored/reported, never the client's claim
    assert result["requested_tier"] == "high"
    assert result["measured_tier"] == "low"
    assert result["preset"]["cutoff_len"] == 256  # low preset, not high
    assert result["preset"]["gradient_checkpointing"] is True
    assert spawned["args"]["gradient_checkpointing"] is True
    assert spawned["args"]["fp16"] is True
    stored = jobs_mod.get_job(result["id"])
    assert stored is not None and stored["tier"] == "low"


def test_start_job_allows_tier_below_measured(data_dir: Path, monkeypatch) -> None:
    _stub_start_job(monkeypatch, data_dir, "high")
    result = jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low"})
    assert result["tier"] == "low"
    assert result["requested_tier"] == "low"
    assert result["measured_tier"] == "high"
    assert result["preset"]["cutoff_len"] == 256


def test_goal_presets_are_validated_and_applied() -> None:
    from ts_backend.training.presets import GOALS, PresetError, goal_overrides

    assert GOALS == ("answer", "style", "extract", "summarize")
    for goal in GOALS:
        overrides = goal_overrides(goal)
        for tier in ("high", "medium", "low", "unsupported"):
            preset = effective_preset(tier, overrides)
            assert preset["epochs"] == overrides["epochs"]
            assert preset["learning_rate"] == overrides["learning_rate"]
            assert preset["cutoff_len"] == overrides["cutoff_len"]
            assert preset["quantization_bit"] == {"4bit": 4, "8bit": 8}[overrides["quantization"]]
    with pytest.raises(PresetError):
        goal_overrides("bogus-goal")


def test_start_job_applies_goal_preset_and_rejects_unknown_goal(data_dir: Path, monkeypatch) -> None:
    spawned = _stub_start_job(monkeypatch, data_dir, "low")
    result = jobs_mod.start_job(
        {"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "goal": "extract", "overrides": {}}
    )
    assert result["goal"] == "extract"
    assert result["preset"]["cutoff_len"] == 1024  # extract goal, not the low-tier default 256
    assert result["preset"]["epochs"] == 2
    assert spawned["args"]["cutoff_len"] == 1024
    stored = jobs_mod.get_job(result["id"])
    assert stored is not None and stored["preset"]["cutoff_len"] == 1024

    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "low", "goal": "bogus"})
    assert exc.value.code == "invalid_settings"


def test_start_job_explicit_overrides_win_over_goal(data_dir: Path, monkeypatch) -> None:
    _stub_start_job(monkeypatch, data_dir, "low")
    result = jobs_mod.start_job(
        {
            "repo_id": MODEL["id"],
            "dataset_stem": "tiny",
            "tier": "low",
            "goal": "extract",
            "overrides": {"quantization": "8bit"},
        }
    )
    assert result["preset"]["quantization_bit"] == 8
    assert result["preset"]["cutoff_len"] == 1024


def test_start_job_fails_closed_when_measurement_unavailable(data_dir: Path, monkeypatch) -> None:
    monkeypatch.setattr(jobs_mod, "get_model", lambda repo_id: MODEL)

    def _boom() -> dict:
        raise RuntimeError("nvidia-smi exploded")

    monkeypatch.setattr(jobs_mod, "collect_hardware", _boom)
    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "high"})
    assert exc.value.code == "hardware_unknown"
    assert jobs_mod.list_jobs() == []

    monkeypatch.setattr(jobs_mod, "collect_hardware", lambda: {"machine_sense": {"tier": "mega"}})
    with pytest.raises(jobs_mod.JobError) as exc:
        jobs_mod.start_job({"repo_id": MODEL["id"], "dataset_stem": "tiny", "tier": "high"})
    assert exc.value.code == "hardware_unknown"
    assert jobs_mod.list_jobs() == []


def test_new_run_paths_follow_data_directory_models_stay_managed(data_dir: Path) -> None:
    models_before = jobs_mod.model_download.models_dir()
    assert models_before == db.resolve_data_dir() / "models"
    assert jobs_mod.runs_dir() == Path(data_dir) / "runs"  # default data_directory == app data dir

    old_id = jobs_mod._insert_starting_run(
        repo_id=MODEL["id"],
        dataset_stem="tiny",
        tier="low",
        quantization_label="4bit",
        preset=effective_preset("low"),
    )
    old_job = jobs_mod.get_job(old_id)
    assert old_job is not None
    old_output = old_job["output_dir"]
    assert Path(old_output) == Path(data_dir) / "runs" / str(old_id) / "output"

    # Existing row must be terminal before a second insert (single active job).
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET status = 'failed' WHERE id = ?", (old_id,))
        conn.commit()
    finally:
        conn.close()

    new_root = Path(data_dir) / "user-data"
    new_root.mkdir(parents=True)
    update_settings({"data_directory": str(new_root)})

    assert jobs_mod.runs_dir() == new_root / "runs"
    assert jobs_mod.model_download.models_dir() == models_before  # models stay resolve_data_dir-based
    assert db.resolve_data_dir() == Path(data_dir)  # runtime/DB root unchanged by the setting

    new_id = jobs_mod._insert_starting_run(
        repo_id=MODEL["id"],
        dataset_stem="tiny",
        tier="low",
        quantization_label="4bit",
        preset=effective_preset("low"),
    )
    new_job = jobs_mod.get_job(new_id)
    assert new_job is not None
    assert Path(new_job["output_dir"]) == new_root / "runs" / str(new_id) / "output"
    assert Path(new_job["log_path"]) == new_root / "runs" / str(new_id) / "train.log"
    # Existing rows keep their absolute paths - never rewritten by the move.
    assert jobs_mod.get_job(old_id)["output_dir"] == old_output


@pytest.mark.parametrize(
    "exit_code,status,pause_requested,stop_file,adapter,expected_status,expected_error",
    [
        # Failure outranks stopping AND a complete adapter.
        (1, "stopping", True, True, True, jobs_mod.RunStatus.FAILED, None),
        (1, "running", False, False, False, jobs_mod.RunStatus.FAILED, None),
        # Explicit stop intent outranks completion; pause flag picks the target.
        (0, "stopping", True, False, True, jobs_mod.RunStatus.PAUSED, None),
        (0, "stopping", False, False, True, jobs_mod.RunStatus.STOPPED, None),
        (0, "running", True, True, True, jobs_mod.RunStatus.PAUSED, None),
        (0, "running", False, True, False, jobs_mod.RunStatus.STOPPED, None),
        # Completion only with verified adapter files.
        (0, "running", False, False, True, jobs_mod.RunStatus.COMPLETED, None),
        (0, "starting", False, False, True, jobs_mod.RunStatus.COMPLETED, None),
        (0, "running", False, False, False, jobs_mod.RunStatus.FAILED, "incomplete_output"),
    ],
)
def test_watcher_decision_precedence(
    exit_code: int,
    status: str,
    pause_requested: bool,
    stop_file: bool,
    adapter: bool,
    expected_status: jobs_mod.RunStatus,
    expected_error: str | None,
) -> None:
    target, error = jobs_mod._watcher_decision(
        exit_code=exit_code,
        status=status,
        pause_requested=pause_requested,
        stop_file_exists=stop_file,
        adapter_complete=adapter,
    )
    assert target is expected_status
    assert error == expected_error


def test_adapter_complete_requires_both_files(tmp_path: Path) -> None:
    out = tmp_path / "output"
    out.mkdir(parents=True)
    assert jobs_mod._adapter_complete(out) is False
    (out / "adapter_config.json").write_text("{}", encoding="utf-8")
    assert jobs_mod._adapter_complete(out) is False
    (out / "adapter_model.safetensors").write_bytes(b"x")
    assert jobs_mod._adapter_complete(out) is True


class _FakeProc:
    """Duck-typed Popen stand-in (pid=None forces the Popen-handle path)."""

    def __init__(self) -> None:
        self.pid: int | None = None
        self._exit: int | None = None
        self.terminate_calls = 0
        self.kill_calls = 0

    def poll(self) -> int | None:
        return self._exit

    def terminate(self) -> None:
        self.terminate_calls += 1
        self._exit = 0

    def kill(self) -> None:
        self.kill_calls += 1
        self._exit = -9

    def wait(self, timeout: float | None = None) -> int:
        return self._exit or 0


def test_terminate_current_for_shutdown_fake_proc_idempotent(monkeypatch) -> None:
    fake = _FakeProc()
    monkeypatch.setattr(jobs_mod, "_current_proc", fake)
    assert jobs_mod.terminate_current_for_shutdown(timeout=0.1) is True
    assert fake.terminate_calls == 1
    assert jobs_mod._current_proc is None
    # Second call is a guarded no-op: no double signal.
    assert jobs_mod.terminate_current_for_shutdown(timeout=0.1) is False
    assert fake.terminate_calls == 1


def test_terminate_current_for_shutdown_noop_when_absent_or_exited(monkeypatch) -> None:
    monkeypatch.setattr(jobs_mod, "_current_proc", None)
    assert jobs_mod.terminate_current_for_shutdown(timeout=0.1) is False

    exited = _FakeProc()
    exited._exit = 0
    monkeypatch.setattr(jobs_mod, "_current_proc", exited)
    assert jobs_mod.terminate_current_for_shutdown(timeout=0.1) is False
    assert exited.terminate_calls == 0
    assert jobs_mod._current_proc is None


def test_terminate_current_for_shutdown_real_subprocess(monkeypatch) -> None:
    proc = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(60)"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        monkeypatch.setattr(jobs_mod, "_current_proc", proc)
        assert proc.poll() is None
        assert jobs_mod.terminate_current_for_shutdown(timeout=5) is True
        assert proc.wait(timeout=10) is not None
        assert jobs_mod._current_proc is None
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=10)


def _checkpoint(out: Path, step: int, *, valid: bool = True, payload: bytes = b"x" * 10) -> Path:
    ckpt = out / f"checkpoint-{step}"
    ckpt.mkdir(parents=True, exist_ok=True)
    if valid:
        (ckpt / "trainer_state.json").write_text("{}", encoding="utf-8")
    (ckpt / "optimizer.pt").write_bytes(payload)
    return ckpt


def test_CTL_STORAGE_04_prune_keeps_only_last_checkpoint(tmp_path: Path) -> None:
    out = tmp_path / "output"
    out.mkdir()
    _checkpoint(out, 10)
    _checkpoint(out, 20)
    _checkpoint(out, 99, valid=False)  # partial: newer number, no trainer state
    (out / "adapter_model.safetensors").write_bytes(b"adapter")

    result = jobs_mod.prune_checkpoints(out)
    assert result["kept"] == "checkpoint-20"
    assert result["removed"] == ["checkpoint-10", "checkpoint-99"]
    assert result["freed_bytes"] > 0
    assert (out / "checkpoint-20").is_dir()
    assert not (out / "checkpoint-10").exists() and not (out / "checkpoint-99").exists()
    assert (out / "adapter_model.safetensors").exists(), "adapter product untouched"


def test_prune_keep_all_and_no_valid_checkpoint_are_noops(tmp_path: Path) -> None:
    out = tmp_path / "output"
    out.mkdir()
    _checkpoint(out, 10)
    _checkpoint(out, 20)
    kept_all = jobs_mod.prune_checkpoints(out, keep_all=True)
    assert kept_all["removed"] == [] and (out / "checkpoint-10").exists()

    partial_only = tmp_path / "partial"
    partial_only.mkdir()
    _checkpoint(partial_only, 5, valid=False)
    result = jobs_mod.prune_checkpoints(partial_only)
    assert result["kept"] is None and result["removed"] == []
    assert (partial_only / "checkpoint-5").exists(), "fail-safe: delete nothing"
