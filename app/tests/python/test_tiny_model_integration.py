"""Real tiny-model integration (slow): train a few steps, generate, merge-export.

Uses the cached `llamafactory/tiny-random-Llama-3` snapshot and the REAL
training/evaluation/export subprocess templates (no faked runners). Skipped
when the model is not in the local HF cache or llamafactory is not installed,
so the default suite stays fast and offline. Run explicitly with:

    uv run pytest tests/python/test_tiny_model_integration.py -q -m slow
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

pytestmark = pytest.mark.slow

REPO_ID = "llamafactory/tiny-random-Llama-3"
TINY_MODEL_META = {"template": "llama3"}


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    from ts_backend.storage import db

    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def _cached_snapshot() -> Path:
    huggingface_hub = pytest.importorskip("huggingface_hub")
    pytest.importorskip("llamafactory")
    pytest.importorskip("torch")
    pytest.importorskip("transformers")
    try:
        path = huggingface_hub.snapshot_download(REPO_ID, local_files_only=True)
    except Exception:
        pytest.skip(f"{REPO_ID} is not cached locally (local_files_only lookup failed)")
    return Path(path)


def test_tiny_model_train_with_gradient_checkpointing(data_dir: Path, tmp_path: Path) -> None:
    """Regression: the real user path with gradient_checkpointing=True.

    transformers >=5.16 passes every_n_layers/offload from Trainer.train()
    into LlamaFactory's monkey-patched gradient_checkpointing_enable, which
    rejects them (TypeError at step 0, the reported RTX 2050 crash). This
    runs the low-tier GC path (quantization/precision neutralised only so it
    also runs on CPU) through jobs._spawn — the same runner users get.
    """
    from ts_backend.artifacts import adapter_is_complete
    from ts_backend.datasets import import_data as imp
    from ts_backend.storage import db
    from ts_backend.training import jobs as jobs_mod
    from ts_backend.training.presets import effective_preset

    snapshot = _cached_snapshot()
    source = tmp_path / "tiny.csv"
    rows = "".join(f"Say hello {i},Hello number {i}\n" for i in range(8))
    source.write_text(f"question,answer\n{rows}", encoding="utf-8")
    summary = imp.import_file(str(source))
    stem = Path(summary["file_name"]).stem

    preset = {**effective_preset("low"), "quantization_bit": None, "precision": "none"}
    assert preset["gradient_checkpointing"] is True
    job_id = jobs_mod._insert_starting_run(
        repo_id=REPO_ID,
        dataset_stem=stem,
        tier="low",
        quantization_label="none",
        preset=preset,
        dataset_fingerprint=json.dumps(imp.dataset_fingerprints(stem), sort_keys=True),
    )
    output_dir = jobs_mod.runs_dir() / str(job_id) / "output"
    output_dir.mkdir(parents=True, exist_ok=True)
    log_path = jobs_mod.runs_dir() / str(job_id) / "train.log"
    conn = db.connect()
    try:
        conn.execute(
            "UPDATE runs SET output_dir = ?, log_path = ? WHERE id = ?",
            (str(output_dir), str(log_path), job_id),
        )
        conn.commit()
    finally:
        conn.close()
    job = jobs_mod.get_job(job_id)
    assert job is not None
    args = jobs_mod.build_train_args(job, preset, TINY_MODEL_META, snapshot, data_dir, None)
    assert args["gradient_checkpointing"] is True
    assert "quantization_bit" not in args
    jobs_mod._spawn(job, args)

    deadline = time.monotonic() + 600
    final = None
    while time.monotonic() < deadline:
        current = jobs_mod.get_job(job_id)
        assert current is not None
        if current["status"] in {"completed", "failed", "paused", "stopped", "interrupted"}:
            final = current
            break
        time.sleep(2)
    assert final is not None, "GC training subprocess did not finish within the test deadline"
    assert final["status"] == "completed", (
        f"GC training failed: {final.get('error_plain') or final.get('error_code')}"
    )
    assert adapter_is_complete(output_dir), "adapter files missing after GC training"


def test_tiny_model_train_generate_merge_export(data_dir: Path, tmp_path: Path) -> None:
    from ts_backend.artifacts import adapter_is_complete, merged_is_complete
    from ts_backend.datasets import import_data as imp
    from ts_backend.exports.service import MERGED_RUNNER_TEMPLATE
    from ts_backend.storage import db
    from ts_backend.system.subprocess_env import runner_env, runner_paths
    from ts_backend.training import jobs as jobs_mod
    from ts_backend.training.presets import effective_preset

    snapshot = _cached_snapshot()

    # Real import path: CSV -> cleaned splits registered in dataset_info.json.
    source = tmp_path / "tiny.csv"
    rows = "".join(f"Say hello {i},Hello number {i}\n" for i in range(8))
    source.write_text(f"question,answer\n{rows}", encoding="utf-8")
    summary = imp.import_file(str(source))
    assert summary["usable"] == 8
    stem = Path(summary["file_name"]).stem

    preset = effective_preset("unsupported")
    job_id = jobs_mod._insert_starting_run(
        repo_id=REPO_ID,
        dataset_stem=stem,
        tier="unsupported",
        quantization_label="none",
        preset=preset,
        dataset_fingerprint=json.dumps(imp.dataset_fingerprints(stem), sort_keys=True),
    )
    output_dir = jobs_mod.runs_dir() / str(job_id) / "output"
    output_dir.mkdir(parents=True, exist_ok=True)
    log_path = jobs_mod.runs_dir() / str(job_id) / "train.log"
    conn = db.connect()
    try:
        conn.execute(
            "UPDATE runs SET output_dir = ?, log_path = ? WHERE id = ?",
            (str(output_dir), str(log_path), job_id),
        )
        conn.commit()
    finally:
        conn.close()
    job = jobs_mod.get_job(job_id)
    assert job is not None
    args = jobs_mod.build_train_args(job, preset, TINY_MODEL_META, snapshot, data_dir, None)
    jobs_mod._spawn(job, args)

    deadline = time.monotonic() + 600
    final = None
    while time.monotonic() < deadline:
        current = jobs_mod.get_job(job_id)
        assert current is not None
        if current["status"] in {"completed", "failed", "paused", "stopped", "interrupted"}:
            final = current
            break
        time.sleep(2)
    assert final is not None, "training subprocess did not finish within the test deadline"
    assert final["status"] == "completed", (
        f"tiny training failed: {final.get('error_plain') or final.get('error_code')}"
    )
    assert adapter_is_complete(output_dir), "adapter files missing after training"
    progress = jobs_mod.job_progress(final)
    assert progress["losses"], "no loss entries recorded during training"
    print(f"tiny train done: losses={len(progress['losses'])} last={progress['losses'][-1]}")

    # Real generation: base model, then base+adapter (same shapes as evaluation).
    gen_script = tmp_path / "generate_check.py"
    gen_script.write_text(
        "import json,sys\n"
        "from transformers import AutoModelForCausalLM, AutoTokenizer\n"
        "model_dir, adapter_dir = sys.argv[1], sys.argv[2]\n"
        "tok = AutoTokenizer.from_pretrained(model_dir, trust_remote_code=False)\n"
        "model = AutoModelForCausalLM.from_pretrained(model_dir, trust_remote_code=False)\n"
        "def gen(m):\n"
        "    ids = tok('Say hello', return_tensors='pt')\n"
        "    out = m.generate(**ids, max_new_tokens=8, do_sample=False, pad_token_id=tok.eos_token_id)\n"
        "    return tok.decode(out[0][ids['input_ids'].shape[1]:], skip_special_tokens=True).strip()\n"
        "base = gen(model)\n"
        "from peft import PeftModel\n"
        "model = PeftModel.from_pretrained(model, adapter_dir, trust_remote_code=False)\n"
        "tuned = gen(model)\n"
        "print(json.dumps({'base': base, 'tuned': tuned}))\n",
        encoding="utf-8",
    )
    generated = subprocess.run(
        [sys.executable, "-X", "utf8", str(gen_script), str(snapshot), str(output_dir)],
        capture_output=True,
        text=True,
        timeout=600,
        env=runner_env(runner_paths()),
        check=False,
    )
    assert generated.returncode == 0, generated.stderr[-2000:]
    answers = json.loads(generated.stdout.strip().splitlines()[-1])
    assert "base" in answers and "tuned" in answers
    print(
        "tiny generate:"
        f" base={answers['base'].encode('unicode_escape')!r}"
        f" tuned={answers['tuned'].encode('unicode_escape')!r}"
    )

    # Real merged export through the exports runner template.
    merged_dir = tmp_path / "merged"
    runner = tmp_path / "export_runner.py"
    runner.write_text(MERGED_RUNNER_TEMPLATE, encoding="utf-8")
    payload = tmp_path / "export_payload.json"
    payload.write_text(
        json.dumps(
            {
                "args": {
                    "model_name_or_path": str(snapshot),
                    "adapter_name_or_path": str(output_dir),
                    "template": "llama3",
                    "finetuning_type": "lora",
                    "stage": "sft",
                    "trust_remote_code": False,
                    "export_dir": str(merged_dir),
                    "export_size": 5,
                    "export_device": "cpu",
                    "export_legacy_format": False,
                }
            }
        ),
        encoding="utf-8",
    )
    exported = subprocess.run(
        [sys.executable, "-X", "utf8", str(runner), str(payload)],
        capture_output=True,
        text=True,
        timeout=600,
        env=runner_env(runner_paths()),
        check=False,
    )
    assert exported.returncode == 0, (exported.stdout or "")[-1000:] + (exported.stderr or "")[-2000:]
    assert merged_is_complete(merged_dir), "merged export incomplete"
    print(f"tiny merge-export complete: {sorted(p.name for p in merged_dir.iterdir())}")
