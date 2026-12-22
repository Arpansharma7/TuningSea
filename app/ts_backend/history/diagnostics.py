"""Diagnostics bundle + log redaction (DESIGN slice 7).

The bundle is a zip written under ``<data_directory>/diagnostics/`` with three
entries: ``manifest.json``, ``summary.json`` and ``logs.txt``. It is built to be
safe to hand to a supporter:

- No secrets: environment tokens are never read for the bundle; log text is
  passed through :func:`redact_text`, which strips token-like patterns
  (``hf_...``, ``Bearer ...``, ``TOKEN=...``, long hex, JWTs), explicit
  caller-supplied secrets, home-directory prefixes and absolute paths
  (reduced to their basename) and caps every section.
- No dataset contents, prompts, answers or score rows: runs contribute only
  aggregates (score n/pass-rate/avg-F1 per split, export counts by status),
  and printed training examples (``input_ids:``/``inputs:``/decoded labels)
  are hidden from every log section by :func:`hide_dataset_examples`.
- No absolute paths: settings contribute only the mode and the data-directory
  basename; hardware is extracted through an allowlist (GPU name/VRAM/tier,
  RAM totals, OS/Python, disk free/total per root label, internet bool), so a
  raw ``collect_hardware()`` payload (which contains disk paths) is never
  dumped into the bundle.

JSON entries are deterministic (sorted keys). Failures raise
:class:`DiagnosticsError` with a stable ``code``.
"""

from __future__ import annotations

import hashlib
import json
import platform
import re
import sqlite3
import zipfile
from collections.abc import Iterable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from ..artifacts import contained_run_path
from ..observability.logging import get_logger
from ..storage.db import SCHEMA_VERSION, connect, resolve_data_dir
from ..system.hardware import collect_hardware
from ..system.health import APP_VERSION
from ..system.settings import get_settings
from ..training.presets import parse_stored_preset

logger = get_logger("diagnostics")

BUNDLE_VERSION = 1
ENTRIES = ("manifest.json", "summary.json", "logs.txt")

_MAX_LOG_LINES = 40
_MAX_LINE_CHARS = 500
_TAIL_BYTES = 64 * 1024
_MAX_RUN_SUMMARIES = 200
_MAX_LOG_REFS = 50

_REDACTED = "***"

_HF_TOKEN_RE = re.compile(r"\bhf_[A-Za-z0-9]{8,}\b")
_GITHUB_TOKEN_RE = re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b")
_OPENAI_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9]{16,}\b")
_BEARER_RE = re.compile(r"(?i)\bBearer\s+\S+")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b")
_LONG_HEX_RE = re.compile(r"\b[0-9a-fA-F]{32,}\b")
_SECRET_ASSIGNMENT_RE = re.compile(
    r"(?i)\b([A-Za-z0-9_]*(?:token|secret|password|passwd|api[_-]?key|authorization|credential)[A-Za-z0-9_]*"
    r"\s*[:=]\s*)\S+"
)
_WINDOWS_PATH_RE = re.compile(r"[A-Za-z]:[\\/][^\s\"'<>|]+")
_POSIX_PATH_RE = re.compile(r"(?<![\w:.\-/])/(?:[\w.\-]+/)+([\w.\-]+)")

# LlamaFactory prints one decoded training example into train.log
# ("training example:" followed by input_ids/inputs/label_ids/labels fields,
# each with multi-line content). That is dataset text and must never reach
# the activity log or a diagnostics bundle.
_DATASET_FIELD_RE = re.compile(
    r"^(chosen_input_ids|rejected_input_ids|chosen_label_ids|rejected_label_ids|chosen_inputs|"
    r"rejected_inputs|chosen_labels|rejected_labels|input_ids|label_ids|attention_mask|inputs|labels):\s*(.*)$"
)
_BARE_ID_LIST_RE = re.compile(r"^\[[\d\s,\-]+\]$")
_LOG_LINE_RE = re.compile(
    r"^\[(INFO|WARNING|ERROR|DEBUG)\||^Traceback |^Loading weights|^Writing|^W\d{4} |^\{'loss'|^loss[: ]"
)


def hide_dataset_examples(text: str) -> str:
    """Replace printed training-example blocks with ``[hidden]`` placeholders.

    Hiding starts at a ``training example:``/``eval example:`` header or any
    known field line (``input_ids:``, ``inputs:``, ``label_ids:``, ``labels:``
    and the chosen/rejected variants) and continues until the next real log
    line. A bare ``[1, 2, 3]`` token-id list is hidden wherever it appears,
    which also covers log tails that were sliced mid-example.
    """
    out: list[str] = []
    hiding = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped in ("training example:", "eval example:"):
            out.append("[example hidden]")
            hiding = True
            continue
        field = _DATASET_FIELD_RE.match(stripped)
        if field:
            out.append(f"{field.group(1)}: [hidden]")
            hiding = True
            continue
        if hiding:
            if _LOG_LINE_RE.match(stripped) or stripped.startswith('File "'):
                hiding = False
                out.append(line)
            continue
        if _BARE_ID_LIST_RE.match(stripped):
            out.append("[hidden]")
            continue
        out.append(line)
    return "\n".join(out)


class DiagnosticsError(ValueError):
    """A plain-language diagnostics failure with a stable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _home_variants() -> list[str]:
    try:
        home = str(Path.home())
    except (OSError, RuntimeError):
        return []
    variants = {home, home.replace("\\", "/"), home.replace("/", "\\")}
    return sorted((v for v in variants if len(v) >= 3), key=len, reverse=True)


def _basename_of(raw_path: str) -> str:
    cleaned = raw_path.rstrip("\\/").replace("\\", "/")
    name = cleaned.rsplit("/", 1)[-1]
    return name or _REDACTED


def redact_text(
    text: str,
    secrets: Iterable[str] = (),
    *,
    max_lines: int = _MAX_LOG_LINES,
    max_line_length: int = _MAX_LINE_CHARS,
) -> str:
    """Redact one text section and cap its size.

    Replaces, in order: explicit ``secrets`` strings supplied by the caller,
    token-like patterns (``hf_...``, GitHub/OpenAI-style keys, ``Bearer ...``,
    JWTs, ``TOKEN=...``-style assignments, long hex strings), home-directory
    prefixes (``~``) and any remaining absolute Windows/POSIX paths (reduced
    to their basename). At most the last ``max_lines`` lines are kept, each
    truncated to ``max_line_length`` characters. Secret values are never
    returned or included anywhere — they are only used as needles.
    """
    if text is None:
        return ""
    if not isinstance(text, str):
        text = str(text)
    redacted = hide_dataset_examples(text.replace("\x00", " "))
    needles = sorted({s for s in secrets if isinstance(s, str) and s}, key=len, reverse=True)
    for needle in needles:
        redacted = redacted.replace(needle, _REDACTED)
    for variant in _home_variants():
        redacted = re.sub(re.escape(variant), "~", redacted, flags=re.IGNORECASE)
    redacted = _HF_TOKEN_RE.sub(_REDACTED, redacted)
    redacted = _GITHUB_TOKEN_RE.sub(_REDACTED, redacted)
    redacted = _OPENAI_KEY_RE.sub(_REDACTED, redacted)
    redacted = _BEARER_RE.sub("Bearer " + _REDACTED, redacted)
    redacted = _JWT_RE.sub(_REDACTED, redacted)
    redacted = _SECRET_ASSIGNMENT_RE.sub(r"\1" + _REDACTED, redacted)
    redacted = _LONG_HEX_RE.sub(_REDACTED, redacted)
    redacted = _WINDOWS_PATH_RE.sub(lambda m: _basename_of(m.group(0)), redacted)
    redacted = _POSIX_PATH_RE.sub(r"\1", redacted)
    lines = redacted.splitlines()
    max_lines = max(0, int(max_lines))
    max_line_length = max(0, int(max_line_length))
    if len(lines) > max_lines:
        lines = lines[-max_lines:] if max_lines else []
    return "\n".join(line[:max_line_length] for line in lines)


def _int_or_none(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value == value and value not in (float("inf"), float("-inf")):
        return int(value)
    return None


def _float_or_none(value: Any) -> float | int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value if value == value and value not in (float("inf"), float("-inf")) else None


def _str_or_none(value: Any) -> str | None:
    return value if isinstance(value, str) and value else None


def _sanitize_hardware(payload: Any) -> dict[str, Any]:
    """Allowlist-extract the bundle-safe hardware summary (never raw paths)."""
    if not isinstance(payload, dict):
        payload = {}
    gpu_raw = payload.get("gpu")
    gpu: dict[str, Any] = gpu_raw if isinstance(gpu_raw, dict) else {}
    machine_sense_raw = payload.get("machine_sense")
    machine_sense: dict[str, Any] = machine_sense_raw if isinstance(machine_sense_raw, dict) else {}
    ram_raw = payload.get("ram")
    ram: dict[str, Any] = ram_raw if isinstance(ram_raw, dict) else {}
    os_raw = payload.get("os")
    os_info: dict[str, Any] = os_raw if isinstance(os_raw, dict) else {}
    disk_raw = payload.get("disk")
    disk: dict[str, Any] = disk_raw if isinstance(disk_raw, dict) else {}
    disk_summary: dict[str, Any] = {}
    for label in ("data_directory", "app_data", "model_cache"):
        entry = disk.get(label)
        if isinstance(entry, dict):
            disk_summary[label] = {
                "free_bytes": _int_or_none(entry.get("free_bytes")),
                "total_bytes": _int_or_none(entry.get("total_bytes")),
            }
    internet = payload.get("internet")
    if isinstance(internet, dict):
        online = bool(internet.get("online"))
    elif isinstance(internet, bool):
        online = internet
    else:
        online = False
    return {
        "gpu": {
            "name": _str_or_none(gpu.get("name")),
            "present": bool(gpu.get("present")),
            "vram_total_bytes": _int_or_none(gpu.get("vram_total_bytes")),
            "vram_free_bytes": _int_or_none(gpu.get("vram_free_bytes")),
            "cuda_available": bool(gpu.get("cuda_available")),
        },
        "tier": _str_or_none(machine_sense.get("tier")),
        "unverified": bool(machine_sense.get("unverified", True)),
        "ram": {
            "total_bytes": _int_or_none(ram.get("total_bytes")),
            "available_bytes": _int_or_none(ram.get("available_bytes")),
        },
        "os": {key: _str_or_none(os_info.get(key)) for key in ("system", "release", "version", "machine")},
        "python": platform.python_version(),
        "disk": disk_summary,
        "internet": online,
    }


def _latest_snapshot_payload() -> dict[str, Any] | None:
    try:
        conn = connect()
        try:
            row = conn.execute("SELECT payload FROM hardware_snapshot ORDER BY id DESC LIMIT 1").fetchone()
        finally:
            conn.close()
    except Exception:  # noqa: BLE001 - hardware detail must never fail the bundle
        return None
    if row is None:
        return None
    try:
        payload = json.loads(str(row[0]))
    except (TypeError, ValueError):
        return None
    return payload if isinstance(payload, dict) else None


def _hardware_summary() -> dict[str, Any]:
    try:
        payload = collect_hardware()
    except Exception:  # noqa: BLE001 - degrade to the last stored snapshot
        logger.warning("live hardware collection failed; using last snapshot", extra={"extra": {}})
        payload = _latest_snapshot_payload()
    return _sanitize_hardware(payload)


def _stem_hash(stem: Any) -> str:
    return hashlib.sha256(str(stem or "").encode("utf-8")).hexdigest()[:16]


def _score_aggregates(conn: sqlite3.Connection) -> dict[int, dict[str, Any]]:
    """Succeeded score aggregates per run/split — rows are never selected whole."""
    rows = conn.execute(
        "SELECT run_id, split, metrics_json FROM evaluation_scores WHERE status = 'succeeded'"
    ).fetchall()
    aggregates: dict[int, dict[str, Any]] = {}
    for run_id, split, metrics_json in rows:
        try:
            metrics = json.loads(str(metrics_json))
        except (TypeError, ValueError):
            continue
        if not isinstance(metrics, dict) or not isinstance(split, str):
            continue
        entry = {
            "metric": metrics.get("metric") if isinstance(metrics.get("metric"), str) else "similarity",
            "n": _int_or_none(metrics.get("n")),
            "pass_rate": _float_or_none(metrics.get("pass_rate")),
            "avg_f1": _float_or_none(metrics.get("avg_f1")),
        }
        aggregates.setdefault(int(run_id), {})[split] = entry
    return aggregates


def _export_aggregates(conn: sqlite3.Connection) -> dict[int, dict[str, Any]]:
    rows = conn.execute("SELECT run_id, status FROM exports ORDER BY run_id, id").fetchall()
    aggregates: dict[int, dict[str, Any]] = {}
    for run_id, status in rows:
        bucket = aggregates.setdefault(int(run_id), {"count": 0, "by_status": {}})
        bucket["count"] += 1
        key = str(status)
        bucket["by_status"][key] = int(bucket["by_status"].get(key, 0)) + 1
    for bucket in aggregates.values():
        bucket["by_status"] = {k: bucket["by_status"][k] for k in sorted(bucket["by_status"])}
    return aggregates


def _project_counts(conn: sqlite3.Connection) -> dict[str, int]:
    """Project counts only (A6): names/goals are user text and never bundled."""
    try:
        total = int(conn.execute("SELECT COUNT(*) FROM projects").fetchone()[0])
        archived = int(conn.execute("SELECT COUNT(*) FROM projects WHERE archived != 0").fetchone()[0])
    except sqlite3.Error:  # pre-v5 database
        return {"total": 0, "archived": 0}
    return {"total": total, "archived": archived}


def _count_by_status(conn: sqlite3.Connection, table: str) -> dict[str, int]:
    rows = conn.execute(f"SELECT status, COUNT(*) FROM {table} GROUP BY status").fetchall()
    counts = {str(status): int(count) for status, count in rows}
    return {key: counts[key] for key in sorted(counts)}


def _load_run_summaries(conn: sqlite3.Connection) -> tuple[list[dict[str, Any]], list[tuple[int, str]], bool]:
    """Aggregate-only run summaries plus (id, log_path) refs for the log section.

    ``log_path``/``output_dir`` and score rows never enter the summaries; the
    log section reads the files itself and only writes redacted tails.
    """
    total_runs = int(conn.execute("SELECT COUNT(*) FROM runs").fetchone()[0])
    rows = conn.execute(
        "SELECT id, status, repo_id, dataset_stem, tier, quantization, preset_json, "
        "started_at, finished_at, exit_code, error_code, log_path FROM runs ORDER BY id DESC LIMIT ?",
        (_MAX_RUN_SUMMARIES,),
    ).fetchall()
    rows = list(reversed(rows))
    truncated = total_runs > len(rows)
    scores = _score_aggregates(conn)
    exports = _export_aggregates(conn)
    summaries: list[dict[str, Any]] = []
    log_refs: list[tuple[int, str]] = []
    for row in rows:
        run_id = int(row["id"])
        # The bundle must not weaken the stored-preset contract: corrupt or
        # legacy presets are null here, flagged by preset_valid below.
        preset = parse_stored_preset(row["preset_json"], row["tier"])
        summaries.append(
            {
                "id": run_id,
                "status": row["status"],
                "repo_id": row["repo_id"],
                "dataset_stem_hash": _stem_hash(row["dataset_stem"]),
                "tier": row["tier"],
                "quantization": row["quantization"],
                "preset": preset,
                "preset_valid": preset is not None,
                "started_at": row["started_at"],
                "finished_at": row["finished_at"],
                "exit_code": row["exit_code"],
                "error_code": row["error_code"],
                "scores": scores.get(run_id, {}),
                "exports": exports.get(run_id, {"count": 0, "by_status": {}}),
            }
        )
        log_refs.append((run_id, str(row["log_path"] or "")))
    return summaries, log_refs[-_MAX_LOG_REFS:], truncated


def _tail_lines(path: Path, max_lines: int = _MAX_LOG_LINES, max_bytes: int = _TAIL_BYTES) -> list[str]:
    try:
        size = path.stat().st_size
        if size <= max_bytes:
            text = path.read_text(encoding="utf-8", errors="replace")
        else:
            with path.open("rb") as handle:
                handle.seek(size - max_bytes)
                text = handle.read().decode("utf-8", errors="replace")
    except OSError:
        return []
    lines = text.splitlines()
    return lines[-max_lines:] if max_lines else []


def _app_log_files(data_directory: Path) -> list[Path]:
    seen: set[Path] = set()
    files: list[Path] = []
    for base in (data_directory / "logs", resolve_data_dir() / "logs"):
        try:
            resolved = base.resolve()
        except OSError:
            continue
        if resolved in seen or not base.is_dir():
            continue
        seen.add(resolved)
        files.extend(sorted(p for p in base.glob("*.log") if p.is_file()))
    return files[:3]


def _build_logs_text(data_directory: Path, log_refs: list[tuple[int, str]]) -> str:
    sections: list[str] = []
    app_logs = _app_log_files(data_directory)
    if app_logs:
        for path in app_logs:
            tail = redact_text("\n".join(_tail_lines(path)))
            sections.append(f"== app log: {path.name} ==\n{tail or '(empty)'}")
    else:
        sections.append("== app logs ==\n(no app log file available)")
    for run_id, log_path in log_refs:
        tail = ""
        contained = contained_run_path(log_path) if log_path else None
        if contained is not None:
            tail = redact_text("\n".join(_tail_lines(contained)))
        sections.append(f"== run {run_id} train.log ==\n{tail or '(no train log available)'}")
    return "\n\n".join(sections) + "\n"


def _deterministic_json(payload: Any) -> str:
    return json.dumps(payload, sort_keys=True, indent=2, ensure_ascii=False) + "\n"


def _file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def build_diagnostics_bundle() -> dict[str, Any]:
    """Write a diagnostics zip under ``<data_directory>/diagnostics/``.

    Returns ``{path, size_bytes, sha256, entries, created_at}``. Raises
    :class:`DiagnosticsError` (``diagnostics_failed`` when the bundle cannot
    be prepared, ``bundle_write_failed`` when it cannot be written).
    """
    now = datetime.now(UTC)
    created_at = now.isoformat()
    try:
        settings = get_settings()
        data_directory = Path(str(settings["data_directory"]))
        mode = str(settings.get("mode") or "simple")
        conn = connect()
        try:
            runs_by_status = _count_by_status(conn, "runs")
            exports_by_status = _count_by_status(conn, "exports")
            project_counts = _project_counts(conn)
            run_summaries, log_refs, runs_truncated = _load_run_summaries(conn)
        finally:
            conn.close()
    except Exception as exc:  # noqa: BLE001 - plain error for the caller, cause chained
        raise DiagnosticsError(
            "diagnostics_failed",
            "Diagnostics could not be prepared. Restart the app and try again.",
        ) from exc

    manifest = {
        "bundle_version": BUNDLE_VERSION,
        "created_at": created_at,
        "app_version": APP_VERSION,
        "backend_version": APP_VERSION,
        "schema_version": SCHEMA_VERSION,
    }
    summary = {
        "created_at": created_at,
        "mode": mode,
        "settings": {
            "mode": mode,
            "data_directory_name": data_directory.name or data_directory.anchor or "root",
        },
        "counts": {
            "runs_by_status": runs_by_status,
            "exports_by_status": exports_by_status,
            "runs_included": len(run_summaries),
            "runs_truncated": runs_truncated,
            "projects": project_counts,
        },
        "hardware": _hardware_summary(),
        "runs": run_summaries,
    }
    logs_text = _build_logs_text(data_directory, log_refs)
    contents = {
        "manifest.json": _deterministic_json(manifest),
        "summary.json": _deterministic_json(summary),
        "logs.txt": logs_text,
    }

    out_dir = data_directory / "diagnostics"
    bundle_path: Path | None = None
    staging_path: Path | None = None
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        stamp = now.strftime("%Y%m%dT%H%M%S%fZ")
        bundle_path = out_dir / f"diagnostics-{stamp}.zip"
        counter = 1
        while bundle_path.exists():
            bundle_path = out_dir / f"diagnostics-{stamp}-{counter}.zip"
            counter += 1
        staging_path = out_dir / f".staging-{stamp}-{counter}.zip"
        with zipfile.ZipFile(staging_path, "w", zipfile.ZIP_DEFLATED) as archive:
            for name in ENTRIES:
                archive.writestr(name, contents[name])
        staging_path.replace(bundle_path)
        size_bytes = int(bundle_path.stat().st_size)
        sha256 = _file_sha256(bundle_path)
    except OSError as exc:
        if staging_path is not None:
            try:
                staging_path.unlink(missing_ok=True)
            except OSError:
                pass
        raise DiagnosticsError(
            "bundle_write_failed",
            "Diagnostics could not be saved. Check free disk space and try again.",
        ) from exc
    logger.info(
        "diagnostics bundle created",
        extra={"extra": {"size_bytes": size_bytes, "entries": list(ENTRIES)}},
    )
    return {
        "path": str(bundle_path),
        "size_bytes": size_bytes,
        "sha256": sha256,
        "entries": list(ENTRIES),
        "created_at": created_at,
    }
