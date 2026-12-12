"""Run history views over persisted runs (DESIGN slice 7).

Slice 7 adds *only* this view — no new schema. Everything is derived from the
``runs`` / ``evaluation_scores`` / ``artifacts`` / ``exports`` tables (schema
v4) plus the on-disk ``trainer_log.jsonl``, checkpoints and train logs that
earlier slices already persist:

- :func:`run_history` — filtered, paginated, deterministically ordered
  (``started_at`` DESC, ``id`` DESC) enriched run items.
- :func:`run_detail` — one enriched item plus the full loss list (last 200),
  a redacted 40-line log tail, the numeric checkpoint list, and
  ``hardware_snapshot`` (always ``None`` today: no per-run snapshot is stored,
  and the view reports that honestly instead of inventing one).
- :func:`projects_summary` — "projects" derived by grouping runs on
  ``dataset_stem``.
- :func:`best_validation_run` — highest succeeded *validation* pass rate
  among completed runs, latest run winning ties. Held-out scores are never
  consulted for selection (that would leak the held-out split).

Progress is read from ``trainer_log.jsonl`` with the same semantics as
``training.jobs.job_progress`` (``step``/``current_steps``/``total_steps``
keys, ETA from ``started_at``), implemented locally so this read-only view
does not import the training process machinery.

Ids and pagination are strict: booleans are never accepted as integers
(JSON ``true`` must not masquerade as id 1 / limit 1). Invalid ids raise
:class:`HistoryError` with code ``job_not_found`` (matching the jobs/exports/
evaluation convention); invalid pagination/filters raise ``invalid_pagination``
/ ``invalid_filter``.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..artifacts import adapter_files, adapter_is_complete, contained_run_path
from ..datasets.import_data import validate_dataset_stem
from ..storage.db import connect
from ..system.settings import get_settings
from ..training.presets import parse_stored_preset
from .diagnostics import redact_text

# Mirror training.jobs.RunStatus / training.presets.TIERS without importing the
# training process module into this read-only view.
_RUN_STATUSES = frozenset(
    {"starting", "running", "stopping", "paused", "stopped", "completed", "failed", "interrupted"}
)
_TIERS = frozenset({"high", "medium", "low", "unsupported"})

_MAX_LIMIT = 200
_DETAIL_LOSS_CAP = 200
_LOG_TAIL_LINES = 40
_CHECKPOINT_RE = re.compile(r"^checkpoint-(\d+)$")


class HistoryError(ValueError):
    """A plain-language history failure with a stable code."""

    def __init__(self, code: str, message: str, blockers: list[dict[str, str]] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.blockers = blockers or []


def require_int(
    value: Any,
    field: str,
    *,
    code: str = "invalid_pagination",
    message: str | None = None,
) -> int:
    """Strict integer validation shared by history entry points.

    Rejects booleans (``bool`` is an ``int`` subclass), floats, strings and
    ``None`` — query/body parsers must convert before calling.
    """
    if isinstance(value, bool) or not isinstance(value, int):
        raise HistoryError(code, message or f"{field} must be a whole number.")
    return value


def _validate_pagination(limit: Any, offset: Any) -> tuple[int, int]:
    limit_int = require_int(limit, "limit")
    if not 1 <= limit_int <= _MAX_LIMIT:
        raise HistoryError(
            "invalid_pagination",
            f"limit must be between 1 and {_MAX_LIMIT}.",
        )
    offset_int = require_int(offset, "offset")
    if offset_int < 0:
        raise HistoryError("invalid_pagination", "offset must be 0 or more.")
    return limit_int, offset_int


def _validate_optional_str(value: Any, field: str, *, allowed: frozenset[str] | None = None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise HistoryError("invalid_filter", f"{field} must be a non-empty text filter.")
    cleaned = value.strip()
    if allowed is not None and cleaned not in allowed:
        raise HistoryError("invalid_filter", f"Unknown {field}: {cleaned}.")
    return cleaned


def _numeric(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)) and math.isfinite(float(value)):
        return float(value)
    return None


def _entry_int(value: Any, default: int = 0) -> int:
    number = _numeric(value)
    return int(number) if number is not None else default


def _positive_entry_int(value: Any, default: int) -> int:
    parsed = _entry_int(value, default)
    return parsed if parsed > 0 else default


def _dataset_fingerprint_short(raw: Any) -> str | None:
    if not raw:
        return None
    text = str(raw)
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        canonical = text
    else:
        canonical = json.dumps(parsed, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:12]


def _base_item(row: Any) -> dict[str, Any]:
    item = dict(row)
    # DB JSON is untrusted input: invalid presets report null + preset_valid
    # false instead of a permissive projection into the UI/resume decisions.
    item["preset"] = parse_stored_preset(item.pop("preset_json", None), item.get("tier"))
    item["preset_valid"] = item["preset"] is not None
    item["pause_requested"] = bool(item.get("pause_requested"))
    item["dataset_fingerprint_short"] = _dataset_fingerprint_short(item.get("dataset_fingerprint"))
    return item


def _loss_entries(output_dir_raw: Any) -> list[dict[str, Any]]:
    root = contained_run_path(output_dir_raw)
    if root is None:
        return []
    try:
        log_path = (root / "trainer_log.jsonl").resolve()
    except (OSError, RuntimeError):
        return []
    if not log_path.is_relative_to(root):
        return []
    try:
        size = log_path.stat().st_size
        with log_path.open("rb") as handle:
            if size > 2 * 1024**2:
                handle.seek(size - 2 * 1024**2)
            text = handle.read().decode("utf-8", errors="replace")
    except OSError:
        return []
    losses: list[dict[str, Any]] = []
    for line in text.splitlines():
        if len(line) > 10000:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict) and "loss" in entry:
            losses.append(entry)
    return losses[-1000:]


def _dataset_row_count(stem: str, data_directory: Path, cache: dict[str, int]) -> int:
    if stem in cache:
        return cache[stem]
    count = 0
    # ``dataset_stem`` comes from the DB; never let a tampered value traverse.
    if validate_dataset_stem(stem) is not None:
        datasets_dir = data_directory / "datasets"
        for name in (f"{stem}-train.jsonl", f"{stem}.jsonl"):
            path = datasets_dir / name
            if path.is_file():
                try:
                    with path.open(encoding="utf-8", errors="replace") as handle:
                        count = sum(1 for line in handle if line.strip())
                except OSError:
                    count = 0
                break
    cache[stem] = count
    return count


def _computed_total_steps(run: dict[str, Any], data_directory: Path, cache: dict[str, int]) -> int:
    """Same arithmetic as ``training.jobs._total_steps`` (read-only mirror)."""
    preset = run.get("preset") or {}
    rows = _dataset_row_count(str(run.get("dataset_stem") or ""), data_directory, cache)
    per_step = max(
        1,
        _positive_entry_int(preset.get("per_device_train_batch_size"), 1)
        * _positive_entry_int(preset.get("gradient_accumulation_steps"), 1),
    )
    epochs = _positive_entry_int(preset.get("epochs"), 1)
    return max(1, math.ceil(rows / per_step) * epochs) if rows else 0


def _eta_minutes(run: dict[str, Any], current: int, total: int) -> float | None:
    if not total or not current or not run.get("started_at"):
        return None
    try:
        started = datetime.fromisoformat(str(run["started_at"]).replace("Z", "+00:00"))
    except ValueError:
        return None
    if started.tzinfo is None:
        return None
    elapsed = (datetime.now(UTC) - started).total_seconds()
    if elapsed < 0:
        return None
    if current >= total:
        return 0.0
    return round(elapsed / current * (total - current) / 60, 1)


def _progress_summary(
    run: dict[str, Any],
    losses: list[dict[str, Any]],
    data_directory: Path,
    row_cache: dict[str, int],
) -> dict[str, Any]:
    current = 0
    last_loss: float | None = None
    if losses:
        last = losses[-1]
        current = _entry_int(last.get("step", last.get("current_steps", 0)))
        last_loss = _numeric(last.get("loss"))
    total = _computed_total_steps(run, data_directory, row_cache)
    if total == 0 and losses:
        total = _entry_int(losses[-1].get("total_steps", 0))
    return {
        "current_step": current,
        "total_steps": total,
        "eta_minutes": _eta_minutes(run, current, total),
        "last_loss": last_loss,
        "loss_count": len(losses),
    }


def _adapter_summary(output_dir_raw: Any) -> dict[str, Any]:
    usable = False
    size = 0
    root = contained_run_path(output_dir_raw)
    if root is not None:
        try:
            usable = adapter_is_complete(root)
            if usable:
                size = sum(path.stat().st_size for path in adapter_files(root))
        except OSError:
            usable, size = False, 0
    return {"usable": usable, "size_bytes": size}


def _checkpoints(output_dir_raw: Any) -> list[dict[str, Any]]:
    root = contained_run_path(output_dir_raw)
    if root is None:
        return []
    try:
        entries = list(root.iterdir())
    except OSError:
        return []
    checkpoints: list[dict[str, Any]] = []
    for entry in entries:
        match = _CHECKPOINT_RE.fullmatch(entry.name)
        if match is None or not entry.is_dir():
            continue
        try:
            resolved_entry = entry.resolve()
        except (OSError, RuntimeError):
            continue
        if not resolved_entry.is_relative_to(root):
            continue
        checkpoints.append(
            {
                "step": int(match.group(1)),
                "name": entry.name,
                "path": str(resolved_entry),
                "has_trainer_state": (resolved_entry / "trainer_state.json").is_file(),
            }
        )
    checkpoints.sort(key=lambda item: item["step"])
    return checkpoints


def _log_tail(log_path_raw: Any) -> list[str]:
    path = contained_run_path(log_path_raw)
    if path is None:
        return []
    try:
        size = path.stat().st_size
        with path.open("rb") as handle:
            if size > 64 * 1024:
                handle.seek(size - 64 * 1024)
            text = handle.read().decode("utf-8", errors="replace")
    except OSError:
        return []
    tail = redact_text("\n".join(text.splitlines()[-_LOG_TAIL_LINES:]), (), max_lines=_LOG_TAIL_LINES)
    return tail.splitlines() if tail else []


def _error_detail(log_path_raw: Any) -> str | None:
    """Last traceback block from the run log, redacted (for "Show details")."""
    path = contained_run_path(log_path_raw)
    if path is None:
        return None
    try:
        size = path.stat().st_size
        with path.open("rb") as handle:
            if size > 64 * 1024:
                handle.seek(size - 64 * 1024)
            text = handle.read().decode("utf-8", errors="replace")
    except OSError:
        return None
    start = text.rfind("Traceback (most recent call last):")
    if start < 0:
        return None
    block = "\n".join(text[start:].splitlines()[:30])
    return redact_text(block, (), max_lines=30, max_line_length=500) or None


def _batch_maps(conn: sqlite3.Connection, run_ids: list[int]) -> dict[str, Any]:
    """Scores/artifacts/exports/resume-lineage for a page of runs (one query each)."""
    maps: dict[str, Any] = {"scores": {}, "artifacts": {}, "exports": {}, "resumed_by": {}}
    if not run_ids:
        return maps
    placeholders = ", ".join("?" for _ in run_ids)
    score_rows = conn.execute(
        f"SELECT run_id, split, metrics_json, created_at FROM evaluation_scores "
        f"WHERE run_id IN ({placeholders}) AND status = 'succeeded' ORDER BY run_id, split",
        run_ids,
    ).fetchall()
    for run_id, split, metrics_json, created_at in score_rows:
        try:
            metrics = json.loads(str(metrics_json))
        except (TypeError, ValueError):
            continue
        if not isinstance(metrics, dict) or not isinstance(split, str):
            continue
        n_raw = metrics.get("n")
        maps["scores"].setdefault(int(run_id), {})[split] = {
            "n": n_raw if isinstance(n_raw, int) and not isinstance(n_raw, bool) else None,
            "pass_rate": _numeric(metrics.get("pass_rate")),
            "avg_f1": _numeric(metrics.get("avg_f1")),
            "scored_at": created_at,
        }
    artifact_rows = conn.execute(
        f"SELECT id, run_id, kind, path, size_bytes, sha256, created_at FROM artifacts "
        f"WHERE run_id IN ({placeholders}) ORDER BY run_id, id",
        run_ids,
    ).fetchall()
    for row in artifact_rows:
        record = dict(row)
        maps["artifacts"].setdefault(int(record["run_id"]), []).append(record)
    export_rows = conn.execute(
        f"SELECT id, run_id, kind, status, sha256, size_bytes, created_at FROM exports "
        f"WHERE run_id IN ({placeholders}) ORDER BY run_id, id DESC",
        run_ids,
    ).fetchall()
    for row in export_rows:
        record = dict(row)
        record.pop("run_id", None)
        maps["exports"].setdefault(int(row["run_id"]), []).append(record)
    lineage_rows = conn.execute(
        f"SELECT id, resume_of FROM runs WHERE resume_of IN ({placeholders}) ORDER BY id ASC",
        run_ids,
    ).fetchall()
    for child_id, parent_id in lineage_rows:
        maps["resumed_by"].setdefault(int(parent_id), []).append(int(child_id))
    return maps


def _enrich_item(
    row: Any,
    maps: dict[str, Any],
    *,
    data_directory: Path,
    row_cache: dict[str, int],
    include_detail: bool = False,
) -> dict[str, Any]:
    item = _base_item(row)
    run_id = int(item["id"])
    losses = _loss_entries(item.get("output_dir"))
    item["progress"] = _progress_summary(item, losses, data_directory, row_cache)
    item["scores"] = maps["scores"].get(run_id, {})
    item["artifacts"] = maps["artifacts"].get(run_id, [])
    item["adapter"] = _adapter_summary(item.get("output_dir"))
    item["exports"] = maps["exports"].get(run_id, [])
    item["resumed_by"] = maps["resumed_by"].get(run_id, [])
    item["lineage"] = {"resume_of": item.get("resume_of"), "resumed_by": item["resumed_by"]}
    if include_detail:
        item["losses"] = losses[-_DETAIL_LOSS_CAP:]
        item["losses_truncated"] = len(losses) > _DETAIL_LOSS_CAP
        item["log_tail"] = _log_tail(item.get("log_path"))
        item["error_detail"] = _error_detail(item.get("log_path"))
        item["checkpoints"] = _checkpoints(item.get("output_dir"))
        item["has_checkpoint"] = any(c.get("has_trainer_state") for c in item["checkpoints"])
        # No per-run hardware snapshot is stored today (snapshots are global,
        # append-only rows without a run link) — report that honestly.
        item["hardware_snapshot"] = None
    else:
        item["has_checkpoint"] = any(c.get("has_trainer_state") for c in _checkpoints(item.get("output_dir")))
    item["resumable"] = bool(
        item["has_checkpoint"] and item.get("status") in {"paused", "stopped", "interrupted", "failed"}
    )
    return item


def _where_clause(
    *,
    status: str | None,
    tier: str | None,
    repo_id: str | None,
    dataset_stem: str | None,
    query: str | None,
) -> tuple[str, list[Any]]:
    clauses: list[str] = []
    params: list[Any] = []
    for column, value in (
        ("status", status),
        ("tier", tier),
        ("repo_id", repo_id),
        ("dataset_stem", dataset_stem),
    ):
        if value is not None:
            clauses.append(f"{column} = ?")
            params.append(value)
    if query is not None:
        escaped = query.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_").lower()
        pattern = f"%{escaped}%"
        clauses.append(
            "(LOWER(repo_id) LIKE ? ESCAPE '\\' OR LOWER(dataset_stem) LIKE ? ESCAPE '\\' "
            "OR LOWER(status) LIKE ? ESCAPE '\\' OR LOWER(tier) LIKE ? ESCAPE '\\')"
        )
        params.extend([pattern] * 4)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    return where, params


def run_history(
    limit: int = 50,
    offset: int = 0,
    status: str | None = None,
    tier: str | None = None,
    repo_id: str | None = None,
    dataset_stem: str | None = None,
    query: str | None = None,
) -> dict[str, Any]:
    """Filtered, paginated run history: ``{items, total, limit, offset}``.

    ``limit`` must be an integer in 1..200 and ``offset`` an integer >= 0
    (booleans/floats/strings are rejected). ``status``/``tier`` must be known
    values when given; ``query`` is a case-insensitive substring matched
    against ``repo_id``, ``dataset_stem``, ``status`` and ``tier``. Ordering
    is deterministic: ``started_at`` DESC, ``id`` DESC.
    """
    limit, offset = _validate_pagination(limit, offset)
    status = _validate_optional_str(status, "status", allowed=_RUN_STATUSES)
    tier = _validate_optional_str(tier, "tier", allowed=_TIERS)
    repo_id = _validate_optional_str(repo_id, "repo_id")
    dataset_stem = _validate_optional_str(dataset_stem, "dataset_stem")
    if dataset_stem is not None and validate_dataset_stem(dataset_stem) is None:
        raise HistoryError("invalid_filter", "dataset_stem is not a safe dataset name.")
    query = _validate_optional_str(query, "query")
    where, params = _where_clause(status=status, tier=tier, repo_id=repo_id, dataset_stem=dataset_stem, query=query)
    data_directory = Path(str(get_settings()["data_directory"]))
    conn = connect()
    try:
        total = int(conn.execute(f"SELECT COUNT(*) FROM runs {where}", params).fetchone()[0])
        rows = conn.execute(
            f"SELECT * FROM runs {where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?",
            [*params, limit, offset],
        ).fetchall()
        maps = _batch_maps(conn, [int(row["id"]) for row in rows])
    finally:
        conn.close()
    row_cache: dict[str, int] = {}
    items = [_enrich_item(row, maps, data_directory=data_directory, row_cache=row_cache) for row in rows]
    return {"items": items, "total": total, "limit": limit, "offset": offset}


def run_detail(run_id: Any) -> dict[str, Any]:
    """One enriched run item plus losses/log tail/checkpoints (see module doc)."""
    run_id = require_int(
        run_id,
        "run_id",
        code="job_not_found",
        message="We couldn't find that training run.",
    )
    data_directory = Path(str(get_settings()["data_directory"]))
    conn = connect()
    try:
        row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        if row is None:
            raise HistoryError("job_not_found", "We couldn't find that training run.")
        maps = _batch_maps(conn, [run_id])
    finally:
        conn.close()
    return _enrich_item(row, maps, data_directory=data_directory, row_cache={}, include_detail=True)


def _validation_rates(conn: sqlite3.Connection) -> dict[int, float]:
    """Succeeded validation pass_rate per run (held-out is never read here)."""
    rows = conn.execute(
        "SELECT run_id, metrics_json FROM evaluation_scores WHERE split = 'validation' AND status = 'succeeded'"
    ).fetchall()
    rates: dict[int, float] = {}
    for run_id, metrics_json in rows:
        try:
            metrics = json.loads(str(metrics_json))
        except (TypeError, ValueError):
            continue
        if not isinstance(metrics, dict):
            continue
        # Best-run selection compares like with like: only similarity-scored
        # validation (the default, incl. legacy rows without a metric field)
        # counts; structure-scored pass rates are a different measure.
        if metrics.get("metric") not in (None, "similarity"):
            continue
        rate = _numeric(metrics.get("pass_rate"))
        if rate is not None:
            rates[int(run_id)] = rate
    return rates


def _best_by_rate(candidates: list[tuple[float, str, int]]) -> tuple[float, str, int] | None:
    """Highest rate; ties broken by latest ``started_at``, then highest id."""
    if not candidates:
        return None
    return max(candidates, key=lambda item: (item[0], item[1], item[2]))


def projects_summary() -> list[dict[str, Any]]:
    """Projects derived from runs grouped by ``dataset_stem`` (no new schema).

    Returns the projects as a list ordered by latest run activity
    (``started_at`` DESC, ``id`` DESC). Each project carries ``dataset_stem``,
    ``run_count``, per-status counts, the latest run id/status, the best
    succeeded-validation pass rate (and its run id), and the sorted model
    repo ids used.
    """
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT id, repo_id, dataset_stem, status, started_at FROM runs ORDER BY started_at DESC, id DESC"
        ).fetchall()
        rates = _validation_rates(conn)
    finally:
        conn.close()

    projects: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for row in rows:
        stem = str(row["dataset_stem"])
        project = projects.get(stem)
        if project is None:
            project = {
                "dataset_stem": stem,
                "run_count": 0,
                "statuses": {},
                "latest_run_id": int(row["id"]),
                "latest_status": row["status"],
                "best_validation_pass_rate": None,
                "best_validation_run_id": None,
                "models": set(),
                "_candidates": [],
            }
            projects[stem] = project
            order.append(stem)
        project["run_count"] += 1
        project["statuses"][row["status"]] = int(project["statuses"].get(row["status"], 0)) + 1
        project["models"].add(str(row["repo_id"]))
        rate = rates.get(int(row["id"]))
        if rate is not None:
            project["_candidates"].append((rate, str(row["started_at"] or ""), int(row["id"])))

    result: list[dict[str, Any]] = []
    for stem in order:
        project = projects[stem]
        best = _best_by_rate(project.pop("_candidates"))
        if best is not None:
            project["best_validation_pass_rate"] = best[0]
            project["best_validation_run_id"] = best[2]
        project["statuses"] = {k: project["statuses"][k] for k in sorted(project["statuses"])}
        project["models"] = sorted(project["models"])
        result.append(project)
    return result


def best_validation_run() -> dict[str, Any] | None:
    """Highest succeeded-validation run among completed runs, or ``None``.

    Selection reads only ``validation`` scores from ``completed`` runs —
    held-out scores are never consulted. Ties go to the latest run
    (``started_at`` DESC, then ``id`` DESC). The returned shape is the same
    as :func:`run_detail`.
    """
    conn = connect()
    try:
        rows = conn.execute(
            "SELECT r.id, r.started_at, es.metrics_json FROM runs r "
            "JOIN evaluation_scores es ON es.run_id = r.id "
            "WHERE r.status = 'completed' AND es.split = 'validation' AND es.status = 'succeeded'"
        ).fetchall()
    finally:
        conn.close()
    candidates: list[tuple[float, str, int]] = []
    for run_id, started_at, metrics_json in rows:
        try:
            metrics = json.loads(str(metrics_json))
        except (TypeError, ValueError):
            continue
        if not isinstance(metrics, dict):
            continue
        if metrics.get("metric") not in (None, "similarity"):
            continue
        rate = _numeric(metrics.get("pass_rate"))
        if rate is not None:
            candidates.append((rate, str(started_at or ""), int(run_id)))
    best = _best_by_rate(candidates)
    if best is None:
        return None
    return run_detail(best[2])

