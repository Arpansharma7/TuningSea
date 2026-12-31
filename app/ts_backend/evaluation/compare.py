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
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..artifacts import adapter_is_complete, directory_digest, file_sha256
from ..datasets.import_data import dataset_fingerprints, split_path, validate_dataset_stem
from ..models.catalog import get_model
from ..models.download import models_dir
from ..observability.logging import get_logger
from ..storage.db import connect, resolve_data_dir
from ..system.settings import get_settings
from ..system.subprocess_env import RUNNER_BOOTSTRAP, runner_env, runner_paths
from ..training.jobs import RUN_ACTIVE, get_job

logger = get_logger("evaluation")

MAX_SCORE_ROWS = 50
MAX_PROMPT_CHARS = 4000
MAX_ROW_CHARS = 10000
RUNNER_TIMEOUT_SECONDS = 1700
SPLITS = ("validation", "held_out")
_inference_lock = threading.Lock()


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


METRICS = ("similarity", "structure")


def _parse_json_object(text: str) -> dict[str, Any] | None:
    try:
        value = json.loads(text)
    except (TypeError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _values_match(expected: Any, got: Any) -> bool:
    if isinstance(expected, bool) or isinstance(got, bool):
        return type(expected) is type(got) and expected == got
    return bool(expected == got)


def structure_check(expected: str, got: str) -> dict[str, Any]:
    """JSON-validity + required-field correctness for one answer.

    Required fields and their correct values come from the expected answer
    when it is a JSON object; otherwise any valid JSON object passes the
    shape check. Extra fields are reported but do not fail the row.
    """
    required = _parse_json_object(expected) or {}
    parsed = _parse_json_object(got)
    if parsed is None:
        return {
            "valid_json": False,
            "missing_fields": sorted(required),
            "wrong_fields": [],
            "extra_fields": [],
            "pass": False,
        }
    missing = sorted(key for key in required if key not in parsed)
    wrong = sorted(key for key in required if key in parsed and not _values_match(required[key], parsed[key]))
    extra = sorted(key for key in parsed if key not in required)
    return {
        "valid_json": True,
        "missing_fields": missing,
        "wrong_fields": wrong,
        "extra_fields": extra,
        "pass": not missing and not wrong,
    }


def score_answers(pairs: list[dict[str, str]], metric: str = "similarity") -> dict[str, Any]:
    """Pure scoring over {instruction, expected, got} rows.

    metric="similarity" (default, unchanged): pass = exact or token-F1 >= 0.5.
    metric="structure": pass = valid JSON object with every required field
    present and correct (extra fields tolerated and reported).
    """
    if metric not in METRICS:
        raise ValueError(f"unknown metric: {metric}")
    scored: list[dict[str, Any]] = []
    f1_total = 0.0
    passes = 0
    exacts = 0
    for row in pairs:
        expected = row.get("expected", "")
        got = row.get("got", "")
        f1 = token_f1(expected, got)
        exact = normalize_answer(expected) == normalize_answer(got) and bool(normalize_answer(expected))
        entry: dict[str, Any] = {
            "instruction": row.get("instruction", ""),
            "expected": expected,
            "got": got,
            "f1": round(f1, 4),
            "exact": exact,
        }
        if metric == "structure":
            check = structure_check(expected, got)
            entry.update(check)
            passed = bool(check["pass"])
        else:
            passed = exact or f1 >= 0.5
        entry["pass"] = passed
        f1_total += f1
        passes += 1 if passed else 0
        exacts += 1 if exact else 0
        scored.append(entry)
    n = len(scored)
    return {
        "metric": metric,
        "n": n,
        "pass_rate": round(passes / n, 4) if n else 0.0,
        "avg_f1": round(f1_total / n, 4) if n else 0.0,
        "exact_rate": round(exacts / n, 4) if n else 0.0,
        "rows": scored,
    }


# ------------------------------------------------------------------ runner --

RUNNER_TEMPLATE = (
    """import json
import os
import sys
from pathlib import Path

"""
    + RUNNER_BOOTSTRAP
    + '''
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

    model = PeftModel.from_pretrained(model, payload["adapter_dir"], trust_remote_code=False)
    model.eval()
    result["tuned_answer"] = generate(payload["prompt"])
elif payload["mode"] == "chat":
    from peft import PeftModel

    model = PeftModel.from_pretrained(model, payload["adapter_dir"], trust_remote_code=False)
    model.eval()
    result["answer"] = generate(payload["prompt"])
else:  # score
    from peft import PeftModel

    model = PeftModel.from_pretrained(model, payload["adapter_dir"], trust_remote_code=False)
    model.eval()
    scored = []
    for row in payload["rows"]:
        got = generate(row["instruction"])
        scored.append({"instruction": row["instruction"], "expected": row["expected"], "got": got})
    result["answers"] = scored

result_path.write_text(json.dumps(result), encoding="utf-8")
'''
)


def _run_runner_oneshot(payload: dict[str, Any]) -> dict[str, Any]:
    """One-shot inference subprocess (cold start; the worker fallback).

    Each call gets a unique temporary stage directory (cleaned up after),
    so concurrent calls can never share payload/result files or read a
    stale result from a previous call.
    """
    base = resolve_data_dir() / "evaluation"
    base.mkdir(parents=True, exist_ok=True)
    try:
        with tempfile.TemporaryDirectory(prefix="run-", dir=base) as stage_name:
            stage = Path(stage_name)
            (stage / "runner.py").write_text(RUNNER_TEMPLATE, encoding="utf-8")
            payload_path = stage / "payload.json"
            result_path = stage / "result.json"
            payload_path.write_text(json.dumps(payload), encoding="utf-8")
            try:
                completed = subprocess.run(
                    [sys.executable, "-X", "utf8", str(stage / "runner.py"), str(payload_path), str(result_path)],
                    capture_output=True,
                    text=True,
                    timeout=RUNNER_TIMEOUT_SECONDS,
                    cwd=str(stage),
                    env=runner_env(runner_paths()),
                )
            except (subprocess.TimeoutExpired, OSError) as exc:
                logger.error("evaluation runner timed out or failed to start", extra={"extra": {"error": str(exc)}})
                raise EvaluationError(
                    "inference_failed",
                    "Running the model took too long or failed to start. Close other apps and try again.",
                ) from exc
            if completed.returncode != 0 or not result_path.exists():
                tail = (completed.stderr or "")[-1500:]
                logger.error("evaluation runner failed", extra={"extra": {"tail": tail}})
                raise EvaluationError(
                    "inference_failed",
                    "We couldn't run the comparison. The model may need more free memory — "
                    "close other apps and try again.",
                )
            try:
                result = json.loads(result_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise EvaluationError(
                    "inference_failed",
                    "The model returned an unreadable result. Try again.",
                ) from exc
            if not isinstance(result, dict):
                raise EvaluationError("inference_failed", "The model returned an unreadable result. Try again.")
            return result
    except EvaluationError:
        raise
    except OSError as exc:
        raise EvaluationError(
            "inference_failed",
            "We couldn't prepare the comparison. Check free disk space and try again.",
        ) from exc


# ---------------------------------------------------------- warm worker ----
# 2026-12-30: a question used to pay a cold start every time (torch +
# transformers import, 4-bit model load, adapter wrap). The worker process
# keeps the model (and the merged adapter) resident between questions and
# exits on an idle timer so the GPU is free for training.

_WORKER_IDLE_SECONDS = 180.0


class _WorkerUnavailable(RuntimeError):
    """The warm worker could not be started; callers use the one-shot runner."""


class _InferenceWorker:
    """One inference_worker.py subprocess, reused across requests."""

    def __init__(self) -> None:
        self._proc: subprocess.Popen[str] | None = None
        self._lines: queue.Queue[str] = queue.Queue()
        self._lock = threading.Lock()
        self._req = 0
        self._idle: threading.Timer | None = None
        self._log_path: Path | None = None
        self._release_pending = False

    def _alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def _spawn(self) -> None:
        script = Path(__file__).with_name("inference_worker.py")
        if not script.is_file():
            raise _WorkerUnavailable("inference_worker.py is missing")
        base = resolve_data_dir() / "evaluation"
        base.mkdir(parents=True, exist_ok=True)
        self._log_path = base / "worker.log"
        try:
            log = self._log_path.open("ab")
        except OSError as exc:
            raise _WorkerUnavailable(f"worker log is not writable: {exc}") from exc
        try:
            proc = subprocess.Popen(
                [sys.executable, "-X", "utf8", "-u", str(script)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=log,
                text=True,
                encoding="utf-8",
                bufsize=1,
                cwd=str(base),
                env=runner_env(runner_paths()),
            )
        except OSError as exc:
            log.close()
            raise _WorkerUnavailable(str(exc)) from exc
        try:
            log.close()
        except OSError:
            pass
        self._proc = proc
        self._lines = queue.Queue()
        lines = self._lines

        def _pump() -> None:
            try:
                if proc.stdout is not None:
                    for line in proc.stdout:
                        lines.put(line)
            except (OSError, ValueError):
                pass
            finally:
                lines.put("")  # EOF sentinel: the worker is gone

        threading.Thread(target=_pump, name="ts-inference-reader", daemon=True).start()

    def _kill(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if proc.poll() is None and proc.stdin is not None:
                proc.stdin.write('{"cmd": "shutdown"}\n')
                proc.stdin.flush()
        except (OSError, ValueError):
            pass
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            if proc.stdin is not None:
                proc.stdin.close()
        except (OSError, ValueError):
            pass

    def _cancel_idle(self) -> None:
        if self._idle is not None:
            self._idle.cancel()
            self._idle = None

    def _schedule_idle(self) -> None:
        self._cancel_idle()
        if self._release_pending:
            self._kill()
            self._release_pending = False
            return
        timer = threading.Timer(_WORKER_IDLE_SECONDS, self._idle_release)
        timer.daemon = True
        self._idle = timer
        timer.start()

    def _idle_release(self) -> None:
        if self._lock.acquire(blocking=False):
            try:
                self._cancel_idle()
                self._kill()
            finally:
                self._lock.release()

    def release(self) -> None:
        """Free the GPU (training/export about to start, or app shutdown)."""
        self._cancel_idle()
        if self._lock.acquire(blocking=False):
            try:
                self._kill()
            finally:
                self._lock.release()
        else:
            self._release_pending = True

    def request(self, payload: dict[str, Any], timeout: float) -> dict[str, Any]:
        with self._lock:
            self._cancel_idle()
            if not self._alive():
                self._spawn()
            proc = self._proc
            if proc is None or proc.stdin is None:
                raise _WorkerUnavailable("worker stdin unavailable")
            self._req += 1
            rid = self._req
            try:
                proc.stdin.write(json.dumps({"id": rid, "payload": payload}) + "\n")
                proc.stdin.flush()
            except (OSError, ValueError) as exc:
                self._kill()
                raise _WorkerUnavailable(f"worker write failed: {exc}") from exc
            deadline = time.monotonic() + timeout
            try:
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        self._kill()
                        raise TimeoutError("inference worker timed out")
                    try:
                        line = self._lines.get(timeout=min(remaining, 1.0))
                    except queue.Empty:
                        if not self._alive():
                            self._kill()
                            raise _WorkerUnavailable("worker exited during the request") from None
                        continue
                    if not line:
                        self._kill()
                        raise _WorkerUnavailable("worker exited during the request")
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if msg.get("id") != rid or "progress" in msg:
                        continue
                    if msg.get("ok"):
                        return msg.get("result") or {}
                    detail = str(msg.get("error") or "inference failed")
                    logger.error("inference worker request failed", extra={"extra": {"error": detail}})
                    raise EvaluationError(
                        "inference_failed",
                        "We couldn't run the comparison. The model may need more free memory — "
                        "close other apps and try again.",
                    )
            finally:
                self._schedule_idle()


_worker: _InferenceWorker | None = None
_worker_guard = threading.Lock()


def _get_worker() -> _InferenceWorker:
    global _worker
    with _worker_guard:
        if _worker is None:
            _worker = _InferenceWorker()
        return _worker


def release_inference_worker() -> None:
    """Close the warm model process so training/export can use the GPU."""
    with _worker_guard:
        worker = _worker
    if worker is not None:
        worker.release()


def _run_runner(payload: dict[str, Any]) -> dict[str, Any]:
    """Run one inference request, preferring the warm worker process.

    Falls back to the original one-shot runner when the worker cannot start,
    so a broken worker degrades to the old behaviour instead of failing.
    TS_DISABLE_INFERENCE_WORKER=1 forces the one-shot path.
    """
    if os.environ.get("TS_DISABLE_INFERENCE_WORKER") == "1":
        return _run_runner_oneshot(payload)
    try:
        return _get_worker().request(payload, timeout=RUNNER_TIMEOUT_SECONDS)
    except _WorkerUnavailable as exc:
        logger.info("inference worker unavailable; using the one-shot runner", extra={"extra": {"error": str(exc)}})
        return _run_runner_oneshot(payload)
    except TimeoutError as exc:
        logger.error("inference worker timed out", extra={"extra": {"error": str(exc)}})
        raise EvaluationError(
            "inference_failed",
            "Running the model took too long or failed to start. Close other apps and try again.",
        ) from exc


def _require_run(run_id: Any) -> dict[str, Any]:
    if isinstance(run_id, bool) or not isinstance(run_id, int):
        raise EvaluationError("job_not_found", "We couldn't find that training run.")
    job = get_job(run_id)
    if job is None:
        raise EvaluationError("job_not_found", "We couldn't find that training run.")
    return job


def _adapter_dir(run: dict[str, Any]) -> Path:
    raw = run.get("output_dir")
    if not raw or not isinstance(raw, str):
        raise EvaluationError("corrupt_run", "That training run is incomplete. Start a new run and try again.")
    # Runs may live under either storage root (legacy managed app-data runs/,
    # or user-artifact data_directory/runs/ for new runs) — accept both,
    # reject anything outside them.
    roots = [
        (resolve_data_dir() / "runs").resolve(),
        (Path(get_settings()["data_directory"]) / "runs").resolve(),
    ]
    adapter_dir = Path(raw).resolve()
    if not any(adapter_dir.is_relative_to(root) for root in roots):
        raise EvaluationError("corrupt_run", "That training run is incomplete. Start a new run and try again.")
    return adapter_dir


def _model_dir(repo_id: str) -> Path:
    return models_dir() / repo_id


def _quantization_bit(run: dict[str, Any]) -> int | None:
    label = str(run.get("quantization") or "")
    mapping = {"4bit": 4, "8bit": 8, "none": None}
    if label not in mapping:
        raise EvaluationError("corrupt_run", "That training run has invalid settings. Start a new run instead.")
    return mapping[label]


def _validate_stem(stem: Any) -> str:
    validated = validate_dataset_stem(stem)
    if validated is None:
        raise EvaluationError("dataset_invalid", "That training run refers to examples we cannot find safely.")
    return validated


def _adapter_fingerprint(run: dict[str, Any], adapter_dir: Path) -> str:
    """Current adapter digest, pinned against the run row on first use."""
    from ..artifacts import adapter_files

    files = adapter_files(adapter_dir)
    _, digest = directory_digest(adapter_dir, files)
    stored = run.get("adapter_fingerprint")
    if stored:
        if stored != digest:
            raise EvaluationError(
                "adapter_changed",
                "This trained model changed since training finished. "
                "Scores from the earlier version are kept separate — start a new run to compare this version.",
            )
        return digest
    conn = connect()
    try:
        conn.execute(
            "UPDATE runs SET adapter_fingerprint = ? WHERE id = ? AND adapter_fingerprint IS NULL",
            (digest, run["id"]),
        )
        conn.commit()
    finally:
        conn.close()
    return digest


def _check_dataset_fingerprints(run: dict[str, Any]) -> dict[str, str]:
    stem = _validate_stem(run.get("dataset_stem"))
    current = dataset_fingerprints(stem)
    raw = run.get("dataset_fingerprint")
    if raw:
        try:
            stored = json.loads(str(raw))
        except (TypeError, ValueError) as exc:
            raise EvaluationError("corrupt_run", "That training run has invalid saved settings.") from exc
        if isinstance(stored, dict):
            for split in SPLITS + ("train",):
                expected = stored.get(split)
                if expected and expected != current.get(split, ""):
                    raise EvaluationError(
                        "dataset_changed",
                        "Your examples changed since this run was trained. "
                        "Scores would describe different examples, so start a new run first.",
                    )
    return current


def _completed_run_or_raise(run_id: Any) -> dict[str, Any]:
    job = _require_run(run_id)
    if job["status"] != "completed":
        raise EvaluationError(
            "not_completed",
            "This training run hasn't finished yet. Compare models after training completes.",
        )
    model = get_model(job["repo_id"])
    if model is None:
        raise EvaluationError("unknown_model", "That model is not in the approved list.")
    return job


def _inference_context(
    run_id: Any,
) -> tuple[dict[str, Any], dict[str, Any], Path, Path, int | None, str, dict[str, str]]:
    """Validate everything inference needs before spending GPU time."""
    run = _completed_run_or_raise(run_id)
    model = get_model(run["repo_id"])
    assert model is not None
    quant = _quantization_bit(run)
    model_dir = _model_dir(run["repo_id"])
    if not (model_dir / "config.json").is_file():
        raise EvaluationError(
            "model_not_installed",
            f"The model ({model['display_name']}) is not downloaded yet. Download it first, then compare.",
        )
    adapter_dir = _adapter_dir(run)
    if not adapter_is_complete(adapter_dir):
        raise EvaluationError(
            "missing_adapter",
            "The trained model files for this run are missing. Check Runs, or train again.",
        )
    adapter_fp = _adapter_fingerprint(run, adapter_dir)
    fingerprints = _check_dataset_fingerprints(run)
    return run, model, model_dir, adapter_dir, quant, adapter_fp, fingerprints


def _active_compute_blocker() -> str | None:
    """Plain blocker when training/export/scoring already owns the device."""
    conn = connect()
    try:
        run_placeholders = ", ".join("?" for _ in RUN_ACTIVE)
        active_runs = conn.execute(
            f"SELECT COUNT(*) FROM runs WHERE status IN ({run_placeholders})",
            [s.value for s in RUN_ACTIVE],
        ).fetchone()[0]
        active_exports = conn.execute(
            "SELECT COUNT(*) FROM exports WHERE status IN ('validating', 'running', 'verifying')"
        ).fetchone()[0]
        active_scores = conn.execute(
            "SELECT COUNT(*) FROM evaluation_scores WHERE status = 'running'"
        ).fetchone()[0]
    finally:
        conn.close()
    if active_runs or active_exports or active_scores:
        return "busy"
    return None


def _acquire_inference() -> None:
    if not _inference_lock.acquire(blocking=False):
        raise EvaluationError(
            "job_running",
            "The model is busy answering or checking something else. Wait a moment and try again.",
        )
    if _active_compute_blocker() is not None:
        _inference_lock.release()
        raise EvaluationError(
            "job_running",
            "Training or exporting is using this computer right now. Wait for it to finish, then compare.",
        )


def inference_busy() -> bool:
    return _inference_lock.locked()


def _validated_prompt(prompt: Any) -> str:
    if not isinstance(prompt, str) or not prompt.strip():
        raise EvaluationError("invalid_prompt", "Type a question first, then ask.")
    cleaned = prompt.strip()
    if len(cleaned) > MAX_PROMPT_CHARS:
        raise EvaluationError("invalid_prompt", "That question is too long. Shorten it and try again.")
    return cleaned


def _require_string(result: dict[str, Any], key: str) -> str:
    value = result.get(key)
    if not isinstance(value, str):
        raise EvaluationError("inference_failed", "The model returned an unreadable result. Try again.")
    return value


def ask_question(run_id: int, prompt: str) -> dict[str, Any]:
    """Base-vs-tuned answers for one prompt from a completed run."""
    cleaned = _validated_prompt(prompt)
    run, _model, model_dir, adapter_dir, quant, _adapter_fp, _fps = _inference_context(run_id)
    _acquire_inference()
    try:
        result = _run_runner(
            {
                "mode": "ask",
                "model_dir": str(model_dir),
                "adapter_dir": str(adapter_dir),
                "quantization_bit": quant,
                "prompt": cleaned,
            }
        )
    finally:
        _inference_lock.release()
    return {
        "run_id": run["id"],
        "repo_id": run["repo_id"],
        "prompt": cleaned,
        "base_answer": _require_string(result, "base_answer"),
        "tuned_answer": _require_string(result, "tuned_answer"),
    }


def chat_with_run(run_id: int, prompt: str) -> dict[str, Any]:
    """Tuned-only local chat answer for a completed run."""
    cleaned = _validated_prompt(prompt)
    run, _model, model_dir, adapter_dir, quant, _adapter_fp, _fps = _inference_context(run_id)
    _acquire_inference()
    try:
        result = _run_runner(
            {
                "mode": "chat",
                "model_dir": str(model_dir),
                "adapter_dir": str(adapter_dir),
                "quantization_bit": quant,
                "prompt": cleaned,
            }
        )
    finally:
        _inference_lock.release()
    return {
        "run_id": run["id"],
        "repo_id": run["repo_id"],
        "prompt": cleaned,
        "answer": _require_string(result, "answer"),
    }


def _split_path(stem: str, split: str) -> Path:
    stem = _validate_stem(stem)
    data_dir = Path(get_settings()["data_directory"])
    path = split_path(stem, split, data_dir).resolve()
    datasets_dir = (data_dir / "datasets").resolve()
    if not path.is_relative_to(datasets_dir):
        raise EvaluationError("dataset_invalid", "That training run refers to examples we cannot find safely.")
    return path


def _load_split_rows(stem: str, split: str) -> tuple[list[dict[str, str]], int, bool, str]:
    """Load and validate split rows. Returns (rows, total, truncated, fingerprint)."""
    path = _split_path(stem, split)
    if not path.exists():
        raise EvaluationError(
            "dataset_invalid",
            "This run's checking examples are missing. Import your data again, then score.",
        )
    fingerprint_before = file_sha256(path)
    rows: list[dict[str, str]] = []
    total = 0
    try:
        with path.open(encoding="utf-8") as handle:
            for line in handle:
                if not line.strip():
                    continue
                total += 1
                try:
                    item = json.loads(line)
                except ValueError as exc:
                    raise EvaluationError(
                        "dataset_invalid",
                        "Some checking examples are damaged. Import your data again, then score.",
                    ) from exc
                if not isinstance(item, dict):
                    raise EvaluationError(
                        "dataset_invalid",
                        "Some checking examples are damaged. Import your data again, then score.",
                    )
                instruction = item.get("instruction")
                expected = item.get("output")
                if not isinstance(instruction, str) or not isinstance(expected, str):
                    raise EvaluationError(
                        "dataset_invalid",
                        "Some checking examples are missing a question or answer. Import your data again, then score.",
                    )
                if len(instruction) > MAX_ROW_CHARS or len(expected) > MAX_ROW_CHARS:
                    raise EvaluationError(
                        "dataset_invalid",
                        "Some checking examples are too long. Import shorter examples, then score.",
                    )
                rows.append({"instruction": instruction, "expected": expected})
    except OSError as exc:
        raise EvaluationError(
            "dataset_invalid",
            "Checking examples could not be read. Import your data again, then score.",
        ) from exc
    fingerprint_after = file_sha256(path)
    if fingerprint_before != fingerprint_after:
        raise EvaluationError(
            "dataset_changed",
            "Your examples changed while checking. Try again so the check uses one consistent set.",
        )
    return rows[:MAX_SCORE_ROWS], total, total > MAX_SCORE_ROWS, fingerprint_after


def _parse_metrics(raw: Any) -> dict[str, Any]:
    try:
        metrics = json.loads(str(raw))
    except (TypeError, ValueError) as exc:
        raise EvaluationError(
            "corrupt_score",
            "A saved check result is damaged. The run can be scored again on the checking examples.",
        ) from exc
    if not isinstance(metrics, dict) or not isinstance(metrics.get("rows"), list):
        raise EvaluationError(
            "corrupt_score",
            "A saved check result is damaged. The run can be scored again on the checking examples.",
        )
    return metrics


def _stored_score(
    run_id: int,
    split: str,
    split_fingerprint: str | None = None,
    adapter_fingerprint: str | None = None,
) -> dict[str, Any] | None:
    """Succeeded held-out score only, fingerprint-checked when provided."""
    conn = connect()
    try:
        row = conn.execute(
            "SELECT metrics_json, created_at, split_fingerprint, adapter_fingerprint "
            "FROM evaluation_scores WHERE run_id = ? AND split = ? AND status = 'succeeded'",
            (run_id, split),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    if split_fingerprint and row[2] and row[2] != split_fingerprint:
        raise EvaluationError(
            "dataset_changed",
            "Your checking examples changed since this run was checked. "
            "Start a new run so the held-out result describes the right examples.",
        )
    if adapter_fingerprint and row[3] and row[3] != adapter_fingerprint:
        raise EvaluationError(
            "adapter_changed",
            "This trained model changed since it was checked. Start a new run to check this version.",
        )
    metrics = _parse_metrics(row[0])
    metrics["already_scored"] = True
    metrics["scored_at"] = row[1]
    return metrics


def _claim_score(
    run_id: int,
    split: str,
    split_fingerprint: str,
    adapter_fingerprint: str,
) -> tuple[str, dict[str, Any] | None]:
    """Atomically claim a scoring attempt. Returns ("claimed"|"stored", metrics?)."""
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT status, metrics_json, created_at, split_fingerprint, adapter_fingerprint "
            "FROM evaluation_scores WHERE run_id = ? AND split = ?",
            (run_id, split),
        ).fetchone()
        now = datetime.now(UTC).isoformat()
        if row is not None:
            status = str(row[0])
            if status == "running":
                raise EvaluationError(
                    "scoring_in_progress",
                    "These examples are already being checked. Wait for that check to finish.",
                )
            if split == "held_out" and status == "succeeded":
                if row[3] and row[3] != split_fingerprint:
                    raise EvaluationError(
                        "dataset_changed",
                        "Your checking examples changed since this run was checked. "
                        "Start a new run so the held-out result describes the right examples.",
                    )
                if row[4] and row[4] != adapter_fingerprint:
                    raise EvaluationError(
                        "adapter_changed",
                        "This trained model changed since it was checked. Start a new run to check this version.",
                    )
                if not row[3] or not row[4]:
                    conn.execute(
                        "UPDATE evaluation_scores SET split_fingerprint = ?, adapter_fingerprint = ? "
                        "WHERE run_id = ? AND split = ?",
                        (split_fingerprint, adapter_fingerprint, run_id, split),
                    )
                metrics = _parse_metrics(row[1])
                metrics["already_scored"] = True
                metrics["scored_at"] = row[2]
                conn.commit()
                return "stored", metrics
            conn.execute(
                "UPDATE evaluation_scores SET status = 'running', metrics_json = '{}', created_at = ?, "
                "split_fingerprint = ?, adapter_fingerprint = ? WHERE run_id = ? AND split = ?",
                (now, split_fingerprint, adapter_fingerprint, run_id, split),
            )
            conn.commit()
            return "claimed", None
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at, status, "
            "split_fingerprint, adapter_fingerprint) VALUES (?, ?, '{}', ?, 'running', ?, ?)",
            (run_id, split, now, split_fingerprint, adapter_fingerprint),
        )
        conn.commit()
        return "claimed", None
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()


def _finish_score_claim(
    run_id: int,
    split: str,
    *,
    succeeded: bool,
    metrics: dict[str, Any] | None = None,
    error_code: str | None = None,
) -> None:
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        cursor = conn.execute(
            "UPDATE evaluation_scores SET status = ?, metrics_json = ?, created_at = ? "
            "WHERE run_id = ? AND split = ? AND status = 'running'",
            (
                "succeeded" if succeeded else "failed",
                json.dumps(metrics if succeeded else {"error_code": error_code or "inference_failed"}),
                datetime.now(UTC).isoformat(),
                run_id,
                split,
            ),
        )
        conn.commit()
        if int(cursor.rowcount or 0) != 1:
            logger.warning(
                "score claim finish skipped (claim lost)",
                extra={"extra": {"run_id": run_id, "split": split}},
            )
    finally:
        conn.close()


def reconcile_scores() -> int:
    """Startup: interrupted scoring claims become failed (retryable)."""
    conn = connect()
    try:
        cursor = conn.execute(
            "UPDATE evaluation_scores SET status = 'failed', "
            "metrics_json = '{\"error_code\": \"interrupted\"}' WHERE status = 'running'"
        )
        conn.commit()
        return int(cursor.rowcount or 0)
    finally:
        conn.close()


def _validate_runner_answers(answers: Any, rows: list[dict[str, str]]) -> list[dict[str, str]]:
    if not isinstance(answers, list) or len(answers) != len(rows):
        raise EvaluationError("inference_failed", "The model returned an unreadable result. Try again.")
    validated: list[dict[str, str]] = []
    for answer, row in zip(answers, rows, strict=True):
        if not isinstance(answer, dict):
            raise EvaluationError("inference_failed", "The model returned an unreadable result. Try again.")
        if answer.get("instruction") != row["instruction"] or answer.get("expected") != row["expected"]:
            raise EvaluationError("inference_failed", "The model returned an unreadable result. Try again.")
        got = answer.get("got")
        if not isinstance(got, str):
            raise EvaluationError("inference_failed", "The model returned an unreadable result. Try again.")
        validated.append({"instruction": row["instruction"], "expected": row["expected"], "got": got})
    return validated


def score_split(run_id: int, split: str, metric: str = "similarity") -> dict[str, Any]:
    """Score validation (repeatable) or held-out (exactly once per run+artifact).

    Held-out flow: fingerprint-checked stored result short-circuit -> single
    inference lock -> atomic DB claim (status=running) -> inference ->
    output validation -> succeeded. A malformed/empty runner result fails
    the claim without burning the once-only entitlement.
    """
    if split not in SPLITS:
        raise EvaluationError("invalid_split", "Choose validation or held-out examples to check.")
    if metric not in METRICS:
        raise EvaluationError("invalid_metric", "Choose how to check answers: similar words, or structured answers.")
    run, _model, model_dir, adapter_dir, quant, adapter_fp, _fps = _inference_context(run_id)
    run_id = int(run["id"])
    rows, total, truncated, split_fp = _load_split_rows(str(run["dataset_stem"]), split)
    if not rows:
        raise EvaluationError("dataset_invalid", "There are no examples to check in this set.")
    if split == "held_out":
        existing = _stored_score(run_id, split, split_fp, adapter_fp)
        if existing is not None:
            return {"run_id": run_id, "split": split, **existing}
    _acquire_inference()
    claimed = False
    try:
        claim_state, stored = _claim_score(run_id, split, split_fp, adapter_fp)
        if claim_state == "stored" and stored is not None:
            return {"run_id": run_id, "split": split, **stored}
        claimed = True
        result = _run_runner(
            {
                "mode": "score",
                "model_dir": str(model_dir),
                "adapter_dir": str(adapter_dir),
                "quantization_bit": quant,
                "rows": rows,
            }
        )
        answers = _validate_runner_answers(result.get("answers"), rows)
        metrics = score_answers(answers, metric=metric)
        metrics["total_rows"] = total
        metrics["truncated"] = truncated
        _finish_score_claim(run_id, split, succeeded=True, metrics=metrics)
        claimed = False
        return {
            "run_id": run_id,
            "split": split,
            "already_scored": False,
            "scored_at": datetime.now(UTC).isoformat(),
            **metrics,
        }
    except EvaluationError as exc:
        if claimed:
            _finish_score_claim(run_id, split, succeeded=False, error_code=exc.code)
        raise
    except Exception as exc:  # noqa: BLE001 - never leak a raw 500 for inference failures
        logger.exception("evaluation scoring failed", extra={"extra": {"run_id": run_id, "split": split}})
        if claimed:
            _finish_score_claim(run_id, split, succeeded=False, error_code="inference_failed")
        raise EvaluationError(
            "inference_failed",
            "We couldn't run the check. The model may need more free memory — close other apps and try again.",
        ) from exc
    finally:
        _inference_lock.release()


def list_scores(run_id: int) -> dict[str, Any]:
    job = _require_run(run_id)
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT split, metrics_json, created_at FROM evaluation_scores "
            "WHERE run_id = ? AND status = 'succeeded' ORDER BY split",
            (int(job["id"]),),
        ).fetchall()
    finally:
        conn.close()
    scores = {}
    for split, metrics_json, created_at in rows:
        entry = _parse_metrics(metrics_json)
        entry["already_scored"] = True
        entry["scored_at"] = created_at
        scores[split] = entry
    return {"run_id": int(job["id"]), "scores": scores}
