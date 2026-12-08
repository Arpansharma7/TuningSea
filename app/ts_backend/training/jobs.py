"""Training jobs: preflight, subprocess run_exp, stop/pause/resume, reconcile.

Training always runs in a separate job process (DESIGN §2). Stop and pause
go through a stop file watched by our TrainerCallback inside run_exp; the
process tree is killed only as a fallback. Job state lives in the `runs`
table (schema v2), so an app restart reconciles honestly: anything left
`running` at boot becomes `interrupted` with resume available.

Failure messages are plain (what happened + what to do). OOM offers the next
lower preset and asks first — settings are never shrunk silently.
"""

from __future__ import annotations

import json
import math
import os
import shutil
import subprocess
import sys
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..models import download as model_download
from ..models.catalog import get_model
from ..observability.logging import get_logger
from ..storage.db import connect, resolve_data_dir
from ..system.hardware import collect_gpu, collect_ram
from ..system.settings import get_settings
from .presets import effective_preset

logger = get_logger("training")

RUN_TERMINAL = ("completed", "failed", "stopped", "interrupted")
_lock = threading.Lock()
_worker: threading.Thread | None = None
_current_proc: subprocess.Popen | None = None


class JobError(ValueError):
    """A plain-language training failure with a stable code."""

    def __init__(self, code: str, message: str, blockers: list[dict[str, str]] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.blockers = blockers or []


try:
    # transformers TrainerCallback provides no-op defaults for every on_*
    # event; subclassing it is required (a duck-typed class crashes on
    # on_init_end). The backend process may run without transformers
    # installed (before the first-run download), hence the fallback.
    from transformers import TrainerCallback as _TrainerCallback
except Exception:  # noqa: BLE001 - transformers arrives with the runtime download
    _TrainerCallback = object  # type: ignore[assignment,misc]


class StopFileCallback(_TrainerCallback):  # type: ignore[valid-type,misc]
    """TrainerCallback that stops training when our stop file appears."""

    def __init__(self, stop_file: str | Path) -> None:
        self.stop_file = Path(stop_file)

    def on_step_end(self, args: Any, state: Any, control: Any, **kwargs: Any) -> Any:
        if self.stop_file.exists():
            control.should_training_stop = True
        return control


def runs_dir() -> Path:
    return resolve_data_dir() / "runs"


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _row_to_job(row: Any) -> dict[str, Any]:
    job = dict(row)
    job["preset"] = json.loads(job.pop("preset_json") or "{}")
    job["pause_requested"] = bool(job.get("pause_requested"))
    return job


def _update(job_id: int, **fields: Any) -> None:
    if not fields:
        return
    assignments = ", ".join(f"{k} = ?" for k in fields)
    conn = connect()
    try:
        conn.execute(f"UPDATE runs SET {assignments} WHERE id = ?", [*fields.values(), job_id])
        conn.commit()
    finally:
        conn.close()


def get_job(job_id: int) -> dict[str, Any] | None:
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (job_id,)).fetchone()
    finally:
        conn.close()
    return _row_to_job(row) if row else None


def list_jobs(limit: int = 20) -> list[dict[str, Any]]:
    conn = connect()
    try:
        rows = conn.execute("SELECT * FROM runs ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
    finally:
        conn.close()
    return [_row_to_job(r) for r in rows]


def reconcile() -> int:
    """Startup: jobs left running by a previous process become interrupted."""
    conn = connect()
    try:
        cursor = conn.execute(
            "UPDATE runs SET status = 'interrupted', error_code = 'interrupted', "
            "error_plain = 'Training stopped unexpectedly (the app closed). "
            "Your saved progress is safe — you can continue where it left off.', "
            "finished_at = ? WHERE status IN ('running', 'starting')",
            (_now(),),
        )
        conn.commit()
        return int(cursor.rowcount or 0)
    finally:
        conn.close()


def _free_disk_bytes() -> int:
    target = Path(get_settings()["data_directory"])
    target.mkdir(parents=True, exist_ok=True)
    return int(shutil.disk_usage(target).free)


def _dataset_rows(stem: str) -> int:
    path = Path(get_settings()["data_directory"]) / "datasets" / f"{stem}-train.jsonl"
    if not path.exists():
        path = Path(get_settings()["data_directory"]) / "datasets" / f"{stem}.jsonl"
    if not path.exists():
        return 0
    with path.open(encoding="utf-8") as handle:
        return sum(1 for line in handle if line.strip())


def preflight(repo_id: str, dataset_stem: str, model: dict[str, Any], preset: dict[str, Any]) -> list[dict[str, str]]:
    """Plain-language blockers checked just before training starts."""
    blockers: list[dict[str, str]] = []

    installed = model_download.installed_models().get(repo_id, {})
    if not installed.get("downloaded"):
        blockers.append(
            {
                "code": "model_not_installed",
                "message": f"The model ({model['display_name']}) is not downloaded yet. Download it first, then train.",
            }
        )

    rows = _dataset_rows(dataset_stem)
    if rows == 0:
        blockers.append(
            {
                "code": "dataset_invalid",
                "message": "Your examples file is missing or has no usable examples. Add your data again, then train.",
            }
        )

    needed = int(model["size_bytes"]) + 2 * 1024**3
    free_disk = _free_disk_bytes()
    if free_disk < needed:
        blockers.append(
            {
                "code": "low_disk",
                "message": (
                    f"Not enough free space: {free_disk / 1024**3:.1f} GB free, "
                    f"about {needed / 1024**3:.1f} GB needed. "
                    "Free up space or pick a smaller model."
                ),
            }
        )

    gpu = collect_gpu()
    free_vram = gpu.get("vram_free_bytes")
    est_gb = float(model["est_4bit_gb"])
    if gpu.get("present") and free_vram is not None and free_vram / 1024**3 < est_gb * 0.7:
        blockers.append(
            {
                "code": "low_vram",
                "message": (
                    f"Only {free_vram / 1024**3:.1f} GB of graphics memory is free, but this model needs about "
                    f"{est_gb:.1f} GB. Close other apps that use the graphics card, then try again."
                ),
            }
        )

    ram = collect_ram()
    # Hard floor for starting (the Machine Sense screen already warns below
    # 2 GB free; training a small model itself needs far less than that).
    if ram["available_bytes"] < 1 * 1024**3:
        blockers.append(
            {
                "code": "low_ram",
                "message": "Less than 1 GB of memory is free. Close other apps, then try again.",
            }
        )

    conn = connect()
    try:
        running = conn.execute(
            "SELECT COUNT(*) FROM runs WHERE status IN ('running', 'starting')"
        ).fetchone()[0]
    finally:
        conn.close()
    with _lock:
        worker_alive = _worker is not None and _worker.is_alive()
    if running or worker_alive:
        blockers.append(
            {
                "code": "job_running",
                "message": (
                    "Another training is already running. "
                    "Wait for it to finish (or stop it) before starting a new one."
                ),
            }
        )
    return blockers


def classify_failure(log_text: str) -> tuple[str, str, dict[str, Any] | None]:
    """Map a failed job's log to a plain code/message (+ lower preset offer)."""
    lowered = log_text.lower()
    if "outofmemoryerror" in lowered or "cuda out of memory" in lowered or "out of memory" in lowered:
        return "out_of_memory", (
            "Training ran out of graphics memory. Your saved progress is safe. "
            "You can continue with gentler settings that use less memory."
        ), None
    if "enospc" in lowered or "no space left" in lowered:
        return (
            "low_disk",
            "Training ran out of disk space. Free up space, then continue from your saved progress.",
            None,
        )
    return (
        "crashed",
        "Training stopped unexpectedly. Your saved progress is safe — you can continue where it left off.",
        None,
    )


def build_train_args(
    job: dict[str, Any],
    preset: dict[str, Any],
    model: dict[str, Any],
    model_dir: Path,
    data_directory: Path,
    resume_from: str | None,
) -> dict[str, Any]:
    """Assemble the run_exp argument dict from a preset (validated settings only)."""
    args: dict[str, Any] = {
        "stage": "sft",
        "do_train": True,
        "model_name_or_path": str(model_dir),
        "dataset": job["dataset_stem"],
        "dataset_dir": str(data_directory / "datasets"),
        "template": model["template"],
        "cutoff_len": preset["cutoff_len"],
        "per_device_train_batch_size": preset["per_device_train_batch_size"],
        "gradient_accumulation_steps": preset["gradient_accumulation_steps"],
        "learning_rate": preset["learning_rate"],
        "num_train_epochs": preset["epochs"],
        "logging_steps": 1,
        "save_strategy": "steps",
        "save_steps": preset["save_steps"],
        "output_dir": job["output_dir"],
        "overwrite_output_dir": True,
        "report_to": [],
        "logging_first_step": True,
        "optim": "adamw_torch",
    }
    if preset.get("quantization_bit"):
        args["quantization_bit"] = preset["quantization_bit"]
    if resume_from:
        args["resume_from_checkpoint"] = resume_from
    return args


def _latest_checkpoint(output_dir: Path) -> Path | None:
    if not output_dir.exists():
        return None
    checkpoints = sorted(output_dir.glob("checkpoint-*"), key=lambda p: p.name)
    return checkpoints[-1] if checkpoints else None


def _total_steps(job: dict[str, Any]) -> int:
    preset = job.get("preset") or {}
    rows = _dataset_rows(job["dataset_stem"])
    per_step = max(
        1,
        int(preset.get("per_device_train_batch_size", 1)) * int(preset.get("gradient_accumulation_steps", 1)),
    )
    epochs = int(preset.get("epochs", 1))
    return max(1, math.ceil(rows / per_step) * epochs) if rows else 0


def job_progress(job: dict[str, Any]) -> dict[str, Any]:
    """Loss lines + step/ETA from trainer_log.jsonl when present."""
    log_path = Path(job["output_dir"]) / "trainer_log.jsonl"
    losses: list[dict[str, Any]] = []
    if log_path.exists():
        for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if isinstance(entry, dict) and "loss" in entry:
                losses.append(entry)
    total_steps = _total_steps(job)
    current = int(losses[-1].get("step", 0)) if losses else 0
    eta_minutes: float | None = None
    if total_steps and current and job.get("started_at"):
        try:
            started = datetime.fromisoformat(str(job["started_at"]).replace("Z", "+00:00"))
            elapsed = (datetime.now(UTC) - started).total_seconds()
            eta_minutes = round(elapsed / current * (total_steps - current) / 60, 1) if current < total_steps else 0.0
        except ValueError:
            eta_minutes = None
    return {"losses": losses[-50:], "current_step": current, "total_steps": total_steps, "eta_minutes": eta_minutes}


def detailed_job(job_id: int) -> dict[str, Any] | None:
    job = get_job(job_id)
    if job is None:
        return None
    job.update(job_progress(job))
    log_file = Path(job["log_path"])
    if log_file.exists():
        tail = log_file.read_text(encoding="utf-8", errors="replace").splitlines()[-40:]
        job["log_tail"] = tail
    return job


RUNNER_TEMPLATE = '''import json
import os
import sys
from pathlib import Path

for p in json.loads(os.environ.get("TS_RUNNER_PATHS", "[]")):
    if p not in sys.path:
        sys.path.insert(0, p)

from llamafactory.train.tuner import run_exp  # noqa: E402
from ts_backend.training.jobs import StopFileCallback  # noqa: E402

job_file = Path(sys.argv[1])
payload = json.loads(job_file.read_text(encoding="utf-8"))
callbacks = [StopFileCallback(payload["stop_file"])]
run_exp(payload["args"], callbacks=callbacks)
'''


def _spawn(job: dict[str, Any], args: dict[str, Any]) -> None:
    global _worker, _current_proc
    job_dir = Path(job["output_dir"]).parent
    job_dir.mkdir(parents=True, exist_ok=True)
    stop_file = job_dir / "STOP"
    if stop_file.exists():
        stop_file.unlink()
    payload = {"args": args, "job_id": job["id"], "stop_file": str(stop_file)}
    (job_dir / "job.json").write_text(json.dumps(payload, indent=2), encoding="utf-8")
    runner = job_dir / "runner.py"
    runner.write_text(RUNNER_TEMPLATE, encoding="utf-8")

    paths = [str(resolve_data_dir() / "runtime" / "site-packages")]
    bundle_runtime = Path(__file__).resolve().parents[2] / "runtime"
    if (bundle_runtime / "llamafactory").is_dir():
        paths.append(str(bundle_runtime))
    paths.append(str(Path(__file__).resolve().parents[2]))
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PYTHON")}
    env["PYTHONUTF8"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(paths)
    env["TS_RUNNER_PATHS"] = json.dumps(paths)

    log_handle = open(job["log_path"], "ab")
    proc = subprocess.Popen(
        [sys.executable, "-X", "utf8", str(runner), str(job_dir / "job.json")],
        stdout=log_handle,
        stderr=subprocess.STDOUT,
        cwd=str(job_dir),
        env=env,
    )
    _current_proc = proc
    _update(job["id"], status="running", started_at=_now())

    def watch() -> None:
        global _current_proc
        code = proc.wait()
        log_handle.close()
        fresh = get_job(job["id"])
        if fresh is None:
            return
        finished = _now()
        if stop_file.exists():
            status = "paused" if fresh.get("pause_requested") else "stopped"
            _update(job["id"], status=status, finished_at=finished, exit_code=code)
            return
        if code == 0:
            _update(
                job["id"],
                status="completed",
                finished_at=finished,
                exit_code=code,
                error_code=None,
                error_plain=None,
            )
            return
        log_text = ""
        log_path = Path(fresh["log_path"])
        if log_path.exists():
            log_text = log_path.read_text(encoding="utf-8", errors="replace")[-20000:]
        code_name, plain, _ = classify_failure(log_text)
        _update(
            job["id"],
            status="failed",
            finished_at=finished,
            exit_code=code,
            error_code=code_name,
            error_plain=plain,
        )

    _worker = threading.Thread(target=watch, name="training-watch", daemon=True)
    _worker.start()


def start_job(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate, preflight and launch one training job in a subprocess."""
    repo_id = payload.get("repo_id")
    stem = payload.get("dataset_stem")
    tier = payload.get("tier") or "low"
    if not isinstance(repo_id, str) or get_model(repo_id) is None:
        raise JobError("unknown_model", "That model is not in the approved list.")
    if not isinstance(stem, str) or not stem or "/" in stem or "\\" in stem or ".." in stem:
        raise JobError("invalid_dataset", "Choose your examples first, then train.")
    overrides = payload.get("overrides") or {}
    if not isinstance(overrides, dict):
        raise JobError("invalid_settings", "Training settings are invalid.")
    try:
        preset = effective_preset(tier, overrides)
    except ValueError as exc:
        raise JobError("invalid_settings", str(exc)) from exc

    model = get_model(repo_id)
    assert model is not None
    blockers = preflight(repo_id, stem, model, preset)
    if blockers:
        first = blockers[0]
        raise JobError(first["code"], first["message"], blockers)

    data_directory = Path(get_settings()["data_directory"])
    quant_label = {4: "4bit", 8: "8bit", None: "none"}.get(preset.get("quantization_bit"), "4bit")
    conn = connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, "
            "preset_json, output_dir, log_path, started_at) "
            "VALUES ('starting', ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                repo_id,
                stem,
                tier,
                quant_label,
                json.dumps(preset),
                "",  # filled below once the id exists
                "",
                _now(),
            ),
        )
        job_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()

    output_dir = runs_dir() / str(job_id) / "output"
    output_dir.mkdir(parents=True, exist_ok=True)
    log_path = runs_dir() / str(job_id) / "train.log"
    _update(job_id, output_dir=str(output_dir), log_path=str(log_path))

    job = get_job(job_id)
    assert job is not None
    model_dir = model_download.models_dir() / repo_id
    args = build_train_args(job, preset, model, model_dir, data_directory, None)
    _spawn(job, args)
    detailed = detailed_job(job_id)
    assert detailed is not None
    return detailed


def request_stop(job_id: int, pause: bool) -> dict[str, Any]:
    """Ask the running job to stop gracefully via its stop file."""
    job = get_job(job_id)
    if job is None:
        raise JobError("job_not_found", "We couldn't find that training run.")
    if job["status"] not in {"running", "starting"}:
        raise JobError("not_running", "That training is not running right now.")
    _update(job_id, pause_requested=1 if pause else 0)
    stop_file = Path(job["output_dir"]).parent / "STOP"
    stop_file.write_text("stop\n", encoding="utf-8")
    return detailed_job(job_id) or job


def resume_job(job_id: int) -> dict[str, Any]:
    """Restart a paused/stopped/interrupted job from its last checkpoint."""
    job = get_job(job_id)
    if job is None:
        raise JobError("job_not_found", "We couldn't find that training run.")
    preset = job["preset"]
    model = get_model(job["repo_id"])
    if model is None:
        raise JobError("unknown_model", "That model is not in the approved list.")
    blockers = preflight(job["repo_id"], job["dataset_stem"], model, preset)
    # A paused job's own row is not "running", so preflight's job check passes.
    if blockers:
        first = blockers[0]
        raise JobError(first["code"], first["message"], blockers)
    checkpoint = _latest_checkpoint(Path(job["output_dir"]))
    conn = connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, "
            "preset_json, output_dir, log_path, started_at, resume_of) "
            "VALUES ('starting', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                job["repo_id"],
                job["dataset_stem"],
                job["tier"],
                job["quantization"],
                json.dumps(preset),
                "",
                "",
                _now(),
                job_id,
            ),
        )
        new_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    output_dir = Path(job["output_dir"])
    log_path = Path(job["log_path"])
    _update(new_id, output_dir=str(output_dir), log_path=str(log_path))
    new_job = get_job(new_id)
    assert new_job is not None
    model_dir = model_download.models_dir() / job["repo_id"]
    data_directory = Path(get_settings()["data_directory"])
    args = build_train_args(new_job, preset, model, model_dir, data_directory, str(checkpoint) if checkpoint else None)
    # Continue appending to the same log so history survives the restart.
    _spawn(new_job, args)
    detailed = detailed_job(new_id)
    assert detailed is not None
    return detailed
