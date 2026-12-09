"""DESIGN section 10 benchmark: repeated QLoRA runs, best on validation,
held-out scored exactly once — for a machine that can actually fit the model.

This script contains NO hard-coded benchmark numbers: the model, dataset
split counts, run cap, tier, epochs/learning-rate and timeouts are required
CLI arguments (the DESIGN targets are supplied by the operator, e.g.
--repo-id mistralai/Mistral-7B-Instruct-v0.3 with the section-10 counts).
Nothing trains unless --confirm is passed; without it the script only
validates split counts + model install state and prints the plan. Do not
run this on a machine whose GPU cannot fit the model in 4-bit (it will
fail honestly in preflight, but waste the download).

Usage (dry validation only):
    uv run python scripts/bench_mistral_qlora.py \
        --base-url http://127.0.0.1:PORT --token "$env:TS_TOKEN" \
        --repo-id OWNER/model --data-dir PATH \
        --train-count N --validation-count N --held-out-count N \
        --max-runs N --timeout-s SECONDS [--tier low] [--confirm] [--out report.json]

The dataset must already be imported through the app (split files under
<data-dir>/datasets/<stem>-train.jsonl etc.); counts are verified by
streaming the files, never assumed. Model download is a separate, consented
step in the app — the script exits with instructions if it is missing.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

SPLIT_SUFFIXES = {"train": "-train.jsonl", "validation": "-validation.jsonl", "held_out": "-held-out.jsonl"}


def count_rows(path: Path) -> int:
    """Non-empty lines in a JSONL split file (streamed)."""
    count = 0
    with path.open(encoding="utf-8", errors="replace") as handle:
        for line in handle:
            if line.strip():
                count += 1
    return count


def split_counts(data_dir: Path, stem: str) -> dict[str, int | None]:
    datasets = Path(data_dir) / "datasets"
    counts: dict[str, int | None] = {}
    for split, suffix in SPLIT_SUFFIXES.items():
        path = datasets / f"{stem}{suffix}"
        counts[split] = count_rows(path) if path.is_file() else None
    return counts


def validate_split_counts(actual: dict[str, int | None], expected: dict[str, int]) -> None:
    problems = []
    for split, want in expected.items():
        got = actual.get(split)
        if got is None:
            problems.append(f"{split}: file missing (expected {want} rows)")
        elif got != want:
            problems.append(f"{split}: expected {want} rows, found {got}")
    if problems:
        raise ValueError("dataset split counts do not match the benchmark arguments: " + "; ".join(problems))


def choose_best(runs: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Best completed run by validation pass rate; ties go to the latest run."""
    candidates = [r for r in runs if r.get("status") == "completed" and r.get("validation_pass_rate") is not None]
    if not candidates:
        return None
    return max(
        candidates,
        key=lambda r: (float(r["validation_pass_rate"]), str(r.get("started_at") or ""), int(r.get("id") or 0)),
    )


def heldout_action(scores: dict[str, Any] | None) -> str:
    """Held-out is scored once: reuse a saved score, never re-score."""
    if scores and isinstance(scores.get("held_out"), dict):
        return "already_scored"
    return "score_once"


def _http(method: str, url: str, token: str, body: dict[str, Any] | None = None) -> tuple[int, Any]:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    request = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, json.loads(response.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, json.loads(raw or "{}")
        except ValueError:
            return exc.code, {"raw": raw}


def _poll_job(base: str, token: str, job_id: int, timeout_s: float) -> dict[str, Any]:
    deadline = time.monotonic() + timeout_s
    last: dict[str, Any] = {}
    while time.monotonic() < deadline:
        status, payload = _http("GET", f"{base}/v1/system/training/job?id={job_id}", token)
        if status == 200 and isinstance(payload, dict):
            last = payload
            if str(payload.get("status")) in {"completed", "failed", "paused", "stopped", "interrupted"}:
                return last
        time.sleep(1)
    raise TimeoutError(f"training job {job_id} did not finish within {timeout_s}s (last status: {last.get('status')})")


def run_benchmark(args: argparse.Namespace) -> dict[str, Any]:
    base = args.base_url.rstrip("/")
    token = args.token or os.environ.get("TS_TOKEN", "")
    if not token:
        raise SystemExit("--token or TS_TOKEN env var is required")
    expected = {"train": args.train_count, "validation": args.validation_count, "held_out": args.held_out_count}
    actual = split_counts(Path(args.data_dir), args.dataset_stem)
    validate_split_counts(actual, expected)

    _status, download = _http("GET", f"{base}/v1/system/models/download", token)
    installed = ((download or {}).get("installed") or {}).get(args.repo_id) or {}
    if not installed.get("downloaded"):
        raise SystemExit(
            f"model {args.repo_id} is not downloaded yet; download it in the app first "
            "(downloads are reported separately from benchmark timing)"
        )

    plan = {
        "repo_id": args.repo_id,
        "dataset_stem": args.dataset_stem,
        "split_counts": actual,
        "max_runs": args.max_runs,
        "tier": args.tier,
        "confirm": bool(args.confirm),
    }
    if not args.confirm:
        return {"plan_only": True, "plan": plan, "note": "Pass --confirm to actually train. Nothing was started."}

    overrides: dict[str, Any] = {}
    if args.epochs is not None:
        overrides["epochs"] = args.epochs
    if args.learning_rate is not None:
        overrides["learning_rate"] = args.learning_rate

    runs: list[dict[str, Any]] = []
    for _ in range(int(args.max_runs)):
        status, payload = _http(
            "POST",
            f"{base}/v1/system/training/start",
            token,
            {"repo_id": args.repo_id, "dataset_stem": args.dataset_stem, "tier": args.tier, "overrides": overrides},
        )
        if status != 200 or not isinstance(payload, dict) or not payload.get("id"):
            runs.append({"status": "rejected", "http_status": status, "error": (payload or {}).get("error")})
            break
        job = _poll_job(base, token, int(payload["id"]), float(args.timeout_s))
        entry: dict[str, Any] = {
            "id": job.get("id"),
            "status": job.get("status"),
            "started_at": job.get("started_at"),
            "finished_at": job.get("finished_at"),
            "last_loss": (job.get("progress") or {}).get("last_loss"),
            "validation_pass_rate": None,
        }
        if entry["status"] == "completed":
            s_status, scored = _http(
                "POST", f"{base}/v1/system/evaluation/score", token, {"run_id": entry["id"], "split": "validation"}
            )
            if s_status == 200 and isinstance(scored, dict):
                entry["validation_pass_rate"] = scored.get("pass_rate")
                entry["validation_n"] = scored.get("n")
            else:
                entry["validation_error"] = (scored or {}).get("error")
        runs.append(entry)

    best = choose_best(runs)
    held_out: dict[str, Any] = {"action": "skipped_no_completed_run"}
    if best is not None:
        _s, scores_payload = _http("GET", f"{base}/v1/system/evaluation/scores?id={best['id']}", token)
        scores = (scores_payload or {}).get("scores") if isinstance(scores_payload, dict) else None
        action = heldout_action(scores if isinstance(scores, dict) else None)
        if action == "already_scored":
            held_out = {"action": action, "score": (scores or {}).get("held_out")}
        else:
            h_status, held = _http(
                "POST", f"{base}/v1/system/evaluation/score", token, {"run_id": best["id"], "split": "held_out"}
            )
            held_out = {
                "action": action,
                "http_status": h_status,
                "score": held if h_status == 200 else (held or {}).get("error"),
            }
    return {"plan": plan, "runs": runs, "best_run_id": best.get("id") if best else None, "held_out": held_out}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", required=True, help="Backend base URL, e.g. http://127.0.0.1:PORT")
    parser.add_argument("--token", default=None, help="Per-launch backend token (or TS_TOKEN env)")
    parser.add_argument("--repo-id", required=True, help="Allowlisted model repo id")
    parser.add_argument("--data-dir", required=True, help="App data directory holding datasets/")
    parser.add_argument("--dataset-stem", required=True, help="Imported dataset stem")
    parser.add_argument("--train-count", required=True, type=int)
    parser.add_argument("--validation-count", required=True, type=int)
    parser.add_argument("--held-out-count", required=True, type=int)
    parser.add_argument("--max-runs", required=True, type=int)
    parser.add_argument("--timeout-s", required=True, type=float)
    parser.add_argument("--tier", default="low", help="Requested preset tier (backend caps to measured hardware)")
    parser.add_argument("--epochs", type=int, default=None)
    parser.add_argument("--learning-rate", type=float, default=None)
    parser.add_argument(
        "--confirm", action="store_true", help="Actually train. Without this, only validation/plan output."
    )
    parser.add_argument("--out", default=None, help="Also write the JSON report to this file")
    args = parser.parse_args()
    report = run_benchmark(args)
    text = json.dumps(report, indent=2)
    print(text)
    if args.out:
        Path(args.out).write_text(text + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
