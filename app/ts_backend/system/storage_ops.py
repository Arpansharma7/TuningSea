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

import os
import re
import shutil
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..artifacts import adapter_files
from ..models.catalog import get_model
from ..observability.logging import get_logger
from ..storage.db import (
    apply_cache_env,
    connect,
    db_path,
    default_data_dir,
    migration_in_progress,
    pointer_path,
    resolve_data_dir,
    write_pointer,
)
from .settings import get_settings, update_settings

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
# database backups (pre-migration .bak files beside the live DB)
#
# The v5 migration writes a verified copy beside ts_backend.db before
# upgrading. Backups are NEVER deleted automatically; the user may delete
# all but the newest from Settings. Eligibility is fail-closed: only regular
# files directly beside the live DB whose names match what the migration
# writes (ts_backend.db.pre-v<N>-<stamp>[-<counter>].bak) are ever listed
# or removed — symlinks, subdirectories and look-alike names are ignored.

_BACKUP_GLOB = "ts_backend.db.pre-v*.bak"
_BACKUP_NAME_RE = re.compile(r"ts_backend\.db\.pre-v\d+-[0-9A-Za-z][0-9A-Za-z.\-]*\.bak")


def list_db_backups() -> list[dict[str, Any]]:
    """Eligible DB backups beside the live database, newest first."""
    parent = _resolved(db_path().parent)
    if not parent.is_dir():
        return []
    found: list[tuple[float, str, Path, int]] = []
    for candidate in parent.glob(_BACKUP_GLOB):
        try:
            if candidate.is_symlink() or not candidate.is_file():
                continue
            if not _BACKUP_NAME_RE.fullmatch(candidate.name):
                continue
            if _resolved(candidate).parent != parent:
                continue
            stat = candidate.stat()
        except OSError:
            continue
        found.append((float(stat.st_mtime), candidate.name, candidate, int(stat.st_size)))
    found.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return [
        {
            "name": name,
            "path": str(path),
            "bytes": size,
            "modified_at": datetime.fromtimestamp(mtime, UTC).isoformat(),
        }
        for mtime, name, path, size in found
    ]


def backups_summary() -> dict[str, Any]:
    files = list_db_backups()
    return {
        "count": len(files),
        "total_bytes": sum(int(f["bytes"]) for f in files),
        "files": files,
        "newest_at": files[0]["modified_at"] if files else None,
        "oldest_at": files[-1]["modified_at"] if files else None,
    }


def delete_old_backups() -> dict[str, Any]:
    """Delete every DB backup except the newest (manual action only)."""
    if migration_in_progress():
        raise StorageError(
            "migration_running",
            "TuningSea is updating your data right now. Wait for that to finish, then delete old backups.",
        )
    backups = list_db_backups()
    if len(backups) <= 1:
        return {
            "deleted": True,
            "kind": "backups",
            "deleted_count": 0,
            "freed_bytes": 0,
            "kept": backups[0]["name"] if backups else None,
            "deleted_files": [],
        }
    parent = _resolved(db_path().parent)
    freed = 0
    deleted: list[dict[str, Any]] = []
    for entry in backups[1:]:
        candidate = Path(str(entry["path"]))
        # Re-check containment at delete time: only eligible files directly
        # beside the live DB may be removed, whatever the listing saw.
        try:
            if candidate.is_symlink() or not candidate.is_file():
                continue
            if _resolved(candidate).parent != parent:
                continue
            if not _BACKUP_NAME_RE.fullmatch(candidate.name):
                continue
            size = int(candidate.stat().st_size)
            candidate.unlink()
        except OSError as exc:
            raise StorageError(
                "backup_delete_failed",
                "An old backup could not be deleted, so stopping there. Nothing else was changed.",
            ) from exc
        freed += size
        deleted.append({"name": entry["name"], "bytes": size})
    logger.info(
        "old database backups deleted",
        extra={"extra": {"deleted_count": len(deleted), "freed_bytes": freed, "kept": backups[0]["name"]}},
    )
    return {
        "deleted": True,
        "kind": "backups",
        "deleted_count": len(deleted),
        "freed_bytes": freed,
        "kept": backups[0]["name"],
        "deleted_files": deleted,
    }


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
    # Drive letter for the wizard status line ("… free on C:"); the anchor is
    # guaranteed to exist by the check above.
    anchor = candidate.anchor or ""
    drive = anchor.rstrip("\\/") or anchor
    return {
        "path": str(candidate),
        "exists": candidate.exists(),
        "drive": drive,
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
            # Pre-migration .bak backups live beside the DB and count here (A5);
            # they are never deleted by automatic cleanup. The eligible subset
            # (containment-checked, newest first) is listed for Settings;
            # its bytes are already inside "bytes" above — never double-count.
            "backups": backups_summary(),
            "bytes": dir_bytes(db_path())
            + dir_bytes(Path(str(db_path()) + "-wal"))
            + dir_bytes(Path(str(db_path()) + "-shm"))
            + sum(
                dir_bytes(p)
                for p in sorted(db_path().parent.glob("ts_backend.db.pre-v*.bak"))
                if p.is_file()
            ),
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
    if str(run.get("output_dir") or "").strip():
        runs_roots = [_resolved(root / "runs") for root in _roots()]
        job_dir_resolved = _require_inside(
            output_dir.parent,
            runs_roots,
            "corrupt_run",
            "That training run's saved location is invalid, so nothing was deleted.",
        )
        if job_dir_resolved.parent not in runs_roots:
            raise StorageError(
                "corrupt_run", "That training run's saved location is invalid, so nothing was deleted."
            )
        log_raw = str(run.get("log_path") or "").strip()
        if log_raw:
            log_resolved = _resolved(Path(log_raw))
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


# --------------------------------------------------------------------------- #
# choosing / moving the data location (first-run wizard + Settings move)

_POINTER_NAME = "storage-location.json"
_MOVE_MARGIN_BYTES = 512 * 1024**2


def _active_work_description() -> str | None:
    """Plain reason a move must wait, or None when the app is idle."""
    if _downloading_repo() is not None:
        return "A model is still downloading."
    try:
        from . import runtime_setup

        with runtime_setup._lock:  # noqa: SLF001 - same-package status read
            runtime_state = str(runtime_setup._state.get("state"))
    except Exception:  # noqa: BLE001 - advisory only
        runtime_state = ""
    if runtime_state in ("downloading", "installing"):
        return "The training runtime is still downloading."
    conn = connect()
    try:
        placeholders = ", ".join("?" for _ in RUN_ACTIVE)
        if conn.execute(
            f"SELECT COUNT(*) FROM runs WHERE status IN ({placeholders})", RUN_ACTIVE
        ).fetchone()[0]:
            return "Training is running."
        placeholders = ", ".join("?" for _ in EXPORT_ACTIVE)
        if conn.execute(
            f"SELECT COUNT(*) FROM exports WHERE status IN ({placeholders})", EXPORT_ACTIVE
        ).fetchone()[0]:
            return "An export is still in progress."
    finally:
        conn.close()
    return None


def _validate_target(raw_path: Any) -> Path:
    if not isinstance(raw_path, str) or not raw_path.strip() or "\0" in raw_path:
        raise StorageError("invalid_path", "Enter an absolute path, for example D:\\TuningSeaData.")
    candidate = Path(raw_path.strip())
    if not candidate.is_absolute():
        raise StorageError("invalid_path", "Enter an absolute path, for example D:\\TuningSeaData.")
    if candidate.anchor and _resolved(candidate) == _resolved(Path(candidate.anchor)):
        raise StorageError(
            "invalid_path", "Choose a folder on that drive, not the drive itself."
        )
    if candidate.anchor and not Path(candidate.anchor).exists():
        raise StorageError("invalid_path", f"That drive does not exist: {candidate.anchor}")
    return candidate


def _file_map(root: Path) -> dict[str, int]:
    """Relative path -> size for every regular file (pointer excluded)."""
    out: dict[str, int] = {}
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            full = Path(dirpath) / name
            if full.parent == root and name == _POINTER_NAME:
                continue
            try:
                if full.is_symlink():
                    continue
                out[str(full.relative_to(root))] = int(full.stat().st_size)
            except OSError:
                continue
    return out


def _remapped(value: Any, old: Path, new: Path) -> Any:
    if not isinstance(value, str) or not value:
        return value
    for old_text, new_text in ((str(old), str(new)), (old.as_posix(), new.as_posix())):
        if value == old_text:
            return new_text
        prefix = old_text.rstrip("\\/") + "\\"
        if value.startswith(prefix):
            return new_text.rstrip("\\/") + value[len(old_text.rstrip("\\/")):]
        prefix = old_text.rstrip("\\/") + "/"
        if value.startswith(prefix):
            return new_text.rstrip("\\/") + value[len(old_text.rstrip("\\/")):]
    return value


def _remap_copied_db(db_file: Path, old: Path, new: Path) -> str:
    """Rewrite old-root paths inside the copied DB; returns data_directory."""
    conn = sqlite3.connect(db_file, timeout=30.0)
    try:
        nullary = conn.execute("PRAGMA integrity_check").fetchone()[0]
        if nullary != "ok":
            raise StorageError(
                "move_verify_failed",
                "The copied settings database did not verify, so nothing was moved.",
            )
        # No stored row means the effective value was the old root itself.
        data_directory = str(new)
        for table, columns in (
            ("runs", ("output_dir", "log_path")),
            ("exports", ("dest_path", "staging_path", "log_path")),
            ("artifacts", ("path",)),
        ):
            rows = conn.execute(f"SELECT id, {', '.join(columns)} FROM {table}").fetchall()  # noqa: S608 - fixed table/column names above
            for row in rows:
                changes = {
                    col: _remapped(val, old, new) for col, val in zip(columns, row[1:], strict=True)
                }
                changed = {k: v for k, v in changes.items() if v != row[1 + columns.index(k)]}
                if changed:
                    assignments = ", ".join(f"{k} = ?" for k in changed)
                    conn.execute(
                        f"UPDATE {table} SET {assignments} WHERE id = ?",  # noqa: S608 - fixed names above
                        [*changed.values(), row[0]],
                    )
        row = conn.execute("SELECT value FROM settings WHERE key = 'data_directory'").fetchone()
        if row:
            data_directory = str(_remapped(row[0], old, new))
        conn.execute(
            "INSERT INTO settings(key, value, updated_at) VALUES ('data_directory', ?, datetime('now')) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            (data_directory,),
        )
        conn.execute(
            "INSERT INTO settings(key, value, updated_at) VALUES ('storage_location_chosen', 'true', datetime('now')) "
            "ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at",
        )
        conn.commit()
        return data_directory
    finally:
        conn.close()


def set_location(raw_path: Any) -> dict[str, Any]:
    """Choose the data location; move existing data when it differs.

    Move order is copy -> verify (per-file sizes + DB integrity) -> remap
    copied-DB paths -> switch pointer -> remove the old copy. Any failure
    before the switch leaves the old location live and removes the partial
    copy; failures during old-copy removal are reported as warnings only.
    """
    target = _validate_target(raw_path)
    current = resolve_data_dir()
    current_resolved, target_resolved = _resolved(current), _resolved(target)
    if target_resolved == current_resolved:
        updated = update_settings({"storage_location_chosen": True})
        return {
            "moved": False,
            "from": str(current),
            "to": str(current),
            "bytes_copied": 0,
            "files_copied": 0,
            "warnings": [],
            "settings": updated,
        }
    if target_resolved.is_relative_to(current_resolved) or current_resolved.is_relative_to(target_resolved):
        raise StorageError(
            "invalid_path", "Choose a folder that is not inside the current data folder (or vice versa)."
        )
    if target.exists() and any(target.iterdir()):
        raise StorageError(
            "target_not_empty",
            f"{target} already has files in it. Choose an empty/new folder so nothing is overwritten.",
        )
    busy = _active_work_description()
    if busy:
        raise StorageError("busy", f"{busy} Wait for it to finish, then move the data folder.")

    source_bytes = dir_bytes(current)
    check = disk_check(str(target))
    if check["free_bytes"] < source_bytes + _MOVE_MARGIN_BYTES:
        raise StorageError(
            "low_disk",
            f"Not enough free space at {target}: {(check['free_bytes'] / 1024**3):.1f} GB free, "
            f"about {((source_bytes + _MOVE_MARGIN_BYTES) / 1024**3):.1f} GB needed. "
            "Choose another folder or free up space.",
        )

    # Fold the WAL into the main DB file so the copy is complete and clean.
    conn = connect()
    try:
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        conn.close()

    target.parent.mkdir(parents=True, exist_ok=True)
    created_target = not target.exists()
    try:
        shutil.copytree(
            current,
            target,
            ignore=shutil.ignore_patterns(_POINTER_NAME, "*.json.tmp"),
            copy_function=shutil.copy2,
            # The target folder may already exist (empty) — the user picked it
            # in a folder dialog. Without this, Windows copytree raises
            # [WinError 183] "Cannot create a file when that file already exists".
            dirs_exist_ok=True,
        )
    except OSError as exc:
        if created_target:
            shutil.rmtree(target, ignore_errors=True)
        raise StorageError(
            "move_failed", f"Copying your data to {target} failed ({exc}). Nothing was moved."
        ) from exc

    try:
        source_map = _file_map(current)
        target_map = _file_map(target)
        if source_map != target_map:
            raise StorageError(
                "move_verify_failed",
                "The copied files did not match the originals, so nothing was moved or deleted.",
            )
        data_directory = _remap_copied_db(target / "ts_backend.db", current, target)
    except BaseException:
        shutil.rmtree(target, ignore_errors=True)
        raise

    # Switch: pointer first, then live-process caches/runtime path.
    write_pointer(target, data_directory)
    apply_cache_env(target, force=True)
    try:
        from .runtime_setup import ensure_runtime_path

        ensure_runtime_path()
    except Exception:  # noqa: BLE001 - next boot re-adds it; move already succeeded
        pass
    try:
        from ..models.download import _hash_cache

        _hash_cache.clear()
    except Exception:  # noqa: BLE001 - stale keys are harmless
        pass

    warnings: list[str] = []
    pointer = _resolved(pointer_path())
    if current_resolved == _resolved(default_data_dir()):
        # Keep only the pointer in the default folder; remove everything else.
        try:
            for entry in current.iterdir():
                if _resolved(entry) == pointer:
                    continue
                _remove_tree(entry)
        except OSError as exc:
            warnings.append(f"Some old files could not be removed ({exc}). You can delete them manually.")
    else:
        try:
            shutil.rmtree(current)
        except OSError as exc:
            warnings.append(f"The old folder could not be fully removed ({exc}). You can delete it manually.")

    logger.info(
        "data location moved",
        extra={"extra": {"from": str(current), "to": str(target), "bytes": source_bytes}},
    )
    return {
        "moved": True,
        "from": str(current),
        "to": str(target),
        "bytes_copied": source_bytes,
        "files_copied": len(source_map),
        "warnings": warnings,
        "data_directory": data_directory,
    }
