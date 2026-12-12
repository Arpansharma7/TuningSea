"""Storage overview, disk-space checks, and guarded deletes.

One place that answers "where did the disk go?" (per-category sizes under
the managed root and the user's data_directory) and performs the deletes
behind the Settings storage screen. Deletes are fail-closed:

- a model that is downloading, or used by an active run, cannot go;
- an active run (starting/running/stopping) can never be deleted;
- an active export (queued/validating/running/verifying) cannot go;
- every file path is containment-checked against the known storage roots
  before anything is removed, so a tampered DB row cannot point a delete
  at arbitrary files.

Category byte counts are disjoint (logs are counted once, under logs, and
excluded from the runs/exports totals) so the UI total is their sum.
"""

from __future__ import annotations

import re
import shutil
from pathlib import Path
from typing import Any

from ..artifacts import adapter_files
from ..models.catalog import get_model
from ..observability.logging import get_logger
from ..storage.db import connect, db_path, resolve_data_dir
from .settings import get_settings

logger = get_logger("storage_ops")

RUN_ACTIVE = ("starting", "running", "stopping")
EXPORT_ACTIVE = ("queued", "validating", "running", "verifying")


class StorageError(ValueError):
    """A plain-language storage failure with a stable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# --------------------------------------------------------------------------- #
# size walkers

def dir_bytes(path: Path, *, exclude: set[Path] | None = None) -> int:
    """Total bytes under a directory/file (0 when missing). Symlinks not followed."""
    try:
        if path.is_file() and not path.is_symlink():
            return 0 if (exclude and path.resolve() in exclude) else int(path.stat().st_size)
        if not path.is_dir():
            return 0
    except OSError:
        return 0
    total = 0
    stack = [path]
    while stack:
        current = stack.pop()
        try:
            entries = list(current.iterdir())
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir():
                    stack.append(entry)
                elif exclude and entry.resolve() in exclude:
                    continue
                else:
                    total += int(entry.stat().st_size)
            except OSError:
                continue
    return total


def _resolved(path: Path) -> Path:
    try:
        return path.resolve()
    except (OSError, RuntimeError):
        return path


def _roots() -> list[Path]:
    """Known storage roots (managed root + user data_directory), resolved."""
    roots: list[Path] = []
    for candidate in (resolve_data_dir(), Path(str(get_settings()["data_directory"]))):
        resolved = _resolved(candidate)
        if resolved not in roots:
            roots.append(resolved)
    return roots


def _inside(path: Path, root: Path) -> bool:
    return _resolved(path).is_relative_to(_resolved(root))


def _require_inside(path: Path, roots: list[Path], code: str, message: str) -> Path:
    resolved = _resolved(path)
    if not any(resolved.is_relative_to(root) for root in roots):
        raise StorageError(code, message)
    return resolved


def _checkpoint_bytes(output_dir: Path) -> int:
    total = 0
    if output_dir.is_dir():
        for child in output_dir.glob("checkpoint-*"):
            if child.is_dir() and re.fullmatch(r"checkpoint-\d+", child.name):
                total += dir_bytes(child)
    return total


def _adapter_bytes(output_dir: Path) -> int:
    try:
        files = adapter_files(output_dir)
    except (OSError, ValueError):
        return 0
    total = 0
    for f in files:
        try:
            total += int(f.stat().st_size)
        except OSError:
            continue
    return total


def _usage(path: Path) -> dict[str, Any]:
    probe = _resolved(path)
    while not probe.exists() and probe.parent != probe:
        probe = probe.parent
    try:
        usage = shutil.disk_usage(probe)
        free, total = int(usage.free), int(usage.total)
    except OSError:
        free, total = 0, 0
    return {"path": str(path), "free_bytes": free, "total_bytes": total, "exists": path.exists()}


def _all_runs() -> list[dict[str, Any]]:
    conn = connect()
    try:
        rows = conn.execute("SELECT * FROM runs ORDER BY id DESC").fetchall()
    finally:
        conn.close()
    out: list[dict[str, Any]] = []
    for row in rows:
        job = dict(row)
        job["preset"] = {}
        out.append(job)
    return out


def _all_exports() -> list[dict[str, Any]]:
    conn = connect()
    try:
        rows = conn.execute("SELECT * FROM exports ORDER BY id DESC").fetchall()
    finally:
        conn.close()
    return [dict(row) for row in rows]


def _exports_root() -> Path:
    return Path(str(get_settings()["data_directory"])) / "exports"


def _log_files(runs: list[dict[str, Any]], exports: list[dict[str, Any]]) -> set[Path]:
    """Every log file we account under the logs category (each counted once)."""
    found: set[Path] = set()

    def add(candidate: str | None) -> None:
        if candidate:
            p = Path(str(candidate))
            if p.is_file():
                found.add(_resolved(p))

    for run in runs:
        add(run.get("log_path"))
        output_dir = Path(str(run.get("output_dir") or ""))
        if output_dir:
            for log in output_dir.glob("trainer_log.jsonl"):
                add(str(log))
    for record in exports:
        add(record.get("log_path"))
    for root in _roots():
        for pattern in ("runs/*/train.log", "exports/logs/*.log", "logs/*.log"):
            for log in root.glob(pattern):
                add(str(log))
    return found


# --------------------------------------------------------------------------- #
# overview + disk check

def disk_check(raw_path: Any) -> dict[str, Any]:
    """Free space for a candidate data location (nearest existing ancestor)."""
    if not isinstance(raw_path, str) or not raw_path.strip() or "\0" in raw_path:
        raise StorageError("invalid_path", "Enter an absolute path, for example D:\\TuningSeaData.")
    candidate = Path(raw_path.strip())
    if not candidate.is_absolute():
        raise StorageError("invalid_path", "Enter an absolute path, for example D:\\TuningSeaData.")
    if candidate.anchor and not Path(candidate.anchor).exists():
        raise StorageError("invalid_path", f"That drive does not exist: {candidate.anchor}")
    usage = _usage(candidate)
    current_bytes = dir_bytes(resolve_data_dir())
    return {
        "path": str(candidate),
        "exists": candidate.exists(),
        "free_bytes": usage["free_bytes"],
        "total_bytes": usage["total_bytes"],
        "current_data_bytes": current_bytes,
        "enough_for_move": usage["free_bytes"] >= current_bytes + 512 * 1024**2,
    }


def overview() -> dict[str, Any]:
    settings = get_settings()
    managed = resolve_data_dir()
    data_dir = Path(str(settings["data_directory"]))
    runs = _all_runs()
    exports = _all_exports()
    log_files = _log_files(runs, exports)
    log_bytes = 0
    for log in log_files:
        try:
            log_bytes += int(log.stat().st_size)
        except OSError:
            continue

    # --- runs (disk-based; legacy runs may live under either root) --- #
    runs_roots: list[Path] = []
    for root in _roots():
        candidate = root / "runs"
        if candidate.is_dir() and _resolved(candidate) not in runs_roots:
            runs_roots.append(_resolved(candidate))
    runs_bytes = 0
    checkpoints_bytes = 0
    adapters_bytes = 0
    seen_outputs: set[Path] = set()
    for runs_root in runs_roots:
        for output_dir in sorted(runs_root.glob("*/output")):
            resolved = _resolved(output_dir)
            if resolved in seen_outputs:
                continue
            seen_outputs.add(resolved)
            runs_bytes += dir_bytes(output_dir, exclude=log_files)
            checkpoints_bytes += _checkpoint_bytes(output_dir)
            adapters_bytes += _adapter_bytes(output_dir)

    run_items: list[dict[str, Any]] = []
    output_owners: dict[str, int] = {}
    for run in runs:
        key = str(run.get("output_dir") or "")
        if key:
            output_owners[key] = output_owners.get(key, 0) + 1
    for run in runs:
        output_dir = Path(str(run.get("output_dir") or ""))
        job_dir = output_dir.parent if str(output_dir) else Path()
        run_items.append(
            {
                "id": int(run["id"]),
                "status": str(run["status"]),
                "repo_id": str(run["repo_id"]),
                "dataset_stem": str(run["dataset_stem"]),
                "output_dir": str(run.get("output_dir") or ""),
                "path": str(job_dir) if str(output_dir) else "",
                "bytes": dir_bytes(job_dir, exclude=log_files) if str(output_dir) else 0,
                "checkpoints_bytes": _checkpoint_bytes(output_dir) if str(output_dir) else 0,
                "adapter_bytes": _adapter_bytes(output_dir) if str(output_dir) else 0,
                "active": str(run["status"]) in RUN_ACTIVE,
                "shared_output": output_owners.get(str(run.get("output_dir") or ""), 0) > 1,
            }
        )

    # --- exports (destination + staging; logs counted under logs) --- #
    exports_root = _exports_root()
    exports_bytes = 0
    if exports_root.is_dir():
        for entry in exports_root.iterdir():
            if entry.name == "logs":
                continue
            exports_bytes += dir_bytes(entry, exclude=log_files)
    export_items: list[dict[str, Any]] = []
    for record in exports:
        dest = Path(str(record.get("dest_path") or ""))
        export_items.append(
            {
                "id": int(record["id"]),
                "run_id": int(record["run_id"]),
                "kind": str(record["kind"]),
                "status": str(record["status"]),
                "dest_path": str(record.get("dest_path") or ""),
                "bytes": dir_bytes(dest, exclude=log_files) if str(dest) else 0,
                "active": str(record["status"]) in EXPORT_ACTIVE,
            }
        )

    # --- models (disk listing; catalog metadata when known) --- #
    from ..models.download import models_dir

    model_items: list[dict[str, Any]] = []
    base = models_dir()
    downloading_repo = _downloading_repo()
    if base.is_dir():
        for owner in sorted(p for p in base.iterdir() if p.is_dir()):
            for repo_dir in sorted(p for p in owner.iterdir() if p.is_dir()):
                repo_id = f"{owner.name}/{repo_dir.name}"
                model = get_model(repo_id)
                model_items.append(
                    {
                        "repo_id": repo_id,
                        "display_name": (model or {}).get("display_name", repo_id),
                        "path": str(repo_dir),
                        "bytes": dir_bytes(repo_dir),
                        "in_catalog": model is not None,
                        "downloading": downloading_repo == repo_id,
                    }
                )

    runtime_path = managed / "runtime"
    downloads_path = runtime_path / "downloads"
    categories: dict[str, Any] = {
        "runtime": {
            "label": "Training runtime (downloaded parts)",
            "path": str(runtime_path),
            "bytes": dir_bytes(runtime_path),
            "temp_bytes": dir_bytes(downloads_path),
        },
        "models": {
            "label": "Downloaded models",
            "path": str(base),
            "bytes": dir_bytes(base),
        },
        "runs": {
            "label": "Run checkpoints and adapters",
            "path": str(runs_roots[0]) if runs_roots else str(data_dir / "runs"),
            "bytes": runs_bytes,
            "checkpoints_bytes": checkpoints_bytes,
            "adapters_bytes": adapters_bytes,
        },
        "exports": {
            "label": "Exports",
            "path": str(exports_root),
            "bytes": exports_bytes,
        },
        "caches": {
            "label": "Caches and temporary files",
            "path": str(managed / "cache"),
            "bytes": dir_bytes(managed / "cache") + dir_bytes(managed / "spike-training"),
        },
        "logs": {
            "label": "Logs",
            "path": str(exports_root / "logs"),
            "bytes": log_bytes,
            "files": len(log_files),
        },
        "datasets": {
            "label": "Datasets",
            "path": str(data_dir / "datasets"),
            "bytes": dir_bytes(data_dir / "datasets"),
        },
        "database": {
            "label": "App database and settings",
            "path": str(db_path()),
            "bytes": dir_bytes(db_path())
            + dir_bytes(Path(str(db_path()) + "-wal"))
            + dir_bytes(Path(str(db_path()) + "-shm")),
        },
    }
    counted_top: set[Path] = set()
    for root in _roots():
        for name in ("runtime", "models", "cache", "spike-training", "runs", "datasets", "exports"):
            counted_top.add(_resolved(root / name))
        counted_top.add(_resolved(db_path(root)))
    other_bytes = 0
    for root in _roots():
        if not root.is_dir():
            continue
        for entry in root.iterdir():
            resolved = _resolved(entry)
            if resolved in counted_top or entry.name.startswith("ts_backend.db"):
                continue
            if root == _resolved(managed) and entry.name in ("runtime", "models", "cache", "spike-training"):
                continue
            other_bytes += dir_bytes(entry, exclude=log_files)
    categories["other"] = {
        "label": "Diagnostics and other app files",
        "path": str(data_dir),
        "bytes": other_bytes,
    }

    return {
        "managed_root": str(managed),
        "data_directory": str(data_dir),
        "storage_location_chosen": bool(settings["storage_location_chosen"]),
        "keep_all_checkpoints": bool(settings["keep_all_checkpoints"]),
        "disk": {"managed_root": _usage(managed), "data_directory": _usage(data_dir)},
        "categories": categories,
        "total_bytes": sum(int(c["bytes"]) for c in categories.values()),
        "models": model_items,
        "runs": run_items,
        "exports": export_items,
    }


def _downloading_repo() -> str | None:
    try:
        from ..models import download as model_download

        with model_download._lock:  # noqa: SLF001 - same-package status read
            state = dict(model_download._state)
    except Exception:  # noqa: BLE001 - status is advisory for the listing
        return None
    if state.get("state") == "downloading":
        repo = state.get("repo_id")
        return str(repo) if repo else None
    return None


# --------------------------------------------------------------------------- #
# deletes

def _remove_tree(path: Path) -> int:
    size = dir_bytes(path)
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    elif path.exists() or path.is_symlink():
        path.unlink()
    return size


def _exports_rows_for_run(run_id: int) -> list[dict[str, Any]]:
    conn = connect()
    try:
        rows = conn.execute("SELECT * FROM exports WHERE run_id = ?", (run_id,)).fetchall()
    finally:
        conn.close()
    return [dict(row) for row in rows]


def delete_model(repo_id: Any) -> dict[str, Any]:
    if not isinstance(repo_id, str) or get_model(repo_id) is None:
        raise StorageError("model_not_found", "That model is not in the approved list.")
    from ..models.download import models_dir

    target = models_dir() / repo_id
    _require_inside(target, [models_dir()], "corrupt_model", "That model's saved location is invalid.")
    if _downloading_repo() == repo_id:
        raise StorageError("model_downloading", "That model is still downloading. Cancel the download first.")
    conn = connect()
    try:
        placeholders = ", ".join("?" for _ in RUN_ACTIVE)
        active = conn.execute(
            f"SELECT COUNT(*) FROM runs WHERE repo_id = ? AND status IN ({placeholders})",
            [repo_id, *RUN_ACTIVE],
        ).fetchone()[0]
    finally:
        conn.close()
    if active:
        raise StorageError(
            "model_in_use", "A training run is using this model right now. Stop that run first."
        )
    freed = _remove_tree(target) if target.exists() else 0
    try:
        target.parent.rmdir()  # prune the now-empty owner folder
    except OSError:
        pass
    logger.info("model deleted", extra={"extra": {"repo_id": repo_id, "freed_bytes": freed}})
    return {"deleted": True, "kind": "model", "repo_id": repo_id, "path": str(target), "freed_bytes": freed}


def delete_run(run_id: Any) -> dict[str, Any]:
    if isinstance(run_id, bool) or not isinstance(run_id, int):
        raise StorageError("run_not_found", "We couldn't find that training run.")
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            raise StorageError("run_not_found", "We couldn't find that training run.")
        run = dict(row)
        shared = conn.execute(
            "SELECT COUNT(*) FROM runs WHERE output_dir = ? AND id != ?",
            (str(run.get("output_dir") or ""), run_id),
        ).fetchone()[0]
    finally:
        conn.close()
    if str(run["status"]) in RUN_ACTIVE:
        raise StorageError(
            "run_active", "That training run is still running. Stop or pause it before deleting it."
        )
    output_dir = Path(str(run.get("output_dir") or ""))
    job_dir_resolved: Path | None = None
    if str(output_dir):
        runs_roots = [_resolved(root / "runs") for root in _roots()]
        job_dir_resolved = _require_inside(
            output_dir.parent,
            runs_roots,
            "corrupt_run",
            "That training run's saved location is invalid, so nothing was deleted.",
        )
        if job_dir_resolved.parent not in runs_roots or not str(run.get("log_path") or ""):
            raise StorageError(
                "corrupt_run", "That training run's saved location is invalid, so nothing was deleted."
            )
        log_resolved = _resolved(Path(str(run["log_path"])))
        if not log_resolved.is_relative_to(job_dir_resolved):
            raise StorageError(
                "corrupt_run", "That training run's saved location is invalid, so nothing was deleted."
            )

    freed = 0
    export_records = _exports_rows_for_run(run_id)
    for record in export_records:
        if str(record["status"]) in EXPORT_ACTIVE:
            raise StorageError(
                "export_active", "An export for this run is still in progress. Cancel it first."
            )
    # Files first (containment-checked); the DB rows go only after files are
    # gone, so a failed delete never orphans the record of files still here.
    if job_dir_resolved is not None and not shared and job_dir_resolved.exists():
        freed += _remove_tree(job_dir_resolved)
    exports_root = _resolved(_exports_root())
    for record in export_records:
        for key in ("dest_path", "staging_path"):
            raw = str(record.get(key) or "")
            if raw and _inside(Path(raw), exports_root):
                candidate = Path(raw)
                if candidate.exists():
                    freed += _remove_tree(candidate)
        log_raw = str(record.get("log_path") or "")
        if log_raw and _inside(Path(log_raw), exports_root):
            candidate = Path(log_raw)
            if candidate.is_file():
                freed += _remove_tree(candidate)

    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM evaluation_scores WHERE run_id = ?", (run_id,))
        conn.execute("DELETE FROM artifacts WHERE run_id = ?", (run_id,))
        conn.execute("DELETE FROM exports WHERE run_id = ?", (run_id,))
        conn.execute("DELETE FROM runs WHERE id = ?", (run_id,))
        conn.commit()
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()
    logger.info(
        "run deleted",
        extra={"extra": {"run_id": run_id, "freed_bytes": freed, "shared_output": bool(shared)}},
    )
    return {
        "deleted": True,
        "kind": "run",
        "run_id": run_id,
        "freed_bytes": freed,
        "files_deleted": job_dir_resolved is not None and not shared,
    }


def delete_export(export_id: Any) -> dict[str, Any]:
    if isinstance(export_id, bool) or not isinstance(export_id, int):
        raise StorageError("export_not_found", "We couldn't find that export.")
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM exports WHERE id = ?", (export_id,)).fetchone()
        if row is None:
            raise StorageError("export_not_found", "We couldn't find that export.")
        record = dict(row)
    finally:
        conn.close()
    if str(record["status"]) in EXPORT_ACTIVE:
        raise StorageError(
            "export_active", "That export is still in progress. Cancel it before deleting it."
        )
    exports_root = _resolved(_exports_root())
    freed = 0
    for key in ("dest_path", "staging_path"):
        raw = str(record.get(key) or "")
        if not raw:
            continue
        candidate = _require_inside(
            Path(raw), [exports_root], "corrupt_export",
            "That export's saved location is invalid, so nothing was deleted.",
        )
        if candidate.exists():
            freed += _remove_tree(candidate)
    log_raw = str(record.get("log_path") or "")
    if log_raw:
        candidate = _require_inside(
            Path(log_raw), [exports_root], "corrupt_export",
            "That export's saved location is invalid, so nothing was deleted.",
        )
        if candidate.is_file():
            freed += _remove_tree(candidate)
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM artifacts WHERE path = ?", (str(record.get("dest_path") or ""),))
        conn.execute("DELETE FROM exports WHERE id = ?", (export_id,))
        conn.commit()
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()
    logger.info("export deleted", extra={"extra": {"export_id": export_id, "freed_bytes": freed}})
    return {"deleted": True, "kind": "export", "export_id": export_id, "freed_bytes": freed}
