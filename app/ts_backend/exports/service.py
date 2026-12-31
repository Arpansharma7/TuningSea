"""Export a completed run's adapter, or a merged standalone model.

Exports are persisted jobs with an explicit state machine:

    queued -> validating -> running -> verifying -> completed
                    |          |           |
                    +-> failed / cancelled--+

One export runs at a time (single worker). Work happens in a staging
directory beside the destination and is published with a rename only after
verification, so a destination is never partially written. Starts are
idempotent: the same idempotency key or an already-active export for the
same run+kind returns the existing record instead of starting duplicate
work, and an already-completed export is returned only while its
destination still verifies (complete and digest-matching); a deleted or
corrupt destination allows a fresh attempt while the old completed record
stays as history. A destination left valid by a crash between publish and
bookkeeping is adopted and registered on the next run.

The source adapter is fingerprinted at validate time (pinned on the run
row on first use) and re-verified after the copy/merge inputs are produced
and again just before publish; a source change mid-export, or a resumed
training run active on the same output directory, fails closed with
``adapter_changed`` and no destination.

Merged export preflight is fail-closed: insufficient RAM or disk records a
failed export explaining the exact shortfall and offering adapter export.
Adapter export is always offered for a valid adapter.
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
from datetime import UTC, datetime
from enum import StrEnum
from pathlib import Path
from typing import Any

from ..artifacts import (
    adapter_files,
    adapter_is_complete,
    directory_digest,
    merged_is_complete,
)
from ..models.catalog import get_model
from ..models.download import models_dir
from ..observability.logging import get_logger
from ..storage.db import connect, db_path, resolve_data_dir
from ..system.hardware import collect_ram
from ..system.settings import get_settings
from ..system.subprocess_env import RUNNER_BOOTSTRAP, runner_env, runner_paths
from ..training.jobs import RUN_ACTIVE, get_job, list_jobs

logger = get_logger("exports")


class ExportStatus(StrEnum):
    QUEUED = "queued"
    VALIDATING = "validating"
    RUNNING = "running"
    VERIFYING = "verifying"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


EXPORT_TRANSITIONS: dict[ExportStatus, set[ExportStatus]] = {
    ExportStatus.QUEUED: {ExportStatus.VALIDATING, ExportStatus.CANCELLED},
    ExportStatus.VALIDATING: {
        ExportStatus.RUNNING,
        ExportStatus.VERIFYING,
        ExportStatus.FAILED,
        ExportStatus.CANCELLED,
    },
    ExportStatus.RUNNING: {ExportStatus.VERIFYING, ExportStatus.FAILED, ExportStatus.CANCELLED},
    ExportStatus.VERIFYING: {ExportStatus.COMPLETED, ExportStatus.FAILED},
    ExportStatus.COMPLETED: set(),
    ExportStatus.FAILED: set(),
    ExportStatus.CANCELLED: set(),
}
EXPORT_ACTIVE = (
    ExportStatus.QUEUED,
    ExportStatus.VALIDATING,
    ExportStatus.RUNNING,
    ExportStatus.VERIFYING,
)
MERGE_BLOCKER_CODES = {"low_ram_for_merge", "low_disk_for_merge", "merge_blocked"}
_ADAPTER_CHANGED_MESSAGE = (
    "This trained model changed while exporting, so nothing incomplete was saved. "
    "Wait for any training using it to finish, then export again."
)
_WORKER_CLAIM_BACKOFF_SECONDS = 0.5
_WORKER_CLAIM_BACKOFF_MAX_SECONDS = 5.0
_IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")

_worker_lock = threading.Lock()
_worker: threading.Thread | None = None
_wake = threading.Event()
_cancel_ids: set[int] = set()
_active_procs: dict[int, subprocess.Popen] = {}


class ExportError(ValueError):
    """A plain-language export failure with a stable code."""

    def __init__(self, code: str, message: str, blockers: list[dict[str, str]] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.blockers = blockers or []


class _Cancelled(Exception):
    pass


class _ExportFailure(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _gb(value: int | float) -> str:
    return f"{value / 1024**3:.1f} GB"


def exports_dir() -> Path:
    return Path(get_settings()["data_directory"]) / "exports"


def _dest_for(run_id: int, kind: str) -> Path:
    return exports_dir() / f"run-{run_id}-{kind}"


def _adapter_runs_roots() -> tuple[Path, ...]:
    """Runs roots that may legitimately hold a completed run's adapter.

    Exports live under the settings ``data_directory``, but run outputs were
    historically written under the app-data root (``resolve_data_dir()``);
    both roots are accepted so older completed runs remain exportable.
    Anything outside both roots is rejected (traversal / tampered rows).
    """
    bases = [resolve_data_dir()]
    try:
        bases.append(Path(get_settings()["data_directory"]))
    except Exception:  # noqa: BLE001 - fall back to the legacy app-data root
        pass
    roots: list[Path] = []
    for base in bases:
        root = (base / "runs").resolve()
        if root not in roots:
            roots.append(root)
    return tuple(roots)


def _is_contained_adapter_dir(adapter_dir: Path) -> bool:
    try:
        resolved = adapter_dir.resolve()
    except (OSError, RuntimeError):
        return False
    return any(resolved.is_relative_to(root) for root in _adapter_runs_roots())


def _public(record: dict[str, Any]) -> dict[str, Any]:
    public = dict(record)
    public["offer_adapter_only"] = public.get("kind") == "merged" and (
        public.get("status") == ExportStatus.FAILED.value and public.get("error_code") in MERGE_BLOCKER_CODES
    )
    return public


def _get_record(export_id: int) -> dict[str, Any] | None:
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM exports WHERE id = ?", (export_id,)).fetchone()
    finally:
        conn.close()
    return _public(dict(row)) if row else None


def _transition(export_id: int, target: str, expected: tuple[str | ExportStatus, ...], **fields: Any) -> bool:
    target_status = ExportStatus(target)
    applicable = tuple(
        current
        for current in (ExportStatus(s) for s in expected)
        if target_status in EXPORT_TRANSITIONS[current]
    )
    if not applicable:
        raise ExportError(
            "invalid_transition",
            f"Export cannot move to {target_status.value} from the requested state.",
        )
    assignments = ", ".join(f"{k} = ?" for k in fields)
    set_clause = "status = ?" + (f", {assignments}" if assignments else "")
    placeholders = ", ".join("?" for _ in applicable)
    conn = connect()
    try:
        cursor = conn.execute(
            f"UPDATE exports SET {set_clause} WHERE id = ? AND status IN ({placeholders})",
            [target_status.value, *fields.values(), export_id, *[s.value for s in applicable]],
        )
        conn.commit()
        return int(cursor.rowcount or 0) == 1
    finally:
        conn.close()


def _register_artifact_and_complete(
    export_id: int,
    *,
    run_id: int,
    kind: str,
    dest: Path,
    size_bytes: int,
    sha256: str,
) -> bool:
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            "INSERT OR IGNORE INTO artifacts(run_id, kind, path, size_bytes, sha256, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (run_id, kind, str(dest), size_bytes, sha256, _now()),
        )
        cursor = conn.execute(
            "UPDATE exports SET status = 'completed', size_bytes = ?, sha256 = ?, finished_at = ?, "
            "error_code = NULL, error_plain = NULL WHERE id = ? AND status = 'verifying'",
            (size_bytes, sha256, _now(), export_id),
        )
        if int(cursor.rowcount or 0) != 1:
            conn.rollback()
            return False
        conn.commit()
        return True
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()


def _cleanup_staging(record: dict[str, Any]) -> None:
    staging = record.get("staging_path")
    if staging:
        shutil.rmtree(staging, ignore_errors=True)


def _fail(export_id: int, current: str, code: str, message: str) -> None:
    record = _get_record(export_id) or {}
    _cleanup_staging(record)
    moved = _transition(
        export_id,
        ExportStatus.FAILED,
        (ExportStatus(current),),
        error_code=code,
        error_plain=message,
        finished_at=_now(),
    )
    if moved:
        logger.info(
            "export failed",
            extra={"extra": {"export_id": export_id, "code": code}},
        )


def _source_adapter_digest(adapter_dir: Path) -> str:
    _, digest = directory_digest(adapter_dir, adapter_files(adapter_dir))
    return digest


def _active_run_on_output_dir(run_id: int, adapter_dir: Path) -> bool:
    """True when another (e.g. resumed) run is active on the same output_dir."""
    try:
        target = adapter_dir.resolve()
    except (OSError, RuntimeError):
        return False
    placeholders = ", ".join("?" for _ in RUN_ACTIVE)
    conn = connect()
    try:
        rows = conn.execute(
            f"SELECT output_dir FROM runs WHERE status IN ({placeholders}) AND id != ?",
            [*(s.value for s in RUN_ACTIVE), run_id],
        ).fetchall()
    finally:
        conn.close()
    for (output_dir,) in rows:
        if not output_dir:
            continue
        try:
            if Path(str(output_dir)).resolve() == target:
                return True
        except (OSError, RuntimeError):
            continue
    return False


def _checked_adapter_fingerprint(run: dict[str, Any], adapter_dir: Path) -> str:
    """Source digest at validate time, pinned on the run row on first use.

    Raises ``_ExportFailure(adapter_changed)`` when another run is active on
    the same output directory, when the source cannot be read, or when it no
    longer matches the fingerprint recorded for the completed run.
    """
    if _active_run_on_output_dir(int(run["id"]), adapter_dir):
        raise _ExportFailure("adapter_changed", _ADAPTER_CHANGED_MESSAGE)
    try:
        current = _source_adapter_digest(adapter_dir)
    except (OSError, ValueError) as exc:
        raise _ExportFailure("adapter_changed", _ADAPTER_CHANGED_MESSAGE) from exc
    stored = run.get("adapter_fingerprint")
    if stored:
        if str(stored) != current:
            raise _ExportFailure("adapter_changed", _ADAPTER_CHANGED_MESSAGE)
        return current
    conn = connect()
    try:
        conn.execute(
            "UPDATE runs SET adapter_fingerprint = ? WHERE id = ? AND adapter_fingerprint IS NULL",
            (current, int(run["id"])),
        )
        conn.commit()
    finally:
        conn.close()
    return current


def _assert_source_adapter_unchanged(run_id: int, adapter_dir: Path, expected: str) -> None:
    """Re-verify the source adapter still matches the validate-time digest."""
    if _active_run_on_output_dir(run_id, adapter_dir):
        raise _ExportFailure("adapter_changed", _ADAPTER_CHANGED_MESSAGE)
    try:
        current = _source_adapter_digest(adapter_dir)
    except (OSError, ValueError) as exc:
        raise _ExportFailure("adapter_changed", _ADAPTER_CHANGED_MESSAGE) from exc
    if current != expected:
        raise _ExportFailure("adapter_changed", _ADAPTER_CHANGED_MESSAGE)


def _validate_run_for_export(run_id: Any) -> tuple[dict[str, Any], dict[str, Any], Path]:
    if isinstance(run_id, bool) or not isinstance(run_id, int):
        raise ExportError("job_not_found", "We couldn't find that training run.")
    run = get_job(run_id)
    if run is None:
        raise ExportError("job_not_found", "We couldn't find that training run.")
    if run["status"] != "completed":
        raise ExportError(
            "not_completed",
            "This training run hasn't finished yet. Export is available after training completes.",
        )
    model = get_model(run["repo_id"])
    if model is None:
        raise ExportError("unknown_model", "That model is not in the approved list.")
    adapter_dir = Path(run["output_dir"]) if run.get("output_dir") else Path()
    if not _is_contained_adapter_dir(adapter_dir) or not adapter_is_complete(adapter_dir):
        raise ExportError(
            "missing_adapter",
            "The trained model files for this run are missing. Train again, then export.",
        )
    try:
        _checked_adapter_fingerprint(run, adapter_dir)
    except _ExportFailure as exc:
        raise ExportError(exc.code, exc.message) from exc
    return run, model, adapter_dir


def _completed_destination_verifies(record: dict[str, Any]) -> bool:
    """A completed export stands only while its destination still verifies.

    Verifies completeness for the kind and, when the record carries a
    digest, that the destination still hashes to it (size included). Rows
    without a recorded digest (legacy) verify on completeness alone.
    """
    dest_raw = record.get("dest_path")
    kind = str(record.get("kind") or "")
    if not dest_raw or kind not in ("adapter", "merged"):
        return False
    dest = Path(str(dest_raw))
    try:
        if not dest.is_dir():
            return False
        complete = adapter_is_complete(dest) if kind == "adapter" else merged_is_complete(dest)
        if not complete:
            return False
        recorded_sha = record.get("sha256")
        if not recorded_sha:
            return True
        files = adapter_files(dest) if kind == "adapter" else [p for p in dest.rglob("*") if p.is_file()]
        size, digest = directory_digest(dest, files)
    except (OSError, ValueError):
        return False
    if digest != str(recorded_sha):
        return False
    recorded_size = record.get("size_bytes")
    try:
        return recorded_size is None or int(recorded_size) == size
    except (TypeError, ValueError):
        return False


def _prior_completed_digest(run_id: int, kind: str, exclude_id: int) -> str | None:
    conn = connect()
    try:
        row = conn.execute(
            "SELECT sha256 FROM exports WHERE run_id = ? AND kind = ? AND status = 'completed' "
            "AND id != ? AND sha256 IS NOT NULL ORDER BY id DESC LIMIT 1",
            (run_id, kind, exclude_id),
        ).fetchone()
    finally:
        conn.close()
    return str(row[0]) if row else None


def _find_export_by_key(idempotency_key: str) -> dict[str, Any] | None:
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM exports WHERE idempotency_key = ?", (idempotency_key,)).fetchone()
    finally:
        conn.close()
    return _public(dict(row)) if row else None


def _find_active_export(run_id: int, kind: str) -> dict[str, Any] | None:
    placeholders = ", ".join("?" for _ in EXPORT_ACTIVE)
    conn = connect()
    try:
        row = conn.execute(
            f"SELECT * FROM exports WHERE run_id = ? AND kind = ? AND status IN ({placeholders}) "
            "ORDER BY id DESC LIMIT 1",
            [run_id, kind, *[s.value for s in EXPORT_ACTIVE]],
        ).fetchone()
    finally:
        conn.close()
    return _public(dict(row)) if row else None


def _find_latest_completed_export(run_id: int, kind: str) -> dict[str, Any] | None:
    conn = connect()
    try:
        row = conn.execute(
            "SELECT * FROM exports WHERE run_id = ? AND kind = ? AND status = 'completed' "
            "ORDER BY id DESC LIMIT 1",
            (run_id, kind),
        ).fetchone()
    finally:
        conn.close()
    return _public(dict(row)) if row else None


def start_export(run_id: Any, kind: Any, idempotency_key: Any) -> dict[str, Any]:
    """Create (or return the existing) export for a completed run."""
    if kind not in ("adapter", "merged"):
        raise ExportError("invalid_kind", "Choose adapter or merged export.")
    if not isinstance(idempotency_key, str) or not _IDEMPOTENCY_KEY_RE.fullmatch(idempotency_key):
        raise ExportError("invalid_idempotency_key", "This export request is missing its reference. Try again.")
    _run, _model, _adapter = _validate_run_for_export(run_id)
    run_id_int = int(run_id)
    kind_str = str(kind)
    dest = _dest_for(run_id_int, kind_str)

    # Single-flight: an idempotency-key replay or an active export returns
    # the existing record; a completed export returns only while its
    # destination still verifies. A deleted/corrupt destination falls
    # through to a fresh attempt (the completed row stays as history; the
    # partial unique index covers active statuses only). Destination
    # verification hashes files, so it runs outside the write transaction;
    # the transaction re-checks identity and aborts if a different
    # completed record appeared in between.
    export_id: int | None = None
    for _attempt in range(3):
        by_key = _find_export_by_key(idempotency_key)
        if by_key is not None:
            return by_key
        active = _find_active_export(run_id_int, kind_str)
        if active is not None:
            return active
        completed = _find_latest_completed_export(run_id_int, kind_str)
        if completed is not None and _completed_destination_verifies(completed):
            return completed
        conn = connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            raced_key = conn.execute(
                "SELECT id FROM exports WHERE idempotency_key = ?", (idempotency_key,)
            ).fetchone()
            if raced_key is not None:
                conn.commit()
                record = _get_record(int(raced_key[0]))
                assert record is not None
                return record
            active_placeholders = ", ".join("?" for _ in EXPORT_ACTIVE)
            raced_active = conn.execute(
                f"SELECT id FROM exports WHERE run_id = ? AND kind = ? "
                f"AND status IN ({active_placeholders}) ORDER BY id DESC LIMIT 1",
                [run_id_int, kind_str, *[s.value for s in EXPORT_ACTIVE]],
            ).fetchone()
            if raced_active is not None:
                conn.commit()
                record = _get_record(int(raced_active[0]))
                assert record is not None
                return record
            raced_completed = conn.execute(
                "SELECT id FROM exports WHERE run_id = ? AND kind = ? AND status = 'completed' "
                "ORDER BY id DESC LIMIT 1",
                (run_id_int, kind_str),
            ).fetchone()
            if raced_completed is not None and (
                completed is None or int(raced_completed[0]) != int(completed["id"])
            ):
                conn.rollback()
                continue
            run_project_id = _run.get("project_id")
            cursor = conn.execute(
                "INSERT INTO exports(run_id, kind, status, dest_path, staging_path, log_path, idempotency_key, "
                "created_at, project_id) VALUES (?, ?, 'queued', ?, '', '', ?, ?, ?)",
                (
                    run_id_int,
                    kind_str,
                    str(dest),
                    idempotency_key,
                    _now(),
                    run_project_id
                    if isinstance(run_project_id, int) and not isinstance(run_project_id, bool)
                    else None,
                ),
            )
            row_id = cursor.lastrowid
            if row_id is None:
                raise sqlite3.IntegrityError("export insert did not return an id")
            export_id = int(row_id)
            staging = exports_dir() / ".staging" / f"export-{export_id}"
            log_path = exports_dir() / "logs" / f"export-{export_id}.log"
            conn.execute(
                "UPDATE exports SET staging_path = ?, log_path = ? WHERE id = ?",
                (str(staging), str(log_path), export_id),
            )
            conn.commit()
            break
        except sqlite3.IntegrityError:
            logger.warning(
                "export insert lost a single-flight race; re-checking existing export",
                extra={"extra": {"run_id": run_id_int, "kind": kind_str, "stage": "insert_export"}},
            )
            if conn.in_transaction:
                conn.rollback()
            continue
        except BaseException:
            if conn.in_transaction:
                conn.rollback()
            raise
        finally:
            conn.close()
    if export_id is None:
        existing = (
            _find_export_by_key(idempotency_key)
            or _find_active_export(run_id_int, kind_str)
            or _find_latest_completed_export(run_id_int, kind_str)
        )
        if existing is not None:
            return existing
        raise ExportError("export_failed", "Export could not start. Try again.")
    ensure_worker()
    record = _get_record(export_id)
    assert record is not None
    return record


def get_export(export_id: Any) -> dict[str, Any] | None:
    if isinstance(export_id, bool) or not isinstance(export_id, int):
        return None
    return _get_record(export_id)


def list_exports(run_id: Any = None) -> list[dict[str, Any]]:
    conn = connect()
    try:
        if run_id is None:
            rows = conn.execute("SELECT * FROM exports ORDER BY id DESC LIMIT 200").fetchall()
        else:
            if isinstance(run_id, bool) or not isinstance(run_id, int):
                raise ExportError("job_not_found", "We couldn't find that training run.")
            rows = conn.execute(
                "SELECT * FROM exports WHERE run_id = ? ORDER BY id DESC", (run_id,)
            ).fetchall()
    finally:
        conn.close()
    return [_public(dict(row)) for row in rows]


def library_items(project_id: int | None = None) -> list[dict[str, Any]]:
    """Completed runs with a usable adapter, newest first (Library source).

    With ``project_id`` only that project's runs are returned (Guided Save,
    A10); without it behaviour is the global Advanced Library. Rows carry
    the project name when linked so Advanced screens can show it.
    """
    if project_id is not None and (isinstance(project_id, bool) or not isinstance(project_id, int)):
        raise ExportError("project_not_found", "We couldn't find that project.")
    project_names: dict[int, str] = {}
    conn = connect()
    try:
        try:
            project_names = {
                int(r[0]): str(r[1]) for r in conn.execute("SELECT id, name FROM projects").fetchall()
            }
        except Exception:  # noqa: BLE001 - pre-v5 database
            project_names = {}
    finally:
        conn.close()
    items: list[dict[str, Any]] = []
    for run in list_jobs(500, project_id=project_id):
        if run["status"] != "completed":
            continue
        adapter_dir = Path(run["output_dir"]) if run.get("output_dir") else Path()
        usable = False
        size = 0
        try:
            usable = adapter_is_complete(adapter_dir)
            if usable:
                size = sum(p.stat().st_size for p in adapter_files(adapter_dir))
        except OSError:
            usable = False
        model = get_model(run["repo_id"]) or {}
        items.append(
            {
                "run_id": run["id"],
                "repo_id": run["repo_id"],
                "display_name": model.get("display_name", run["repo_id"]),
                "license": model.get("license"),
                "template": model.get("template"),
                "dataset_stem": run["dataset_stem"],
                "project_id": run.get("project_id"),
                "project_name": (
                    project_names.get(int(run_project_id))
                    if isinstance((run_project_id := run.get("project_id")), int)
                    and not isinstance(run_project_id, bool)
                    else None
                ),
                "tier": run["tier"],
                "quantization": run["quantization"],
                "started_at": run.get("started_at"),
                "finished_at": run.get("finished_at"),
                "output_dir": run["output_dir"],
                "adapter": {"usable": usable, "size_bytes": size},
                "scores": _score_summaries(int(run["id"])),
                "exports": [e for e in list_exports(int(run["id"]))],
            }
        )
    return items


def _score_summaries(run_id: int) -> dict[str, Any]:
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT split, metrics_json FROM evaluation_scores WHERE run_id = ? AND status = 'succeeded'",
            (run_id,),
        ).fetchall()
    finally:
        conn.close()
    summaries: dict[str, Any] = {}
    for split, metrics_json in rows:
        try:
            metrics = json.loads(str(metrics_json))
        except (TypeError, ValueError):
            continue
        if isinstance(metrics, dict):
            summaries[split] = {
                "n": metrics.get("n"),
                "pass_rate": metrics.get("pass_rate"),
                "avg_f1": metrics.get("avg_f1"),
            }
    return summaries


def cancel_export(export_id: Any) -> dict[str, Any]:
    """Cancel a queued export, or signal a running one to stop."""
    if isinstance(export_id, bool) or not isinstance(export_id, int):
        raise ExportError("export_not_found", "We couldn't find that export.")
    record = _get_record(export_id)
    if record is None:
        raise ExportError("export_not_found", "We couldn't find that export.")
    status = str(record["status"])
    if status == ExportStatus.QUEUED.value:
        if _transition(
            export_id,
            ExportStatus.CANCELLED,
            (ExportStatus.QUEUED,),
            finished_at=_now(),
            error_code="cancelled",
            error_plain="Export cancelled before it started.",
        ):
            updated = _get_record(export_id)
            assert updated is not None
            return updated
        record = _get_record(export_id) or record
        status = str(record["status"])
    if status in {ExportStatus.VALIDATING.value, ExportStatus.RUNNING.value}:
        _cancel_ids.add(export_id)
        proc = _active_procs.get(export_id)
        if proc is not None:
            _terminate_tree(proc)
        updated = _get_record(export_id)
        assert updated is not None
        return updated
    raise ExportError(
        "invalid_transition",
        "This export can no longer be cancelled from its current state.",
    )


def reconcile_exports() -> int:
    """Startup: in-flight exports are interrupted; queued exports resume."""
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT id, staging_path FROM exports WHERE status IN ('validating', 'running', 'verifying')"
        ).fetchall()
    finally:
        conn.close()
    moved = 0
    for export_id, staging in rows:
        if staging:
            shutil.rmtree(staging, ignore_errors=True)
        if _transition(
            int(export_id),
            ExportStatus.FAILED,
            (ExportStatus.VALIDATING, ExportStatus.RUNNING, ExportStatus.VERIFYING),
            error_code="interrupted",
            error_plain="Export stopped unexpectedly (the app closed). Try the export again.",
            finished_at=_now(),
        ):
            moved += 1
    return moved


def _merge_blockers(model: dict[str, Any]) -> list[dict[str, str]]:
    weights = int(model.get("weights_bytes") or 0)
    required_ram = math.ceil(weights * 1.5) + 2 * 1024**3
    required_disk = weights + 2 * 1024**3
    ram_available = int(collect_ram()["available_bytes"])
    data_dir = Path(get_settings()["data_directory"])
    data_dir.mkdir(parents=True, exist_ok=True)
    disk_free = int(shutil.disk_usage(data_dir).free)
    blockers: list[dict[str, str]] = []
    if ram_available < required_ram:
        blockers.append(
            {
                "code": "low_ram_for_merge",
                "message": (
                    f"Merging needs about {_gb(required_ram)} free memory; {_gb(ram_available)} is free. "
                    "Close other apps, or export the adapter instead — it is much smaller and always available."
                ),
            }
        )
    if disk_free < required_disk:
        blockers.append(
            {
                "code": "low_disk_for_merge",
                "message": (
                    f"Merging needs about {_gb(required_disk)} free disk space; {_gb(disk_free)} is free. "
                    "Free up space, or export the adapter instead."
                ),
            }
        )
    return blockers


def _terminate_tree(proc: subprocess.Popen) -> None:
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                timeout=15,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        else:
            proc.terminate()
    except (OSError, subprocess.SubprocessError):
        try:
            proc.kill()
        except OSError:
            pass


MERGED_RUNNER_TEMPLATE = (
    """import json
import os
import sys
from pathlib import Path

"""
    + RUNNER_BOOTSTRAP
    + '''
from llamafactory.train.tuner import export_model

payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
export_model(payload["args"])
'''
)


def _run_merged_export(export_id: int, run: dict[str, Any], model: dict[str, Any], staging: Path) -> None:
    stage = resolve_data_dir() / "exports" / "runner" / f"export-{export_id}"
    stage.mkdir(parents=True, exist_ok=True)
    (stage / "runner.py").write_text(MERGED_RUNNER_TEMPLATE, encoding="utf-8")
    args = {
        "model_name_or_path": str(models_dir() / run["repo_id"]),
        "adapter_name_or_path": str(run["output_dir"]),
        "template": model["template"],
        "finetuning_type": "lora",
        "stage": "sft",
        "trust_remote_code": False,
        "export_dir": str(staging),
        "export_size": 5,
        "export_device": "cpu",
        "export_legacy_format": False,
    }
    payload_path = stage / "payload.json"
    payload_path.write_text(json.dumps({"args": args}), encoding="utf-8")
    record = _get_record(export_id)
    log_path = Path(record["log_path"]) if record and record.get("log_path") else stage / "export.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("ab") as log_handle:
        # Free the evaluation model's GPU memory before the export runner starts.
        try:
            from ..evaluation.compare import release_inference_worker

            release_inference_worker()
        except Exception:  # noqa: BLE001 - best effort; never block an export
            pass
        proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", str(stage / "runner.py"), str(payload_path)],
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            cwd=str(stage),
            env=runner_env(runner_paths()),
        )
        _active_procs[export_id] = proc
        try:
            while proc.poll() is None:
                if export_id in _cancel_ids:
                    _terminate_tree(proc)
                    break
                time.sleep(0.25)
            code = proc.wait()
        finally:
            _active_procs.pop(export_id, None)
    if export_id in _cancel_ids:
        raise _Cancelled()
    if code != 0:
        tail = ""
        try:
            tail = log_path.read_text(encoding="utf-8", errors="replace")[-20000:].lower()
        except OSError:
            pass
        if "no space left" in tail or "enospc" in tail:
            raise _ExportFailure(
                "low_disk_for_merge",
                "Merging ran out of disk space. Nothing incomplete was saved — "
                "export the adapter instead, or free up space and try again.",
            )
        if "out of memory" in tail or "outofmemoryerror" in tail or "memoryerror" in tail:
            raise _ExportFailure(
                "low_ram_for_merge",
                "Merging ran out of memory. Nothing incomplete was saved — "
                "export the adapter instead, or close other apps and try again.",
            )
        raise _ExportFailure(
            "merged_failed",
            "Merging failed. Nothing incomplete was saved — export the adapter instead, or try merging again.",
        )


def _copy_adapter(adapter_dir: Path, staging: Path, export_id: int) -> None:
    staging.mkdir(parents=True, exist_ok=True)
    for source in adapter_files(adapter_dir):
        if export_id in _cancel_ids:
            raise _Cancelled()
        shutil.copy2(source, staging / source.name)


def _database_ready() -> bool:
    """True when the exports table is reachable (i.e. initialize() has run)."""
    try:
        if not db_path().exists():
            return False
        conn = connect()
        try:
            conn.execute("SELECT id FROM exports LIMIT 0").fetchone()
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - probe only; the caller logs the deferral
        return False
    return True


def _ensure_worker() -> None:
    global _worker
    with _worker_lock:
        if _worker is not None and _worker.is_alive():
            return
        if not _database_ready():
            # Never start the worker against an uninitialized database;
            # a later ensure_worker() (after initialize()) will start it.
            logger.warning(
                "export worker not started because the database is not ready",
                extra={"extra": {"stage": "ensure_worker"}},
            )
            return
        worker = threading.Thread(target=_worker_loop, name="export-worker", daemon=True)
        try:
            worker.start()
        except Exception:  # noqa: BLE001 - a failed start must not wedge callers
            logger.exception(
                "export worker failed to start",
                extra={"extra": {"stage": "ensure_worker"}},
            )
            return
        _worker = worker
    _wake.set()


def ensure_worker() -> None:
    _ensure_worker()


def _claim_next() -> dict[str, Any] | None:
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT id FROM exports WHERE status = 'queued' ORDER BY id LIMIT 20"
        ).fetchall()
    finally:
        conn.close()
    for row in rows:
        export_id = int(row[0])
        if _transition(export_id, ExportStatus.VALIDATING, (ExportStatus.QUEUED,), started_at=_now()):
            # Do not start heavy export work while training/scoring owns the machine.
            if _compute_busy():
                _transition(export_id, ExportStatus.QUEUED, (ExportStatus.VALIDATING,), started_at=None)
                return None
            return _get_record(export_id)
    return None


def _compute_busy() -> bool:
    try:
        from ..evaluation.compare import inference_busy
    except Exception:  # noqa: BLE001 - inference lock is advisory across modules
        def inference_busy() -> bool:  # type: ignore[no-redef]
            return False
    if inference_busy():
        return True
    conn = connect()
    try:
        placeholders = ", ".join("?" for _ in ("starting", "running", "stopping"))
        active_runs = conn.execute(
            f"SELECT COUNT(*) FROM runs WHERE status IN ({placeholders})",
            ("starting", "running", "stopping"),
        ).fetchone()[0]
        active_scores = conn.execute(
            "SELECT COUNT(*) FROM evaluation_scores WHERE status = 'running'"
        ).fetchone()[0]
    finally:
        conn.close()
    return bool(active_runs or active_scores)


def _worker_step() -> str:
    """One claim/process cycle: ``idle``, ``processed``, or ``claim_failed``.

    Claim (and crash-cleanup) errors are logged with structured context and
    swallowed so the worker thread can never die permanently on a transient
    database error; the loop applies backoff to ``claim_failed`` outcomes.
    """
    try:
        record = _claim_next()
    except Exception:  # noqa: BLE001 - worker must survive transient DB errors
        logger.exception(
            "export worker failed to claim next export",
            extra={"extra": {"stage": "claim_next"}},
        )
        return "claim_failed"
    if record is None:
        return "idle"
    export_id = int(record["id"])
    try:
        _process(record)
    except Exception:  # noqa: BLE001 - worker must survive one bad export
        logger.exception("export worker crashed", extra={"extra": {"export_id": export_id}})
        try:
            current = _get_record(export_id)
            if current and current["status"] in {
                ExportStatus.VALIDATING.value,
                ExportStatus.RUNNING.value,
                ExportStatus.VERIFYING.value,
            }:
                _fail(
                    export_id,
                    str(current["status"]),
                    "export_failed",
                    "Export failed unexpectedly. Nothing incomplete was saved — try again.",
                )
        except Exception:  # noqa: BLE001 - cleanup failure must not kill the worker either
            logger.exception(
                "export worker failed to mark crashed export",
                extra={"extra": {"export_id": export_id, "stage": "crash_cleanup"}},
            )
    finally:
        _cancel_ids.discard(export_id)
    return "processed"


def _worker_loop() -> None:
    backoff = _WORKER_CLAIM_BACKOFF_SECONDS
    while True:
        try:
            outcome = _worker_step()
        except Exception:  # noqa: BLE001 - last-resort guard; the step guards claim/process
            logger.exception(
                "export worker step crashed",
                extra={"extra": {"stage": "worker_step"}},
            )
            outcome = "claim_failed"
        if outcome == "claim_failed":
            _wake.wait(backoff)
            _wake.clear()
            backoff = min(backoff * 2, _WORKER_CLAIM_BACKOFF_MAX_SECONDS)
            continue
        backoff = _WORKER_CLAIM_BACKOFF_SECONDS
        if outcome == "idle":
            _wake.wait(0.5)
            _wake.clear()


def _assert_adoptable_destination_digest(
    kind: str,
    digest: str,
    expected_fingerprint: str,
    run_id: int,
    export_id: int,
    message: str,
) -> None:
    """Adoption requires the destination to be the model we would publish.

    For adapter exports the destination digest must equal the validated
    source fingerprint; for either kind it must equal the digest of a prior
    completed export for the same run+kind when one exists (a destination
    published by a crashed attempt has no prior record and adopts on
    completeness alone). Anything else is a conflict — never adopted,
    never overwritten.
    """
    if kind == "adapter" and digest != expected_fingerprint:
        raise _ExportFailure("destination_conflict", message)
    prior_digest = _prior_completed_digest(run_id, kind, export_id)
    if prior_digest is not None and digest != prior_digest:
        raise _ExportFailure("destination_conflict", message)


def _process(record: dict[str, Any]) -> None:
    export_id = int(record["id"])
    kind = str(record["kind"])
    run_id = int(record["run_id"])
    dest = Path(record["dest_path"])
    staging = (
        Path(record["staging_path"])
        if record.get("staging_path")
        else exports_dir() / ".staging" / f"export-{export_id}"
    )
    current = ExportStatus.VALIDATING

    try:
        run = get_job(run_id)
        if run is None:
            raise _ExportFailure("job_not_found", "We couldn't find that training run.")
        if run["status"] != "completed":
            raise _ExportFailure(
                "not_completed",
                "This training run hasn't finished yet. Export is available after training completes.",
            )
        model = get_model(run["repo_id"])
        if model is None:
            raise _ExportFailure("unknown_model", "That model is not in the approved list.")
        adapter_dir = Path(run["output_dir"])
        if not _is_contained_adapter_dir(adapter_dir) or not adapter_is_complete(adapter_dir):
            raise _ExportFailure(
                "missing_adapter",
                "The trained model files for this run are missing. Train again, then export.",
            )
        expected_fingerprint = _checked_adapter_fingerprint(run, adapter_dir)

        if dest.exists():
            valid = adapter_is_complete(dest) if kind == "adapter" else merged_is_complete(dest)
            if not valid:
                raise _ExportFailure(
                    "destination_conflict",
                    "A file already exists at the export destination and is not a complete exported model. "
                    "Move it aside, then export again — we never overwrite your files.",
                )
            files = adapter_files(dest) if kind == "adapter" else [p for p in dest.rglob("*") if p.is_file()]
            size, digest = directory_digest(dest, files)
            _assert_adoptable_destination_digest(
                kind,
                digest,
                expected_fingerprint,
                run_id,
                export_id,
                "A file already exists at the export destination and is not a complete exported model. "
                "Move it aside, then export again — we never overwrite your files.",
            )
            if not _transition(export_id, ExportStatus.VERIFYING, (current,)):
                return
            current = ExportStatus.VERIFYING
            _register_artifact_and_complete(
                export_id, run_id=run_id, kind=kind, dest=dest, size_bytes=size, sha256=digest
            )
            return

        if kind == "merged":
            blockers = _merge_blockers(model)
            if blockers:
                message = " ".join(b["message"] for b in blockers)
                raise _ExportFailure("merge_blocked", message)
        else:
            source_size = sum(p.stat().st_size for p in adapter_files(adapter_dir))
            data_dir = Path(get_settings()["data_directory"])
            data_dir.mkdir(parents=True, exist_ok=True)
            if int(shutil.disk_usage(data_dir).free) < source_size + 512 * 1024**2:
                raise _ExportFailure(
                    "low_disk",
                    "Not enough free disk space for the adapter copy. Free up space, then export again.",
                )

        if export_id in _cancel_ids:
            raise _Cancelled()
        if not _transition(export_id, ExportStatus.RUNNING, (current,)):
            return
        current = ExportStatus.RUNNING

        if staging.exists():
            shutil.rmtree(staging)
        if kind == "adapter":
            _copy_adapter(adapter_dir, staging, export_id)
        else:
            _run_merged_export(export_id, run, model, staging)

        if export_id in _cancel_ids:
            raise _Cancelled()
        _assert_source_adapter_unchanged(run_id, adapter_dir, expected_fingerprint)
        if not _transition(export_id, ExportStatus.VERIFYING, (current,)):
            return
        current = ExportStatus.VERIFYING

        valid = adapter_is_complete(staging) if kind == "adapter" else merged_is_complete(staging)
        if not valid:
            raise _ExportFailure(
                "incomplete_output",
                "Export did not produce a complete model. Nothing incomplete was saved — try again.",
            )
        files = adapter_files(staging) if kind == "adapter" else [p for p in staging.rglob("*") if p.is_file()]
        size, digest = directory_digest(staging, files)
        if kind == "adapter" and digest != expected_fingerprint:
            # Torn copy (source changed while copying) — fail closed.
            raise _ExportFailure("adapter_changed", _ADAPTER_CHANGED_MESSAGE)

        if dest.exists():
            valid_existing = adapter_is_complete(dest) if kind == "adapter" else merged_is_complete(dest)
            if not valid_existing:
                raise _ExportFailure(
                    "destination_conflict",
                    "A file appeared at the export destination and is not a complete exported model. "
                    "Move it aside, then export again.",
                )
            existing_files = adapter_files(dest) if kind == "adapter" else [p for p in dest.rglob("*") if p.is_file()]
            size, digest = directory_digest(dest, existing_files)
            _assert_adoptable_destination_digest(
                kind,
                digest,
                expected_fingerprint,
                run_id,
                export_id,
                "A file appeared at the export destination and is not a complete exported model. "
                "Move it aside, then export again.",
            )
            shutil.rmtree(staging, ignore_errors=True)
            _register_artifact_and_complete(
                export_id, run_id=run_id, kind=kind, dest=dest, size_bytes=size, sha256=digest
            )
            return

        _assert_source_adapter_unchanged(run_id, adapter_dir, expected_fingerprint)
        staging.rename(dest)
        if not _register_artifact_and_complete(
            export_id, run_id=run_id, kind=kind, dest=dest, size_bytes=size, sha256=digest
        ):
            logger.error(
                "export published but completion transition lost",
                extra={"extra": {"export_id": export_id, "dest": str(dest)}},
            )
    except _Cancelled:
        _cleanup_staging(record)
        _transition(
            export_id,
            ExportStatus.CANCELLED,
            (current,),
            finished_at=_now(),
            error_code="cancelled",
            error_plain="Export cancelled. Nothing incomplete was saved.",
        )
    except _ExportFailure as exc:
        _fail(export_id, current.value, exc.code, exc.message)
