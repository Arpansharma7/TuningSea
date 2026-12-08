"""Compare the starting model with a trained adapter (DESIGN slice 5).

Inference always runs in a separate subprocess (like training jobs) so the
backend stays responsive and GPU memory is freed between calls. The runner
loads the base model once (4-bit when the run used quantization and CUDA is
available), generates the base answer, then applies the LoRA adapter and
generates the tuned answer. `trust_remote_code` is explicitly False.

Scoring: validation rows may be scored repeatedly; the held-out split is
scored exactly ONCE per run (its result is persisted and returned from the
database afterwards) so it stays a held-out test.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..models.catalog import get_model
from ..observability.logging import get_logger
from ..storage.db import connect, resolve_data_dir
from ..system.settings import get_settings
from ..training.jobs import get_job

logger = get_logger("evaluation")

MAX_SCORE_ROWS = 50
SPLITS = ("validation", "held_out")


class EvaluationError(ValueError):
    """A plain-language evaluation failure with a stable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------- scoring --

_TOKEN_RE = re.compile(r"\w+", re.UNICODE)


def _tokens(text: str) -> list[str]:
    return _TOKEN_RE.findall(text.lower())


def normalize_answer(text: str) -> str:
    return " ".join(_tokens(text))


def token_f1(expected: str, got: str) -> float:
    expected_tokens = _tokens(expected)
    got_tokens = _tokens(got)
    if not expected_tokens and not got_tokens:
        return 1.0
    if not expected_tokens or not got_tokens:
        return 0.0
    overlap = sum((Counter(expected_tokens) & Counter(got_tokens)).values())
    if overlap == 0:
        return 0.0
    precision = overlap / len(got_tokens)
    recall = overlap / len(expected_tokens)
    return 2 * precision * recall / (precision + recall)


def score_answers(pairs: list[dict[str, str]]) -> dict[str, Any]:
    """Pure scoring over {instruction, expected, got} rows."""
    scored: list[dict[str, Any]] = []
    f1_total = 0.0
    passes = 0
    exacts = 0
    for row in pairs:
        expected = row.get("expected", "")
        got = row.get("got", "")
        f1 = token_f1(expected, got)
        exact = normalize_answer(expected) == normalize_answer(got) and bool(normalize_answer(expected))
        passed = exact or f1 >= 0.5
        f1_total += f1
        passes += 1 if passed else 0
        exacts += 1 if exact else 0
        scored.append(
            {
                "instruction": row.get("instruction", ""),
                "expected": expected,
                "got": got,
                "f1": round(f1, 4),
                "exact": exact,
                "pass": passed,
            }
        )
    n = len(scored)
    return {
        "n": n,
        "pass_rate": round(passes / n, 4) if n else 0.0,
        "avg_f1": round(f1_total / n, 4) if n else 0.0,
        "exact_rate": round(exacts / n, 4) if n else 0.0,
        "rows": scored,
    }


# ------------------------------------------------------------------ runner --

RUNNER_TEMPLATE = '''import json
import sys
from pathlib import Path

for p in json.loads(__import__("os").environ.get("TS_RUNNER_PATHS", "[]")):
    if p not in sys.path:
        sys.path.insert(0, p)

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
result_path = Path(sys.argv[2])

quant = payload.get("quantization_bit")
use_cuda = torch.cuda.is_available()
quant_config = None
if use_cuda and quant == 4:
    quant_config = BitsAndBytesConfig(
        load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.float16
    )
elif use_cuda and quant == 8:
    quant_config = BitsAndBytesConfig(load_in_8bit=True)

tokenizer = AutoTokenizer.from_pretrained(payload["model_dir"], trust_remote_code=False)
model = AutoModelForCausalLM.from_pretrained(
    payload["model_dir"],
    quantization_config=quant_config,
    trust_remote_code=False,
    device_map={"": 0} if use_cuda else None,
)
model.eval()


def generate(prompt_text):
    if getattr(tokenizer, "chat_template", None):
        messages = [{"role": "user", "content": prompt_text}]
        try:
            text = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        except Exception:
            text = prompt_text
    else:
        text = prompt_text
    inputs = tokenizer(text, return_tensors="pt")
    if use_cuda:
        inputs = {k: v.to("cuda") for k, v in inputs.items()}
    with torch.no_grad():
        out = model.generate(**inputs, max_new_tokens=128, do_sample=False, pad_token_id=tokenizer.eos_token_id)
    generated = out[0][inputs["input_ids"].shape[1] :]
    return tokenizer.decode(generated, skip_special_tokens=True).strip()


result = {}
if payload["mode"] == "ask":
    result["base_answer"] = generate(payload["prompt"])
    from peft import PeftModel

    tuned = PeftModel.from_pretrained(model, payload["adapter_dir"])
    tuned.eval()
    result["tuned_answer"] = generate(payload["prompt"])
else:  # score
    from peft import PeftModel

    tuned = PeftModel.from_pretrained(model, payload["adapter_dir"])
    tuned.eval()
    scored = []
    for row in payload["rows"]:
        got = generate(row["instruction"])
        scored.append({"instruction": row["instruction"], "expected": row["expected"], "got": got})
    result["answers"] = scored

result_path.write_text(json.dumps(result), encoding="utf-8")
'''


def _run_runner(payload: dict[str, Any]) -> dict[str, Any]:
    """Run inference in a subprocess; returns the runner's result dict."""
    stage = resolve_data_dir() / "evaluation" / f"run-{int(time.time())}"
    stage.mkdir(parents=True, exist_ok=True)
    (stage / "runner.py").write_text(RUNNER_TEMPLATE, encoding="utf-8")
    payload_path = stage / "payload.json"
    result_path = stage / "result.json"
    payload_path.write_text(json.dumps(payload), encoding="utf-8")

    paths = [str(resolve_data_dir() / "runtime" / "site-packages")]
    bundle_runtime = Path(__file__).resolve().parents[2] / "runtime"
    if (bundle_runtime / "llamafactory").is_dir():
        paths.append(str(bundle_runtime))
    paths.append(str(Path(__file__).resolve().parents[2]))
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PYTHON")}
    env["PYTHONUTF8"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(paths)
    env["TS_RUNNER_PATHS"] = json.dumps(paths)

    completed = subprocess.run(
        [sys.executable, "-X", "utf8", str(stage / "runner.py"), str(payload_path), str(result_path)],
        capture_output=True,
        text=True,
        timeout=1800,
        cwd=str(stage),
        env=env,
    )
    if completed.returncode != 0 or not result_path.exists():
        tail = (completed.stderr or "")[-1500:]
        logger.error("evaluation runner failed", extra={"extra": {"tail": tail}})
        raise EvaluationError(
            "inference_failed",
            "We couldn't run the comparison. The model may need more free memory — close other apps and try again.",
        )
    return json.loads(result_path.read_text(encoding="utf-8"))


def _completed_run_or_raise(run_id: int) -> dict[str, Any]:
    job = get_job(run_id)
    if job is None:
        raise EvaluationError("job_not_found", "We couldn't find that training run.")
    if job["status"] != "completed":
        raise EvaluationError(
            "not_completed",
            "This training run hasn't finished yet. Compare models after training completes.",
        )
    model = get_model(job["repo_id"])
    if model is None:
        raise EvaluationError("unknown_model", "That model is not in the approved list.")
    return job


def _model_dir(repo_id: str) -> Path:
    from ..models.download import models_dir

    return models_dir() / repo_id


def _quantization_bit(run: dict[str, Any]) -> int | None:
    label = str(run.get("quantization") or "4bit")
    return {"4bit": 4, "8bit": 8, "none": None}.get(label, 4)


def ask_question(run_id: int, prompt: str) -> dict[str, Any]:
    """Base-vs-tuned answers for one prompt from a completed run."""
    if not prompt or not prompt.strip():
        raise EvaluationError("invalid_prompt", "Type a question first, then ask.")
    run = _completed_run_or_raise(run_id)
    result = _run_runner(
        {
            "mode": "ask",
            "model_dir": str(_model_dir(run["repo_id"])),
            "adapter_dir": run["output_dir"],
            "quantization_bit": _quantization_bit(run),
            "prompt": prompt.strip(),
        }
    )
    return {
        "run_id": run_id,
        "repo_id": run["repo_id"],
        "prompt": prompt.strip(),
        "base_answer": result.get("base_answer", ""),
        "tuned_answer": result.get("tuned_answer", ""),
    }


def _split_path(stem: str, split: str) -> Path:
    name = f"{stem}-validation.jsonl" if split == "validation" else f"{stem}-held-out.jsonl"
    return Path(get_settings()["data_directory"]) / "datasets" / name


def _load_split_rows(stem: str, split: str) -> list[dict[str, str]]:
    path = _split_path(stem, split)
    if not path.exists():
        raise EvaluationError(
            "dataset_invalid",
            "This run's checking examples are missing. Import your data again, then score.",
        )
    rows: list[dict[str, str]] = []
    with path.open(encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            item = json.loads(line)
            rows.append(
                {
                    "instruction": str(item.get("instruction", "")),
                    "expected": str(item.get("output", "")),
                }
            )
    return rows[:MAX_SCORE_ROWS]


def _stored_score(run_id: int, split: str) -> dict[str, Any] | None:
    conn = connect()
    try:
        row = conn.execute(
            "SELECT metrics_json, created_at FROM evaluation_scores WHERE run_id = ? AND split = ?",
            (run_id, split),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    metrics = json.loads(row[0])
    metrics["already_scored"] = True
    metrics["scored_at"] = row[1]
    return metrics


def score_split(run_id: int, split: str) -> dict[str, Any]:
    """Score validation (repeatable) or held-out (exactly once per run)."""
    if split not in SPLITS:
        raise EvaluationError("invalid_split", "Choose validation or held-out examples to check.")
    run = _completed_run_or_raise(run_id)
    if split == "held_out":
        existing = _stored_score(run_id, split)
        if existing is not None:
            return {"run_id": run_id, "split": split, **existing}
    rows = _load_split_rows(run["dataset_stem"], split)
    if not rows:
        raise EvaluationError("dataset_invalid", "There are no examples to check in this set.")
    result = _run_runner(
        {
            "mode": "score",
            "model_dir": str(_model_dir(run["repo_id"])),
            "adapter_dir": run["output_dir"],
            "quantization_bit": _quantization_bit(run),
            "rows": rows,
        }
    )
    metrics = score_answers(result.get("answers") or [])
    created_at = datetime.now(UTC).isoformat()
    conn = connect()
    try:
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(run_id, split) DO UPDATE SET metrics_json = excluded.metrics_json, "
            "created_at = excluded.created_at",
            (run_id, split, json.dumps(metrics), created_at),
        )
        conn.commit()
    finally:
        conn.close()
    return {"run_id": run_id, "split": split, "already_scored": False, "scored_at": created_at, **metrics}


def list_scores(run_id: int) -> dict[str, Any]:
    job = get_job(run_id)
    if job is None:
        raise EvaluationError("job_not_found", "We couldn't find that training run.")
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT split, metrics_json, created_at FROM evaluation_scores WHERE run_id = ? ORDER BY split",
            (run_id,),
        ).fetchall()
    finally:
        conn.close()
    scores = {}
    for split, metrics_json, created_at in rows:
        entry = json.loads(metrics_json)
        entry["scored_at"] = created_at
        scores[split] = entry
    return {"run_id": run_id, "scores": scores}
