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
import re
import shutil
import subprocess
import sys
import threading
from datetime import UTC, datetime
from enum import StrEnum
from pathlib import Path
from typing import Any

import psutil

from ..artifacts import adapter_files, directory_digest
from ..datasets.import_data import dataset_fingerprints, validate_dataset_stem
from ..history.diagnostics import redact_text
from ..models import download as model_download
from ..models.catalog import get_model
from ..observability.logging import contains_traceback, get_logger, last_exception_line
from ..storage.db import connect, resolve_data_dir
from ..system.hardware import collect_gpu, collect_hardware, collect_ram
from ..system.settings import get_settings
from ..system.subprocess_env import RUNNER_BOOTSTRAP, runner_env, runner_paths
from .presets import GOALS, LOWER_TIER, TIERS, effective_preset, goal_overrides, lower_preset, validate_stored_preset

logger = get_logger("training")


class RunStatus(StrEnum):
    STARTING = "starting"
    RUNNING = "running"
    STOPPING = "stopping"
    PAUSED = "paused"
    STOPPED = "stopped"
    COMPLETED = "completed"
    FAILED = "failed"
    INTERRUPTED = "interrupted"


# Deterministic run lifecycle. Rows are created in STARTING; the only legal
# moves are the ones listed here. STOPPING records that a stop/pause intent
# (pause_requested) is already locked in — a second request cannot flip it.
# Paused/stopped/interrupted/failed rows are never mutated back to life in
# place — resume creates a new row linked via resume_of, which keeps history
# append-only and auditable.
RUN_TRANSITIONS: dict[RunStatus, set[RunStatus]] = {
    RunStatus.STARTING: {
        RunStatus.RUNNING,
        RunStatus.STOPPING,
        RunStatus.FAILED,
        RunStatus.INTERRUPTED,
    },
    RunStatus.RUNNING: {
        RunStatus.STOPPING,
        RunStatus.COMPLETED,
        RunStatus.FAILED,
        RunStatus.INTERRUPTED,
    },
    RunStatus.STOPPING: {
        # RUNNING is only reachable when a stop was requested in the tiny
        # window before the subprocess launched; the stop file then ends it.
        RunStatus.RUNNING,
        RunStatus.PAUSED,
        RunStatus.STOPPED,
        RunStatus.FAILED,
        RunStatus.INTERRUPTED,
    },
    RunStatus.PAUSED: set(),
    RunStatus.STOPPED: set(),
    RunStatus.COMPLETED: set(),
    RunStatus.FAILED: set(),
    RunStatus.INTERRUPTED: set(),
}
RUN_ACTIVE = (RunStatus.STARTING, RunStatus.RUNNING, RunStatus.STOPPING)
RUN_RESUMABLE = (RunStatus.PAUSED, RunStatus.STOPPED, RunStatus.INTERRUPTED, RunStatus.FAILED)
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


def StopFileCallback(stop_file: str | Path) -> Any:
    """TrainerCallback that stops training when our stop file appears.

    Built lazily (factory, not a module-level subclass) so importing this
    module never imports transformers - the 2s+ transformers/torch import
    cost belongs to the training subprocess, not the API backend startup.
    Subclassing the real TrainerCallback is required (a duck-typed class
    crashes on on_init_end); when transformers is not installed yet
    (before the first-run download) we fall back to object.
    """
    missing_runtime = False
    try:
        from transformers import TrainerCallback as Base  # type: ignore[assignment]
    except Exception:  # noqa: BLE001 - transformers arrives with the runtime download
        Base = object  # type: ignore[assignment,misc]
        missing_runtime = True

    class _StopFileCallback(Base):  # type: ignore[valid-type,misc]
        def __init__(self, stop_path: str | Path) -> None:
            self.stop_file = Path(stop_path)

        def _stop_if_requested(self, control: Any) -> Any:
            if self.stop_file.exists():
                # DESIGN A - 0.4c (verified on Windows): save a checkpoint at the
                # current step AND end training, so pause/stop keeps progress
                # since the last save_steps boundary and stays resume-able.
                control.should_save = True
                control.should_training_stop = True
                control.should_epoch_stop = True
            return control

        def on_step_end(self, args: Any, state: Any, control: Any, **kwargs: Any) -> Any:
            return self._stop_if_requested(control)

        def on_substep_end(self, args: Any, state: Any, control: Any, **kwargs: Any) -> Any:
            # on_step_end fires at optimizer steps; on_substep_end also fires
            # during gradient-accumulation sub-steps, so a stop request is
            # noticed between save_steps boundaries too.
            return self._stop_if_requested(control)

        def __getattr__(self, name: str) -> Any:
            if name.startswith("on_"):
                if missing_runtime:
                    def _missing(*args: Any, **kwargs: Any) -> Any:
                        raise RuntimeError(
                            "The training runtime is missing. Install the training runtime and try again."
                        )

                    return _missing

                def _noop(*args: Any, **kwargs: Any) -> Any:
                    control = kwargs.get("control")
                    if control is None and args:
                        control = args[-1]
                    return control

                return _noop
            raise AttributeError(name)

    return _StopFileCallback(stop_file)

def runs_dir() -> Path:
    """Where NEW run outputs/checkpoints live (ratified storage-root decision).

    New runs are user artifacts, so they sit under the settings
    `data_directory` next to datasets/exports. DB, models and the downloaded
    runtime stay under `resolve_data_dir()`. Rows created earlier keep the
    absolute output_dir/log_path already stored for them - paths are never
    rewritten, so old runs keep resolving to where their files actually are.
    """
    return Path(get_settings()["data_directory"]) / "runs"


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


def _transition_run(job_id: int, target: str, expected: tuple[str | RunStatus, ...], **fields: Any) -> bool:
    """Move a run to `target` only from an expected status (compare-and-swap).

    Returns False without writing when the row has already moved on (for
    example reconciled at startup while a watcher still holds the old row),
    so a late watcher can never resurrect or overwrite a terminal state.
    """
    target_status = RunStatus(target)
    expected_statuses = tuple(
        current for current in (RunStatus(s) for s in expected) if target_status in RUN_TRANSITIONS[current]
    )
    if not expected_statuses:
        raise JobError(
            "invalid_transition",
            f"Training cannot move to {target_status.value} from the requested state.",
        )
    assignments = ", ".join(f"{k} = ?" for k in fields)
    set_clause = "status = ?" + (f", {assignments}" if assignments else "")
    placeholders = ", ".join("?" for _ in expected_statuses)
    conn = connect()
    try:
        cursor = conn.execute(
            f"UPDATE runs SET {set_clause} WHERE id = ? AND status IN ({placeholders})",
            [target_status.value, *fields.values(), job_id, *[s.value for s in expected_statuses]],
        )
        conn.commit()
        moved = int(cursor.rowcount or 0) == 1
    finally:
        conn.close()
    if moved:
        logger.info(
            "run transition",
            extra={
                "extra": {
                    "job_id": job_id,
                    "to": target_status.value,
                    "from": [s.value for s in expected_statuses],
                }
            },
        )
    return moved


def _insert_starting_run(
    *,
    repo_id: str,
    dataset_stem: str,
    tier: str,
    quantization_label: str,
    preset: dict[str, Any],
    dataset_fingerprint: str | None = None,
    resume_of: int | None = None,
    source_job_id: int | None = None,
    project_id: int | None = None,
    sample_rows: int | None = None,
) -> int:
    """Insert a STARTING row atomically with its paths already filled in.

    One BEGIN IMMEDIATE transaction re-checks the source status (resume)
    and the single-active-job invariant, then inserts and patches
    output/log paths before COMMIT — no placeholder row is ever visible
    and two concurrent starts cannot both win.
    """
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        if source_job_id is not None:
            source = conn.execute("SELECT status FROM runs WHERE id = ?", (source_job_id,)).fetchone()
            if source is None:
                raise JobError("job_not_found", "We couldn't find that training run.")
            if RunStatus(source[0]) not in RUN_RESUMABLE:
                raise JobError(
                    "invalid_transition",
                    "Only a paused, stopped, interrupted, or failed run can continue.",
                )
        placeholders = ", ".join("?" for _ in RUN_ACTIVE)
        active = conn.execute(
            f"SELECT COUNT(*) FROM runs WHERE status IN ({placeholders})",
            [s.value for s in RUN_ACTIVE],
        ).fetchone()[0]
        if active:
            raise JobError(
                "job_running",
                "Another training is already running. Wait for it to finish (or stop it) before starting a new one.",
            )
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, "
            "preset_json, output_dir, log_path, started_at, resume_of, dataset_fingerprint, project_id, sample_rows) "
            "VALUES ('starting', ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?)",
            (
                repo_id,
                dataset_stem,
                tier,
                quantization_label,
                json.dumps(preset),
                _now(),
                resume_of,
                dataset_fingerprint,
                project_id,
                sample_rows,
            ),
        )
        row_id = cursor.lastrowid
        if row_id is None:
            raise RuntimeError("training run insert did not return an id")
        job_id = int(row_id)
        conn.execute(
            "UPDATE runs SET output_dir = ?, log_path = ? WHERE id = ?",
            (str(runs_dir() / str(job_id) / "output"), str(runs_dir() / str(job_id) / "train.log"), job_id),
        )
        conn.commit()
        return job_id
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()


def get_job(job_id: int) -> dict[str, Any] | None:
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (job_id,)).fetchone()
    finally:
        conn.close()
    return _row_to_job(row) if row else None


def list_jobs(limit: int = 20, project_id: int | None = None) -> list[dict[str, Any]]:
    if project_id is not None and (isinstance(project_id, bool) or not isinstance(project_id, int)):
        raise JobError("project_not_found", "We couldn't find that project.")
    conn = connect()
    try:
        if project_id is None:
            rows = conn.execute("SELECT * FROM runs ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT ?", (project_id, limit)
            ).fetchall()
    finally:
        conn.close()
    return [_row_to_job(r) for r in rows]


def _terminate_orphan(job_id: int, pid: Any) -> None:
    """Terminate a still-running job subprocess left by a dead backend.

    Identity is verified from the command line (runner script + this job's
    directory) before any signal, so a recycled PID is never killed.
    """
    if isinstance(pid, bool) or not isinstance(pid, int) or pid <= 0:
        return
    try:
        proc = psutil.Process(pid)
        if proc.status() == psutil.STATUS_ZOMBIE:
            return
        command = " ".join(proc.cmdline()).replace("\\", "/")
    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
        return
    if f"/runs/{job_id}/runner.py" not in command:
        logger.warning(
            "orphan pid identity mismatch; not terminating",
            extra={"extra": {"job_id": job_id, "pid": pid}},
        )
        return
    try:
        children = proc.children(recursive=True)
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        children = []
    for child in reversed(children):
        try:
            child.terminate()
        except (psutil.NoSuchProcess, psutil.AccessDenied):
            pass
    try:
        proc.terminate()
        _, alive = psutil.wait_procs(children + [proc], timeout=3)
        for child in alive:
            try:
                child.kill()
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                pass
    except (psutil.NoSuchProcess, psutil.AccessDenied):
        pass


def _saved_progress_sentence(has_checkpoint: bool) -> str:
    """The only honest progress claim: safe-to-resume iff a checkpoint exists."""
    if has_checkpoint:
        return "Your saved progress is safe — you can continue where it left off."
    return "Nothing was saved yet. Start training again from the beginning."


def reconcile() -> int:
    """Startup: jobs left active by a previous process become interrupted.

    Each row moves through the same CAS transition as live updates, so a
    row that already reached a terminal state is never overwritten.
    """
    conn = connect()
    try:
        placeholders = ", ".join("?" for _ in RUN_ACTIVE)
        rows = conn.execute(
            f"SELECT id, pid, output_dir FROM runs WHERE status IN ({placeholders}) ORDER BY id",
            [s.value for s in RUN_ACTIVE],
        ).fetchall()
    finally:
        conn.close()
    moved = 0
    for row in rows:
        _terminate_orphan(int(row[0]), row[1])
        has_checkpoint = bool(row[2]) and _latest_checkpoint(Path(str(row[2]))) is not None
        if _transition_run(
            int(row[0]),
            RunStatus.INTERRUPTED,
            RUN_ACTIVE,
            error_code="interrupted",
            error_plain=(
                "Training stopped unexpectedly (the app closed). "
                + _saved_progress_sentence(has_checkpoint)
            ),
            finished_at=_now(),
        ):
            moved += 1
    return moved


def _terminate_proc_tree(proc: Any, timeout: float = 3.0) -> bool:
    """Terminate a tracked child process tree; True if a signal was delivered.

    The handle is ours (we spawned it and poll() confirms it is alive), so
    unlike _terminate_orphan no command-line identity check is needed.
    Children are terminated bottom-up, then the root, with a bounded wait
    before killing survivors. Falls back to the Popen handle API when the
    pid cannot be resolved through psutil.
    """
    signalled = False
    pid = getattr(proc, "pid", None)
    if isinstance(pid, int) and not isinstance(pid, bool) and pid > 0:
        try:
            root = psutil.Process(pid)
            if root.status() != psutil.STATUS_ZOMBIE:
                try:
                    children = root.children(recursive=True)
                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                    children = []
                for child in reversed(children):
                    try:
                        child.terminate()
                        signalled = True
                    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                        pass
                try:
                    root.terminate()
                    signalled = True
                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                    pass
                try:
                    _, alive = psutil.wait_procs(children + [root], timeout=timeout)
                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                    alive = []
                for child in alive:
                    try:
                        child.kill()
                        signalled = True
                    except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
                        pass
                return signalled
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            pass  # pid already gone or unreadable; use the Popen handle below
    try:
        if proc.poll() is None:
            proc.terminate()
            signalled = True
            try:
                proc.wait(timeout=timeout)
            except (subprocess.TimeoutExpired, TimeoutError):
                try:
                    proc.kill()
                    signalled = True
                    proc.wait(timeout=timeout)
                except Exception:  # noqa: BLE001 - best effort during shutdown
                    pass
    except Exception:  # noqa: BLE001 - shutdown must never raise from cleanup
        pass
    return signalled


def terminate_current_for_shutdown(timeout: float = 3.0) -> bool:
    """Kill the tracked training subprocess before the backend exits.

    Guarded and idempotent: with no tracked (or already-exited) process it
    is a no-op returning False, and the handle is cleared up front so a
    second call cannot signal twice. The run row is left for the watcher /
    next-boot reconcile to settle honestly (interrupted if we exit first).
    """
    global _current_proc
    with _lock:
        proc = _current_proc
        _current_proc = None
    if proc is None:
        return False
    try:
        if proc.poll() is not None:
            return False
    except Exception:  # noqa: BLE001 - fall through to best-effort terminate
        pass
    terminated = _terminate_proc_tree(proc, timeout=timeout)
    if terminated:
        logger.info(
            "training subprocess terminated for shutdown",
            extra={"extra": {"pid": getattr(proc, "pid", None)}},
        )
    return terminated


def _free_disk_bytes() -> int:
    target = Path(get_settings()["data_directory"])
    target.mkdir(parents=True, exist_ok=True)
    return int(shutil.disk_usage(target).free)


def _dataset_rows(stem: str) -> int:
    if validate_dataset_stem(stem) is None:
        return 0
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
        placeholders = ", ".join("?" for _ in RUN_ACTIVE)
        running = conn.execute(
            f"SELECT COUNT(*) FROM runs WHERE status IN ({placeholders})",
            [s.value for s in RUN_ACTIVE],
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


# Rough seconds per optimizer step at the preset's batch/accumulation, for a
# 0.5B model at cutoff 512. Estimates scale with sqrt(params) and
# sqrt(cutoff); they are labelled estimates everywhere they are shown.
# Calibrated against a measured RTX 2050 run (Qwen2.5-0.5B, low tier,
# cutoff 256: 75 steps, trainer elapsed 2m15s ≈ 1.8s/step → ≈2.6s at
# cutoff 512; rounded up to 3.0 for longer real-world sequences).
_EST_SECONDS_PER_STEP = {"high": 5.0, "medium": 4.0, "low": 3.0, "unsupported": 30.0}
def _validate_sample_rows(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= 200_000:
        raise JobError("invalid_settings", "Choose at least 1 example, or use all your examples.")
    return value


def _estimate_for_rows(
    rows: int, total_rows: int, tier: str, preset: dict[str, Any], model: dict[str, Any]
) -> dict[str, Any]:
    per_step = max(
        1,
        int(preset.get("per_device_train_batch_size", 1)) * int(preset.get("gradient_accumulation_steps", 1)),
    )
    epochs = int(preset.get("epochs", 1))
    total_steps = max(1, math.ceil(rows / per_step) * epochs) if rows else 0
    params_scale = math.sqrt(max(0.1, float(model.get("params_b") or 0.5) / 0.5))
    cutoff_scale = math.sqrt(max(1, int(preset.get("cutoff_len", 512))) / 512)
    quant_scale = 1.4 if preset.get("quantization_bit") is None and tier != "unsupported" else 1.0
    seconds = total_steps * _EST_SECONDS_PER_STEP.get(tier, 20.0) * params_scale * cutoff_scale * quant_scale
    estimated_minutes = max(1, round(seconds / 60)) if total_steps else 0
    large = bool(
        rows
        and (
            estimated_minutes > 180
            or (tier in ("low", "unsupported") and rows > 2000)
            or (tier == "medium" and rows > 5000)
        )
    )
    suggested = 500 if tier in ("low", "medium", "unsupported") else 1000
    if large:
        message = (
            f"This will take about {estimated_minutes} minutes (about {total_steps:,} steps) "
            f"with {total_rows:,} examples."
        )
    else:
        message = f"About {total_steps:,} steps, about {estimated_minutes} minutes (estimate)."
    return {
        "rows": rows,
        "total_rows": total_rows,
        "total_steps": total_steps,
        "estimated_minutes": estimated_minutes,
        "large": large,
        "sample_rows": suggested if large else None,
        "message": message,
    }


def training_estimate(
    repo_id: Any,
    dataset_stem: Any,
    tier: Any,
    overrides: Any = None,
    sample_rows: Any = None,
) -> dict[str, Any]:
    """Preflight estimate (steps/time) shown before training starts.

    Advisory only: it never blocks. ``sample_rows`` (any count from 1 to
    the dataset size, chosen in the UI as a percentage) caps training
    with LlamaFactory's ``max_samples``.
    """
    if not isinstance(repo_id, str) or get_model(repo_id) is None:
        raise JobError("unknown_model", "That model is not in the approved list.")
    stem = validate_dataset_stem(dataset_stem)
    if stem is None:
        raise JobError("invalid_dataset", "Choose your examples first, then train.")
    if not isinstance(tier, str) or tier not in TIERS:
        raise JobError("invalid_settings", "Choose a preset for your computer level, then train.")
    if overrides is not None and not isinstance(overrides, dict):
        raise JobError("invalid_settings", "Training settings are invalid.")
    try:
        preset = effective_preset(tier, overrides or {})
    except ValueError as exc:
        raise JobError("invalid_settings", str(exc)) from exc
    sample = _validate_sample_rows(sample_rows)
    rows = _dataset_rows(stem)
    if rows == 0:
        raise JobError(
            "dataset_invalid",
            "Your examples file is missing or has no usable examples. Add your data again, then train.",
        )
    model = get_model(repo_id)
    assert model is not None
    effective_rows = min(rows, sample) if sample else rows
    result = _estimate_for_rows(effective_rows, rows, tier, preset, model)
    result.update({"repo_id": repo_id, "dataset_stem": stem, "tier": tier, "sample_applied": sample})
    return result


def traceback_detail(log_text: str, max_lines: int = 30) -> str | None:
    """The last traceback block in a log (for "Show details"), or None."""
    if not log_text or "Traceback (most recent call last):" not in log_text:
        return None
    start = log_text.rfind("Traceback (most recent call last):")
    lines = log_text[start:].splitlines()
    return "\n".join(lines[:max_lines]) or None


def classify_failure(log_text: str, has_checkpoint: bool = False) -> tuple[str, str, dict[str, Any] | None]:
    """Map a failed job's log to a plain code/message (+ lower preset offer).

    When the log contains a Python traceback the message names the last
    exception line verbatim and the code is never the generic ``crashed``.
    Progress is only called safe when a checkpoint actually exists; with no
    checkpoint the message says nothing was saved yet.
    """
    lowered = log_text.lower()
    raw_exception = last_exception_line(log_text)
    exception = redact_text(raw_exception, max_lines=1) if raw_exception else None
    saved = _saved_progress_sentence(has_checkpoint)
    if "outofmemoryerror" in lowered or "cuda out of memory" in lowered or "out of memory" in lowered:
        lead = f"Training ran out of graphics memory ({exception}). " if exception else (
            "Training ran out of graphics memory. "
        )
        gentler = " You can continue with gentler settings that use less memory." if has_checkpoint else ""
        return "out_of_memory", lead + saved + gentler, None
    if "enospc" in lowered or "no space left" in lowered:
        lead = f"Training ran out of disk space ({exception}). " if exception else "Training ran out of disk space. "
        return "low_disk", lead + "Free up space first. " + saved, None
    if exception or contains_traceback(log_text):
        detail = f" ({exception})" if exception else ""
        return "training_error", f"Training failed{detail}. {saved}", None
    return (
        "crashed",
        "Training stopped unexpectedly. " + saved,
        None,
    )


def build_train_args(
    job: dict[str, Any],
    preset: dict[str, Any],
    model: dict[str, Any],
    model_dir: Path,
    data_directory: Path,
    resume_from: str | None,
    sample_rows: int | None = None,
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
        "overwrite_output_dir": resume_from is None,
        "report_to": [],
        "logging_first_step": True,
        "optim": "adamw_torch",
    }
    # Tier memory/precision policy from the preset (presets.py): medium/low
    # checkpoint activations, CUDA tiers run fp16 mixed precision (the
    # verified spike recipe). Missing keys default to the pre-preset
    # behaviour (no checkpointing, full precision) for direct callers;
    # stored presets are revalidated fail-closed before resume reaches here.
    args["gradient_checkpointing"] = bool(preset.get("gradient_checkpointing", False))
    precision = preset.get("precision", "none")
    if precision == "fp16":
        args["fp16"], args["bf16"] = True, False
    elif precision == "bf16":
        args["fp16"], args["bf16"] = False, True
    else:
        args["fp16"], args["bf16"] = False, False
    if preset.get("quantization_bit"):
        args["quantization_bit"] = preset["quantization_bit"]
    if sample_rows:
        # One-click sample for large data on small machines. The registered
        # train split is shuffled at import time, so the first N rows are a
        # representative sample, not the first N in file order.
        args["max_samples"] = int(sample_rows)
    if resume_from:
        args["resume_from_checkpoint"] = resume_from
    return args


def _latest_checkpoint(output_dir: Path) -> Path | None:
    """Highest numeric checkpoint with trainer state (never a partial dir)."""
    if not output_dir.exists():
        return None
    candidates: list[tuple[int, Path]] = []
    for path in output_dir.glob("checkpoint-*"):
        match = re.fullmatch(r"checkpoint-(\d+)", path.name)
        if match and path.is_dir() and (path / "trainer_state.json").exists():
            candidates.append((int(match.group(1)), path))
    if not candidates:
        return None
    return max(candidates, key=lambda item: item[0])[1]


def prune_checkpoints(output_dir: Path, *, keep_all: bool = False) -> dict[str, Any]:
    """After completion, keep only the last checkpoint (unless keep_all).

    "Last" is the same definition resume uses: highest numeric checkpoint
    with trainer_state.json. Every other checkpoint-* directory (earlier
    saves and partials) is deleted; the adapter files at the output root
    are the completed product and are never touched. With no checkpoint
    carrying trainer state, nothing is deleted (fail-safe).
    """
    result: dict[str, Any] = {"kept": None, "removed": [], "freed_bytes": 0}
    if keep_all or not output_dir.is_dir():
        return result
    latest = _latest_checkpoint(output_dir)
    if latest is None:
        return result
    result["kept"] = latest.name
    for child in sorted(output_dir.glob("checkpoint-*")):
        if not child.is_dir() or not re.fullmatch(r"checkpoint-(\d+)", child.name):
            continue
        if _resolved(child) == _resolved(latest):
            continue
        freed = sum(p.stat().st_size for p in child.rglob("*") if p.is_file())
        shutil.rmtree(child)
        result["removed"].append(child.name)
        result["freed_bytes"] += freed
    if result["removed"]:
        logger.info(
            "old checkpoints pruned",
            extra={
                "extra": {
                    "output_dir": str(output_dir),
                    "removed": result["removed"],
                    "freed_bytes": result["freed_bytes"],
                }
            },
        )
    return result


def _resolved(path: Path) -> Path:
    try:
        return path.resolve()
    except (OSError, RuntimeError):
        return path


def _adapter_complete(output_dir: Path) -> bool:
    return (output_dir / "adapter_config.json").exists() and (output_dir / "adapter_model.safetensors").exists()


def _adapter_fingerprint(output_dir: Path) -> str:
    _, digest = directory_digest(output_dir, adapter_files(output_dir))
    return digest


def _watcher_decision(
    *,
    exit_code: int,
    status: str | None,
    pause_requested: bool,
    stop_file_exists: bool,
    adapter_complete: bool,
) -> tuple[RunStatus, str | None]:
    """Final state for an exited job process, by strict precedence.

    Failure (non-zero exit) outranks a stop request - a crash/OOM while
    stopping is a failure, not a clean pause. An explicit stop intent
    (STOPPING row or stop file) outranks completion. Completion is only
    claimed with verified adapter files present; a clean exit without them
    is an incomplete-output failure. Second element is the error code for
    the incomplete case (None when the caller derives it from the log).
    """
    if exit_code != 0:
        return RunStatus.FAILED, None
    if status == RunStatus.STOPPING.value or stop_file_exists:
        return (RunStatus.PAUSED if pause_requested else RunStatus.STOPPED), None
    if adapter_complete:
        return RunStatus.COMPLETED, None
    return RunStatus.FAILED, "incomplete_output"


def _sample_cap(job: dict[str, Any]) -> int | None:
    value = job.get("sample_rows")
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return None
    return value


def _total_steps(job: dict[str, Any]) -> int:
    preset = job.get("preset") or {}
    rows = _dataset_rows(job["dataset_stem"])
    cap = _sample_cap(job)
    if cap:
        rows = min(rows, cap)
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
    # LlamaFactory trainer_log.jsonl uses current_steps/total_steps keys
    # (HF Trainer's own log history uses step); accept both.
    current = 0
    if losses:
        last = losses[-1]
        current = int(last.get("step", last.get("current_steps", 0)) or 0)
    if total_steps == 0 and losses:
        total_steps = int(losses[-1].get("total_steps", 0) or 0)
    eta_minutes: float | None = None
    if total_steps and current and job.get("started_at"):
        try:
            started = datetime.fromisoformat(str(job["started_at"]).replace("Z", "+00:00"))
            elapsed = (datetime.now(UTC) - started).total_seconds()
            eta_minutes = round(elapsed / current * (total_steps - current) / 60, 1) if current < total_steps else 0.0
        except ValueError:
            eta_minutes = None
    # Show the full run from start to end (no moving window). Downsample
    # evenly when very long so the chart stays light but still spans the
    # whole run in one frame.
    if len(losses) > 300:
        step = (len(losses) - 1) / 299
        sampled = []
        seen = -1
        for i in range(300):
            idx = min(len(losses) - 1, int(round(i * step)))
            if idx == seen:
                continue
            seen = idx
            sampled.append(losses[idx])
        if sampled[-1] is not losses[-1]:
            sampled.append(losses[-1])
        losses_out = sampled
    else:
        losses_out = losses
    return {"losses": losses_out, "current_step": current, "total_steps": total_steps, "eta_minutes": eta_minutes}


def detailed_job(job_id: int) -> dict[str, Any] | None:
    job = get_job(job_id)
    if job is None:
        return None
    job.update(job_progress(job))
    if (
        job.get("status") == RunStatus.FAILED.value
        and job.get("error_code") == "out_of_memory"
        and job.get("tier") != "unsupported"
    ):
        lower_tier = LOWER_TIER.get(str(job.get("tier")), "unsupported")
        job["lower_preset_offer"] = {"tier": lower_tier, "preset": lower_preset(str(job.get("tier")))}
    checkpoint = _latest_checkpoint(Path(job["output_dir"])) if job.get("output_dir") else None
    job["checkpoint"] = str(checkpoint) if checkpoint else None
    job["has_checkpoint"] = checkpoint is not None
    job["resumable"] = bool(job["has_checkpoint"] and job.get("status") in {s.value for s in RUN_RESUMABLE})
    try:
        _model = get_model(str(job.get("repo_id") or ""))
        _rows = _dataset_rows(str(job.get("dataset_stem") or ""))
        _cap = _sample_cap(job)
        _effective = min(_rows, _cap) if _cap else _rows
        job["estimate"] = (
            _estimate_for_rows(_effective, _rows, str(job.get("tier") or "low"), job.get("preset") or {}, _model)
            if _model is not None and _rows
            else None
        )
    except Exception:  # noqa: BLE001 - an estimate must never break job detail
        job["estimate"] = None
    log_file = Path(job["log_path"]) if job.get("log_path") else None
    job["error_detail"] = None
    if log_file is not None and log_file.exists():
        lines = log_file.read_text(encoding="utf-8", errors="replace").splitlines()
        # The activity log is user-facing: never raw. redact_text hides
        # printed training examples (input_ids/decoded text) and secrets.
        tail_text = redact_text("\n".join(lines[-40:]), max_lines=40)
        job["log_tail"] = tail_text.splitlines() if tail_text else []
        detail = traceback_detail("\n".join(lines))
        job["error_detail"] = redact_text(detail, max_lines=30) if detail else None
    return job


RUNNER_TEMPLATE = (
    """import json
import os
import sys
from pathlib import Path

"""
    + RUNNER_BOOTSTRAP
    + '''
from llamafactory.train.tuner import run_exp  # noqa: E402
from ts_backend.training.jobs import StopFileCallback  # noqa: E402

job_file = Path(sys.argv[1])
payload = json.loads(job_file.read_text(encoding="utf-8"))
callbacks = [StopFileCallback(payload["stop_file"])]
run_exp(payload["args"], callbacks=callbacks)
'''
)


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

    env = runner_env(runner_paths())

    log_handle = open(job["log_path"], "ab")
    try:
        proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", str(runner), str(job_dir / "job.json")],
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            cwd=str(job_dir),
            env=env,
        )
    except OSError as exc:
        log_handle.close()
        _transition_run(
            job["id"],
            RunStatus.FAILED,
            (RunStatus.STARTING,),
            finished_at=_now(),
            exit_code=None,
            error_code="spawn_failed",
            error_plain="Training could not start on this computer. Your examples are safe — try again.",
        )
        raise JobError("spawn_failed", "Training could not start on this computer. Try again.") from exc
    _current_proc = proc
    if not _transition_run(
        job["id"], RunStatus.RUNNING, (RunStatus.STARTING, RunStatus.STOPPING), started_at=_now(), pid=proc.pid
    ):
        # The row moved on (for example startup reconciliation). Never leave
        # an untracked training process behind.
        try:
            proc.kill()
        except OSError:
            pass
        log_handle.close()
        raise JobError("invalid_transition", "That training changed before it could start. Check Runs and try again.")

    def watch() -> None:
        global _current_proc
        code = proc.wait()
        log_handle.close()
        fresh = get_job(job["id"])
        if fresh is None:
            return
        finished = _now()
        expected = (RunStatus.STARTING, RunStatus.RUNNING, RunStatus.STOPPING)
        # Precedence lives in _watcher_decision: failure > stopping >
        # verified completion (adapter files required).
        target, decision_error = _watcher_decision(
            exit_code=code,
            status=fresh.get("status"),
            pause_requested=bool(fresh.get("pause_requested")),
            stop_file_exists=stop_file.exists(),
            adapter_complete=(_adapter_complete(Path(fresh["output_dir"])) if fresh.get("output_dir") else False),
        )
        output_path = Path(fresh["output_dir"]) if fresh.get("output_dir") else None
        has_checkpoint = output_path is not None and _latest_checkpoint(output_path) is not None
        if target is RunStatus.FAILED and decision_error is None:
            log_text = ""
            log_path = Path(fresh["log_path"]) if fresh.get("log_path") else None
            if log_path is not None and log_path.exists():
                log_text = log_path.read_text(encoding="utf-8", errors="replace")[-20000:]
            code_name, plain, _ = classify_failure(log_text, has_checkpoint=has_checkpoint)
            moved = _transition_run(
                job["id"],
                RunStatus.FAILED,
                expected,
                finished_at=finished,
                exit_code=code,
                error_code=code_name,
                error_plain=plain,
            )
        elif target is RunStatus.COMPLETED:
            try:
                adapter_fp = _adapter_fingerprint(Path(fresh["output_dir"]))
            except OSError:
                adapter_fp = ""
            moved = _transition_run(
                job["id"],
                RunStatus.COMPLETED,
                expected,
                finished_at=finished,
                exit_code=code,
                error_code=None,
                error_plain=None,
                adapter_fingerprint=adapter_fp or None,
            )
            if moved:
                # Disk hygiene: a completed run keeps only its last
                # checkpoint unless the user opted to keep them all.
                try:
                    keep_all = bool(get_settings().get("keep_all_checkpoints"))
                except Exception:  # noqa: BLE001 - pruning must never fail the run
                    keep_all = False
                try:
                    prune_checkpoints(Path(fresh["output_dir"]), keep_all=keep_all)
                except Exception:  # noqa: BLE001 - logged; run already completed honestly
                    logger.exception(
                        "checkpoint pruning failed",
                        extra={"extra": {"job_id": job["id"]}},
                    )
        elif target is RunStatus.FAILED:
            moved = _transition_run(
                job["id"],
                RunStatus.FAILED,
                expected,
                finished_at=finished,
                exit_code=code,
                error_code="incomplete_output",
                error_plain=(
                    "Training ended without a usable saved model. "
                    + _saved_progress_sentence(has_checkpoint)
                ),
            )
        else:
            moved = _transition_run(job["id"], target, expected, finished_at=finished, exit_code=code)
        if not moved:
            logger.warning(
                "run transition skipped (row already moved)",
                extra={"extra": {"job_id": job["id"], "exit_code": code}},
            )

    _worker = threading.Thread(target=watch, name="training-watch", daemon=True)
    _worker.start()


# Best-to-worst rank (must match TIERS order and machine_sense TIER_ORDER).
_TIER_RANK = {tier: rank for rank, tier in enumerate(TIERS)}


def _cap_tier(requested: str, measured: str) -> str:
    """Effective tier: a client may pick below its measured tier, never above."""
    return TIERS[max(_TIER_RANK[requested], _TIER_RANK[measured])]


def _measured_tier() -> str:
    """Measure this computer's tier server-side (Machine Sense via hardware).

    Fails closed: if the measurement cannot be produced or names an unknown
    tier, training does not start on the client's word alone.
    """
    try:
        payload = collect_hardware()
    except Exception as exc:  # noqa: BLE001 - reported as a plain blocker below
        raise JobError(
            "hardware_unknown",
            "We couldn't measure this computer right now. Open the computer check, then try training again.",
        ) from exc
    machine_sense = payload.get("machine_sense") if isinstance(payload, dict) else None
    tier = machine_sense.get("tier") if isinstance(machine_sense, dict) else None
    if not isinstance(tier, str) or tier not in _TIER_RANK:
        raise JobError(
            "hardware_unknown",
            "We couldn't measure this computer right now. Open the computer check, then try training again.",
        )
    return str(tier)


def start_job(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate, preflight and launch one training job in a subprocess."""
    # Free the evaluation model's GPU memory before a training run starts.
    try:
        from ..evaluation.compare import release_inference_worker

        release_inference_worker()
    except Exception:  # noqa: BLE001 - best effort; never block training
        pass
    repo_id = payload.get("repo_id")
    stem = validate_dataset_stem(payload.get("dataset_stem"))
    tier = payload.get("tier") or "low"
    if not isinstance(tier, str) or tier not in TIERS:
        raise JobError("invalid_settings", "Choose a preset for your computer level, then train.")
    if not isinstance(repo_id, str) or get_model(repo_id) is None:
        raise JobError("unknown_model", "That model is not in the approved list.")
    if stem is None:
        raise JobError("invalid_dataset", "Choose your examples first, then train.")
    overrides = payload.get("overrides") or {}
    if not isinstance(overrides, dict):
        raise JobError("invalid_settings", "Training settings are invalid.")
    sample_rows = _validate_sample_rows(payload.get("sample_rows"))
    goal = payload.get("goal")
    goal_label = goal if isinstance(goal, str) and goal in GOALS else None
    if goal is not None and goal_label is None:
        raise JobError("invalid_settings", "Choose a goal first, then train.")
    if goal_label is not None:
        # Guided goal preset underneath; explicit Advanced overrides win.
        overrides = {**goal_overrides(goal_label), **overrides}
    # Project binding (A3): explicit project_id wins, else the active project;
    # a project naming a different dataset refuses before anything starts.
    from ..projects.service import ProjectError as _ProjectError
    from ..projects.service import resolve_project_for_run

    try:
        project = resolve_project_for_run(payload.get("project_id"), stem)
    except _ProjectError as exc:
        raise JobError(exc.code, exc.message) from exc
    project_id = int(project["id"]) if project is not None else None
    # Never trust the client tier blindly: measure server-side and cap the
    # request at the measured tier. Choosing below the measured tier (gentler
    # settings on a strong machine) stays allowed.
    requested_tier = tier
    measured_tier = _measured_tier()
    tier = _cap_tier(requested_tier, measured_tier)
    if tier != requested_tier:
        logger.info(
            "training tier capped to measured hardware",
            extra={"extra": {"requested_tier": requested_tier, "measured_tier": measured_tier, "effective_tier": tier}},
        )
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
    job_id = _insert_starting_run(
        repo_id=repo_id,
        dataset_stem=stem,
        tier=tier,
        quantization_label=quant_label,
        preset=preset,
        dataset_fingerprint=json.dumps(dataset_fingerprints(stem, data_directory), sort_keys=True),
        project_id=project_id,
        sample_rows=sample_rows,
    )
    if project is not None and not project.get("dataset_stem"):
        # First run under a project names its dataset (D2); later imports and
        # starts are validated against it instead of silently re-pointing.
        try:
            from ..projects.service import set_dataset_stem

            set_dataset_stem(project_id, stem)
        except Exception:  # noqa: BLE001 - binding already stored on the run
            pass

    output_dir = runs_dir() / str(job_id) / "output"
    output_dir.mkdir(parents=True, exist_ok=True)

    job = get_job(job_id)
    assert job is not None
    model_dir = model_download.models_dir() / repo_id
    args = build_train_args(job, preset, model, model_dir, data_directory, None, sample_rows=sample_rows)
    _spawn(job, args)
    detailed = detailed_job(job_id)
    assert detailed is not None
    # Stored tier is already the effective (capped) tier; report how it was
    # derived so the UI can explain a cap instead of silently changing it.
    detailed["requested_tier"] = requested_tier
    detailed["measured_tier"] = measured_tier
    detailed["goal"] = goal_label
    return detailed


def request_stop(job_id: int, pause: bool) -> dict[str, Any]:
    """Ask the running job to stop gracefully via its stop file.

    The first request locks the intent (pause vs stop) by moving the row to
    STOPPING; a repeat with the same intent is idempotent, the opposite
    intent is rejected instead of silently flipping the outcome.
    """
    if isinstance(job_id, bool) or not isinstance(job_id, int):
        raise JobError("job_not_found", "We couldn't find that training run.")
    job = get_job(job_id)
    if job is None:
        raise JobError("job_not_found", "We couldn't find that training run.")
    if job["status"] == RunStatus.STOPPING.value:
        if bool(job.get("pause_requested")) == bool(pause):
            return detailed_job(job_id) or job
        raise JobError(
            "invalid_transition",
            "Training is already stopping. Wait for it to finish stopping, then continue or start again.",
        )
    if job["status"] not in {RunStatus.STARTING.value, RunStatus.RUNNING.value}:
        raise JobError("not_running", "That training is not running right now.")
    if not job.get("output_dir"):
        raise JobError("invalid_job_state", "That training run is incomplete. Restart the app and check Runs.")
    moved = _transition_run(
        job_id,
        RunStatus.STOPPING,
        (RunStatus.STARTING, RunStatus.RUNNING),
        pause_requested=1 if pause else 0,
    )
    if not moved:
        fresh = get_job(job_id)
        if (
            fresh is not None
            and fresh["status"] == RunStatus.STOPPING.value
            and bool(fresh.get("pause_requested")) == bool(pause)
        ):
            return detailed_job(job_id) or fresh
        raise JobError("not_running", "That training is not running right now.")
    stop_file = Path(job["output_dir"]).parent / "STOP"
    try:
        stop_file.write_text("stop\n", encoding="utf-8")
    except OSError as exc:
        raise JobError(
            "stop_failed",
            "We couldn't signal training to stop. Wait a moment and check Runs again.",
        ) from exc
    return detailed_job(job_id) or job


def resume_job(job_id: int) -> dict[str, Any]:
    """Restart a paused/stopped/interrupted/failed job from its last checkpoint."""
    if isinstance(job_id, bool) or not isinstance(job_id, int):
        raise JobError("job_not_found", "We couldn't find that training run.")
    job = get_job(job_id)
    if job is None:
        raise JobError("job_not_found", "We couldn't find that training run.")
    if RunStatus(job["status"]) not in RUN_RESUMABLE:
        raise JobError(
            "invalid_transition",
            "Only a paused, stopped, interrupted, or failed run can continue.",
        )
    try:
        preset = validate_stored_preset(job["preset"], str(job["tier"]))
    except ValueError as exc:
        raise JobError("invalid_settings", str(exc)) from exc
    model = get_model(job["repo_id"])
    if model is None:
        raise JobError("unknown_model", "That model is not in the approved list.")
    # Containment: resume writes job files and appends the log at the stored
    # paths, so they must live under a known runs root (legacy managed root
    # or current data_directory root) — never follow a tampered row outside.
    if not job.get("output_dir"):
        raise JobError("corrupt_run", "That training run is incomplete. Start a new run instead.")
    output_root = Path(job["output_dir"]).resolve()
    allowed_roots = [
        (resolve_data_dir() / "runs").resolve(),
        (runs_dir()).resolve(),
    ]
    if not any(output_root.is_relative_to(root) for root in allowed_roots):
        raise JobError("corrupt_run", "That training run's saved location is invalid. Start a new run instead.")
    log_path_raw = Path(job["log_path"]) if job.get("log_path") else None
    if log_path_raw is not None and not log_path_raw.resolve().is_relative_to(output_root.parent):
        raise JobError("corrupt_run", "That training run's saved location is invalid. Start a new run instead.")
    checkpoint = _latest_checkpoint(output_root)
    if checkpoint is None:
        raise JobError(
            "no_checkpoint",
            "Nothing was saved yet. Start training again from the beginning.",
        )
    try:
        checkpoint.resolve().relative_to(output_root)
    except (OSError, ValueError) as exc:
        raise JobError(
            "corrupt_run",
            "That training run's saved progress is invalid. Start a new run instead.",
        ) from exc
    current_fingerprints = dataset_fingerprints(job["dataset_stem"])
    stored_fingerprints: dict[str, Any] = {}
    if job.get("dataset_fingerprint"):
        try:
            stored_fingerprints = json.loads(str(job["dataset_fingerprint"]))
        except (TypeError, ValueError) as exc:
            raise JobError("dataset_changed", "Saved training settings are invalid. Start a new run instead.") from exc
    if stored_fingerprints and any(
        stored_fingerprints.get(split) and stored_fingerprints.get(split) != current_fingerprints.get(split)
        for split in ("train", "validation", "held_out")
    ):
        raise JobError(
            "dataset_changed",
            "Your examples changed since this run started. "
            "Start a new run so training and checking use the same examples.",
        )
    blockers = preflight(job["repo_id"], job["dataset_stem"], model, preset)
    # A paused job's own row is not active, so preflight's job check passes.
    if blockers:
        first = blockers[0]
        raise JobError(first["code"], first["message"], blockers)
    new_id = _insert_starting_run(
        repo_id=job["repo_id"],
        dataset_stem=job["dataset_stem"],
        tier=str(job["tier"]),
        quantization_label=str(job["quantization"]),
        preset=preset,
        dataset_fingerprint=json.dumps(current_fingerprints, sort_keys=True),
        resume_of=job_id,
        source_job_id=job_id,
        project_id=(
            int(job["project_id"])
            if isinstance(job.get("project_id"), int) and not isinstance(job.get("project_id"), bool)
            else None
        ),
        sample_rows=_sample_cap(job),
    )
    output_dir = Path(job["output_dir"])
    log_path = Path(job["log_path"])
    _update(new_id, output_dir=str(output_dir), log_path=str(log_path))
    new_job = get_job(new_id)
    assert new_job is not None
    model_dir = model_download.models_dir() / job["repo_id"]
    data_directory = Path(get_settings()["data_directory"])
    args = build_train_args(
        new_job, preset, model, model_dir, data_directory,
        str(checkpoint) if checkpoint else None, sample_rows=_sample_cap(job),
    )
    # Continue appending to the same log so history survives the restart.
    _spawn(new_job, args)
    detailed = detailed_job(new_id)
    assert detailed is not None
    return detailed
