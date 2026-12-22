"""Real projects: create/list/get/rename/archive/delete (schema v5).

A project is a named workspace (goal + one dataset). Runs and exports carry
a nullable ``project_id``; ``projects.dataset_stem`` names its one dataset.
Names/goals are user text: they are returned to the owner’s UI but never
written to logs or diagnostics bundles (counts only there, A6).

Delete safety mirrors ``system.storage_ops``: fail-closed containment checks
against the known runs/exports roots, active work refuses, files are removed
before rows. The ``files`` mode reports partial failures exactly (A9):
rows for removed items are deleted, rows for what remains are kept.
"""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..artifacts import contained_run_path
from ..datasets.import_data import validate_dataset_stem
from ..observability.logging import get_logger
from ..storage.db import connect
from ..system import storage_ops
from ..system.settings import get_settings, update_settings
from ..training.presets import GOALS
from .names import (
    dedupe_project_name,
    normalize_name_key,
    sanitize_project_name,
    validate_project_name,
)

logger = get_logger("projects")

RUN_ACTIVE = ("starting", "running", "stopping")
EXPORT_ACTIVE = ("queued", "validating", "running", "verifying")


class ProjectError(ValueError):
    """A plain-language project failure with a stable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _require_id(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ProjectError("project_not_found", "We couldn't find that project.")
    return value


def _validate_goal(raw: Any) -> str:
    if raw is None or raw == "":
        return ""
    if not isinstance(raw, str) or raw not in GOALS:
        raise ProjectError("invalid_goal", "Choose a goal first, then try again.")
    return raw


def _validate_stem(raw: Any) -> str | None:
    if raw is None:
        return None
    stem = validate_dataset_stem(raw)
    if stem is None:
        raise ProjectError("invalid_dataset_stem", "That data name can't be used. Choose the data again.")
    return stem


def _public(row: Any) -> dict[str, Any]:
    record = dict(row)
    record["archived"] = bool(record.get("archived"))
    return record


def _fetch(conn: sqlite3.Connection, project_id: int) -> dict[str, Any]:
    row = conn.execute("SELECT * FROM projects WHERE id = ?", (project_id,)).fetchone()
    if row is None:
        raise ProjectError("project_not_found", "We couldn't find that project.")
    return _public(row)


def _name_taken(conn: sqlite3.Connection, display: str, *, exclude_id: int | None = None) -> bool:
    key = normalize_name_key(display)
    rows = conn.execute("SELECT id, name FROM projects").fetchall()
    return any(
        int(row["id"]) != exclude_id and normalize_name_key(str(row["name"])) == key for row in rows
    )


def get_project(project_id: Any) -> dict[str, Any]:
    pid = _require_id(project_id)
    conn = connect()
    try:
        return _fetch(conn, pid)
    finally:
        conn.close()


def create_project(name: Any, goal: Any = "", dataset_stem: Any = None) -> dict[str, Any]:
    display, error = validate_project_name(name)
    if error or display is None:
        raise ProjectError("invalid_name", error or "Give the project a name, then try again.")
    goal_value = _validate_goal(goal)
    stem = _validate_stem(dataset_stem)
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            if _name_taken(conn, display):
                raise ProjectError("name_taken", "A project with that name already exists. Choose a different name.")
            now = _now()
            cursor = conn.execute(
                "INSERT INTO projects(name, goal, dataset_stem, created_at, updated_at, archived) "
                "VALUES (?, ?, ?, ?, ?, 0)",
                (display, goal_value, stem, now, now),
            )
            row_id = cursor.lastrowid
            if row_id is None:
                raise ProjectError("create_failed", "The project could not be created. Try again.")
            project_id = int(row_id)
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        return _fetch(conn, project_id)
    finally:
        conn.close()


def auto_create_project_for_dataset(stem: str) -> dict[str, Any]:
    """Create + activate a project named (deduped) from a dataset stem (A2)."""
    base = sanitize_project_name(stem)
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            taken = {normalize_name_key(str(r[0])) for r in conn.execute("SELECT name FROM projects").fetchall()}
            name = dedupe_project_name(base, taken)
            now = _now()
            cursor = conn.execute(
                "INSERT INTO projects(name, goal, dataset_stem, created_at, updated_at, archived) "
                "VALUES (?, '', ?, ?, ?, 0)",
                (name, stem, now, now),
            )
            row_id = cursor.lastrowid
            if row_id is None:
                raise ProjectError("create_failed", "The project could not be created. Try again.")
            project_id = int(row_id)
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()
    update_settings({"active_project_id": project_id})
    return get_project(project_id)


def rename_project(project_id: Any, name: Any) -> dict[str, Any]:
    pid = _require_id(project_id)
    display, error = validate_project_name(name)
    if error or display is None:
        raise ProjectError("invalid_name", error or "Give the project a name, then try again.")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            _fetch(conn, pid)
            if _name_taken(conn, display, exclude_id=pid):
                raise ProjectError("name_taken", "A project with that name already exists. Choose a different name.")
            conn.execute("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?", (display, _now(), pid))
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        return _fetch(conn, pid)
    finally:
        conn.close()


def set_dataset_stem(project_id: Any, stem_raw: Any) -> dict[str, Any]:
    pid = _require_id(project_id)
    stem = _validate_stem(stem_raw)
    if stem is None:
        raise ProjectError("invalid_dataset_stem", "Choose the data first, then try again.")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            _fetch(conn, pid)
            conn.execute(
                "UPDATE projects SET dataset_stem = ?, updated_at = ? WHERE id = ?", (stem, _now(), pid)
            )
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        return _fetch(conn, pid)
    finally:
        conn.close()


def _clear_active_in_transaction(conn: sqlite3.Connection, project_id: int) -> None:
    conn.execute(
        "DELETE FROM settings WHERE key = 'active_project_id' AND value = ?", (str(project_id),)
    )


def set_archived(project_id: Any, archived: Any) -> dict[str, Any]:
    pid = _require_id(project_id)
    if not isinstance(archived, bool):
        raise ProjectError("invalid_archive", "Tell us whether to archive the project, then try again.")
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            _fetch(conn, pid)
            conn.execute(
                "UPDATE projects SET archived = ?, updated_at = ? WHERE id = ?",
                (1 if archived else 0, _now(), pid),
            )
            if archived:
                _clear_active_in_transaction(conn, pid)
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
        return _fetch(conn, pid)
    finally:
        conn.close()


def set_active_project(project_id: Any) -> dict[str, Any] | None:
    if project_id is None:
        update_settings({"active_project_id": None})
        return None
    project = get_project(project_id)
    if project["archived"]:
        raise ProjectError("project_archived", "That project is archived. Unarchive it first.")
    update_settings({"active_project_id": project["id"]})
    return project


def get_active_project_id() -> int | None:
    value = get_settings().get("active_project_id")
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def get_active_project() -> dict[str, Any] | None:
    pid = get_active_project_id()
    if pid is None:
        return None
    try:
        project = get_project(pid)
    except ProjectError:
        return None
    return None if project["archived"] else project


def resolve_project_for_run(explicit: Any, dataset_stem: str) -> dict[str, Any] | None:
    """Pick the project a new run belongs to and validate its dataset (A3).

    An explicit ``project_id`` wins over the active project; either way a
    project that already names a different dataset refuses the run with a
    plain message — never a silent re-pointing.
    """
    if explicit is not None:
        project = get_project(explicit)
        if project["archived"]:
            raise ProjectError("project_archived", "That project is archived. Unarchive it first.")
    else:
        project = get_active_project()
    if project is not None:
        current = project.get("dataset_stem")
        if current and dataset_stem != current:
            raise ProjectError(
                "project_dataset_mismatch",
                f"This project uses {current}. Pick that data or switch project.",
            )
    return project


def apply_imported_dataset(stem_raw: Any) -> dict[str, Any]:
    """Bind a freshly imported dataset to the active project (A1/A2).

    No active project → auto-create one named from the file (deduped) and
    activate it. Active project with runs on a different dataset → report a
    conflict and change nothing (the UI asks new-vs-replace). Empty active
    project → set its dataset silently.
    """
    stem = validate_dataset_stem(stem_raw)
    if stem is None:
        raise ProjectError("invalid_dataset_stem", "That data name can't be used. Choose the data again.")
    active = get_active_project()
    if active is None:
        created = auto_create_project_for_dataset(stem)
        return {"action": "created", "project": created, "conflict": None}
    conn = connect()
    try:
        row = conn.execute(
            "SELECT dataset_stem FROM runs WHERE project_id = ? ORDER BY started_at DESC, id DESC LIMIT 1",
            (active["id"],),
        ).fetchone()
        run_count = int(
            conn.execute("SELECT COUNT(*) FROM runs WHERE project_id = ?", (active["id"],)).fetchone()[0]
        )
    finally:
        conn.close()
    current = active.get("dataset_stem") or (str(row[0]) if row is not None else None)
    if run_count > 0 and current and stem != current:
        return {
            "action": "conflict",
            "project": active,
            "conflict": {
                "project_id": active["id"],
                "existing_dataset_stem": current,
                "imported_stem": stem,
            },
        }
    if active.get("dataset_stem") != stem:
        active = set_dataset_stem(active["id"], stem)
    return {"action": "set", "project": active, "conflict": None}


# --------------------------------------------------------------------------- #
# summaries / detail (enriched like the old derived projects_summary)
# --------------------------------------------------------------------------- #

def _best_by_rate(candidates: list[tuple[float, str, int]]) -> tuple[float, str, int] | None:
    return max(candidates, key=lambda item: (item[0], item[1], item[2])) if candidates else None


def project_summaries(*, archived: str = "0") -> list[dict[str, Any]]:
    """Real projects with run-derived summary fields (old derived shape + id/name/goal)."""
    if archived not in {"0", "1", "all"}:
        raise ProjectError("invalid_filter", "Those project filters are invalid. Try again.")
    from ..history.service import _validation_rates  # lazy: history imports this module lazily too

    conn = connect()
    try:
        if archived == "all":
            rows = conn.execute("SELECT * FROM projects ORDER BY id").fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM projects WHERE archived = ? ORDER BY id", (1 if archived == "1" else 0,)
            ).fetchall()
        project_rows = [_public(row) for row in rows]
        run_rows = conn.execute(
            "SELECT id, project_id, repo_id, dataset_stem, status, started_at FROM runs "
            "ORDER BY started_at DESC, id DESC"
        ).fetchall()
        rates = _validation_rates(conn)
        export_counts = {
            int(r[0]): int(r[1])
            for r in conn.execute(
                "SELECT project_id, COUNT(*) FROM exports WHERE project_id IS NOT NULL GROUP BY project_id"
            ).fetchall()
        }
    finally:
        conn.close()

    by_project: dict[int, list[Any]] = {}
    for row in run_rows:
        if row["project_id"] is not None:
            by_project.setdefault(int(row["project_id"]), []).append(row)

    summaries: list[dict[str, Any]] = []
    for project in project_rows:
        pid = int(project["id"])
        runs = by_project.get(pid, [])
        statuses: dict[str, int] = {}
        models: set[str] = set()
        candidates: list[tuple[float, str, int]] = []
        for row in runs:  # already latest-first
            statuses[str(row["status"])] = int(statuses.get(str(row["status"]), 0)) + 1
            models.add(str(row["repo_id"]))
            rate = rates.get(int(row["id"]))
            if rate is not None:
                candidates.append((rate, str(row["started_at"] or ""), int(row["id"])))
        latest = runs[0] if runs else None
        best = _best_by_rate(candidates)
        summaries.append(
            {
                **project,
                "dataset_stem": project.get("dataset_stem") or (str(latest["dataset_stem"]) if latest else None),
                "run_count": len(runs),
                "statuses": {k: statuses[k] for k in sorted(statuses)},
                "latest_run_id": int(latest["id"]) if latest else None,
                "latest_status": str(latest["status"]) if latest else None,
                "best_validation_pass_rate": best[0] if best else None,
                "best_validation_run_id": best[2] if best else None,
                "models": sorted(models),
                "export_count": export_counts.get(pid, 0),
                "_latest_started": str(latest["started_at"] or "") if latest else "",
            }
        )
    summaries.sort(key=lambda s: (s["_latest_started"], str(s.get("updated_at") or "")), reverse=True)
    for summary in summaries:
        summary.pop("_latest_started", None)
    return summaries


def list_projects(*, archived: str = "0") -> dict[str, Any]:
    return {"projects": project_summaries(archived=archived), "active_project_id": get_active_project_id()}


# --------------------------------------------------------------------------- #
# delete preview + delete (CTL-PROJ-03, A9)
# --------------------------------------------------------------------------- #

def _collect_delete_plan(project_id: int) -> dict[str, Any]:
    conn = connect()
    try:
        _fetch(conn, project_id)
        runs = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM runs WHERE project_id = ? ORDER BY id", (project_id,)
            ).fetchall()
        ]
        run_ids = [int(r["id"]) for r in runs]
        if run_ids:
            placeholders = ", ".join("?" for _ in run_ids)
            exports = [
                dict(r)
                for r in conn.execute(
                    f"SELECT * FROM exports WHERE project_id = ? OR run_id IN ({placeholders}) ORDER BY id",
                    [project_id, *run_ids],
                ).fetchall()
            ]
        else:
            exports = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM exports WHERE project_id = ? ORDER BY id", (project_id,)
                ).fetchall()
            ]
        output_owners: dict[str, list[int]] = {}
        for row in conn.execute("SELECT id, output_dir, project_id FROM runs").fetchall():
            if row["output_dir"]:
                output_owners.setdefault(str(row["output_dir"]), []).append(int(row["id"]))
    finally:
        conn.close()

    roots = storage_ops._roots()  # noqa: SLF001 - same storage-safety machinery
    runs_roots = [storage_ops._resolved(root / "runs") for root in roots]  # noqa: SLF001
    exports_root = storage_ops._resolved(Path(str(get_settings()["data_directory"])) / "exports")  # noqa: SLF001

    unsafe = 0
    checkpoint_bytes = 0
    adapter_bytes = 0
    job_bytes_total = 0
    shared_count = 0
    active_run = any(str(r["status"]) in RUN_ACTIVE for r in runs)
    run_plans: list[dict[str, Any]] = []
    exports_by_run: dict[int, list[dict[str, Any]]] = {}
    for export in exports:
        exports_by_run.setdefault(int(export["run_id"]), []).append(export)

    for run in runs:
        run_id = int(run["id"])
        output_raw = str(run.get("output_dir") or "")
        job_dir: Path | None = None
        if output_raw:
            contained = contained_run_path(output_raw)
            candidate = Path(output_raw).parent
            try:
                resolved_job = storage_ops._require_inside(candidate, runs_roots, "corrupt", "unsafe")  # noqa: SLF001
            except storage_ops.StorageError:
                resolved_job = None
            log_raw = str(run.get("log_path") or "")
            log_ok = bool(
                log_raw and resolved_job is not None and storage_ops._inside(Path(log_raw), resolved_job)  # noqa: SLF001
            )
            if resolved_job is None or contained is None or resolved_job.parent not in runs_roots or not log_ok:
                unsafe += 1
            else:
                job_dir = resolved_job
                checkpoint_bytes += storage_ops._checkpoint_bytes(contained)  # noqa: SLF001
                adapter_bytes += storage_ops._adapter_bytes(contained)  # noqa: SLF001
        else:
            unsafe += 1
        owners = output_owners.get(output_raw, [])
        shared = bool(output_raw) and len(owners) > 1
        if shared:
            shared_count += 1
        elif job_dir is not None and job_dir.exists():
            job_bytes_total += storage_ops.dir_bytes(job_dir)  # noqa: SLF001
        run_plans.append({"run_id": run_id, "job_dir": job_dir, "shared": shared, "row": run})

    export_bytes = 0
    export_plans: dict[int, list[Path]] = {}
    for export in exports:
        paths: list[Path] = []
        for key in ("dest_path", "staging_path", "log_path"):
            raw = str(export.get(key) or "")
            if not raw:
                continue
            if not storage_ops._inside(Path(raw), exports_root):  # noqa: SLF001
                unsafe += 1
                continue
            paths.append(Path(raw))
        export_plans[int(export["id"])] = paths
        for path in paths:
            if path.exists():
                export_bytes += storage_ops.dir_bytes(path)
    active_export = any(str(e["status"]) in EXPORT_ACTIVE for e in exports)

    preview = {
        "run_count": len(runs),
        "export_count": len(exports),
        "checkpoint_bytes": checkpoint_bytes,
        "adapter_bytes": adapter_bytes,
        "export_bytes": export_bytes,
        "total_bytes": job_bytes_total + export_bytes,
        "active_run": active_run,
        "active_export": active_export,
        "unsafe_paths": unsafe,
        "shared_output_dirs": shared_count,
    }
    return {"preview": preview, "run_plans": run_plans, "exports": exports,
            "exports_by_run": exports_by_run, "export_plans": export_plans, "exports_root": exports_root}


def project_detail(project_id: Any) -> dict[str, Any]:
    pid = _require_id(project_id)
    project = get_project(pid)
    plan = _collect_delete_plan(pid)
    summary = next((s for s in project_summaries(archived="all") if s["id"] == pid), None)
    from ..history.service import run_history  # lazy, avoids a cycle at import time

    runs = run_history(limit=200, offset=0, project_id=pid)["items"]
    exports = plan["exports"]
    steps = {
        "has_dataset": bool(project.get("dataset_stem") or runs),
        "dataset_stem": project.get("dataset_stem") or (runs[0].get("dataset_stem") if runs else None),
        "has_model": bool(summary and summary["models"]),
        "models": summary["models"] if summary else [],
        "has_completed_run": any(str(r.get("status")) == "completed" for r in runs),
        "latest_status": summary["latest_status"] if summary else None,
    }
    return {
        **project,
        "run_count": summary["run_count"] if summary else 0,
        "statuses": summary["statuses"] if summary else {},
        "latest_run_id": summary["latest_run_id"] if summary else None,
        "latest_status": summary["latest_status"] if summary else None,
        "best_validation_pass_rate": summary["best_validation_pass_rate"] if summary else None,
        "best_validation_run_id": summary["best_validation_run_id"] if summary else None,
        "models": summary["models"] if summary else [],
        "export_count": len(exports),
        "steps": steps,
        "runs": runs,
        "exports": exports,
        "delete_preview": plan["preview"],
    }


def delete_project(project_id: Any, mode: Any) -> dict[str, Any]:
    pid = _require_id(project_id)
    if mode not in {"list_only", "files"}:
        raise ProjectError("invalid_mode", "Choose what to remove, then try again.")
    plan = _collect_delete_plan(pid)  # raises project_not_found when absent
    preview: dict[str, Any] = plan["preview"]
    if preview["active_run"] or preview["active_export"]:
        if preview["active_run"]:
            message = "A training run in this project is still going. Stop it first, then delete the project."
        else:
            message = "An export in this project is still going. Cancel it first, then delete the project."
        raise ProjectError("project_active", message)

    if mode == "list_only":
        conn = connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            try:
                # Explicit nulls (A7): do not rely on ON DELETE SET NULL alone.
                conn.execute("UPDATE runs SET project_id = NULL WHERE project_id = ?", (pid,))
                conn.execute("UPDATE exports SET project_id = NULL WHERE project_id = ?", (pid,))
                _clear_active_in_transaction(conn, pid)
                conn.execute("DELETE FROM projects WHERE id = ?", (pid,))
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
        finally:
            conn.close()
        logger.info("project removed from list", extra={"extra": {"project_id": pid, "mode": mode}})
        return {"deleted": True, "partial": False, "mode": mode, "project_id": pid,
                "freed_bytes": 0, "removed_run_ids": [], "removed_export_ids": [], "remaining_items": []}

    # mode == "files"
    if preview["unsafe_paths"] > 0:
        raise ProjectError(
            "corrupt_project_paths",
            "A saved location in this project is invalid, so nothing was deleted.",
        )
    removed_runs: list[int] = []
    removed_exports: list[int] = []
    remaining_items: list[dict[str, Any]] = []
    freed = 0
    stopped = False
    exports_by_run: dict[int, list[dict[str, Any]]] = plan["exports_by_run"]
    handled_exports: set[int] = set()
    for run_plan in plan["run_plans"]:
        run_id = int(run_plan["run_id"])
        if stopped:
            remaining_items.append({"kind": "run", "id": run_id})
            continue
        job_dir: Path | None = run_plan["job_dir"]
        try:
            if job_dir is not None and not run_plan["shared"] and job_dir.exists():
                freed += storage_ops._remove_tree(job_dir)  # noqa: SLF001
        except OSError:
            remaining_items.append({"kind": "run", "id": run_id})
            stopped = True
            continue
        exports_ok = True
        for export in exports_by_run.get(run_id, []):
            export_id = int(export["id"])
            handled_exports.add(export_id)
            try:
                for path in plan["export_plans"].get(export_id, []):
                    if path.exists():
                        freed += storage_ops._remove_tree(path)  # noqa: SLF001
                removed_exports.append(export_id)
            except OSError:
                remaining_items.append({"kind": "export", "id": export_id})
                exports_ok = False
                stopped = True
                break
        if exports_ok:
            removed_runs.append(run_id)
        else:
            remaining_items.append({"kind": "run", "id": run_id})
    # Exports whose run is not in this project (only possible via project_id).
    if not stopped:
        for export in plan["exports"]:
            export_id = int(export["id"])
            if export_id in handled_exports:
                continue
            try:
                for path in plan["export_plans"].get(export_id, []):
                    if path.exists():
                        freed += storage_ops._remove_tree(path)  # noqa: SLF001
                removed_exports.append(export_id)
            except OSError:
                remaining_items.append({"kind": "export", "id": export_id})
                stopped = True
                break

    project_deleted = False
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        try:
            for export_id in removed_exports:
                record = conn.execute("SELECT dest_path FROM exports WHERE id = ?", (export_id,)).fetchone()
                if record is not None:
                    conn.execute("DELETE FROM artifacts WHERE path = ?", (str(record[0]),))
                conn.execute("DELETE FROM exports WHERE id = ?", (export_id,))
            for run_id in removed_runs:
                conn.execute("DELETE FROM evaluation_scores WHERE run_id = ?", (run_id,))
                conn.execute("DELETE FROM artifacts WHERE run_id = ?", (run_id,))
                conn.execute("DELETE FROM exports WHERE run_id = ?", (run_id,))
                conn.execute("DELETE FROM runs WHERE id = ?", (run_id,))
            remaining_runs = int(
                conn.execute("SELECT COUNT(*) FROM runs WHERE project_id = ?", (pid,)).fetchone()[0]
            )
            remaining_exports_count = int(
                conn.execute("SELECT COUNT(*) FROM exports WHERE project_id = ?", (pid,)).fetchone()[0]
            )
            if remaining_runs == 0 and remaining_exports_count == 0:
                _clear_active_in_transaction(conn, pid)
                conn.execute("DELETE FROM projects WHERE id = ?", (pid,))
                project_deleted = True
            conn.execute("COMMIT")
        except BaseException:
            if conn.in_transaction:
                conn.execute("ROLLBACK")
            raise
    finally:
        conn.close()
    logger.info(
        "project files deleted",
        extra={"extra": {"project_id": pid, "mode": mode, "partial": not project_deleted,
                         "removed_runs": len(removed_runs), "removed_exports": len(removed_exports)}},
    )
    return {
        "deleted": project_deleted,
        "partial": not project_deleted or bool(remaining_items),
        "mode": mode,
        "project_id": pid,
        "freed_bytes": freed,
        "removed_run_ids": removed_runs,
        "removed_export_ids": removed_exports,
        "remaining_items": remaining_items,
    }
