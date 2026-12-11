"""Measure fresh packaged install -> backend ready -> first training start.

Downloads are reported separately (plan sizes only, nothing is downloaded):
the script boots the *packaged* backend beside a fresh app-data directory,
times health/hardware/preflight, then makes one training-start attempt and
times how quickly the backend reaches a started (or cleanly preflight-
rejected) run. All sizes/counts/timeouts come from CLI arguments — this
script intentionally contains no measurement constants of its own.

Usage:
    uv run python scripts/measure_install_to_train.py \
        --exe "out/TuningSea Studio-win32-x64/TuningSea Studio.exe" \
        --timeout-s 120 [--repo-id OWNER/model] [--dataset-stem NAME] \
        [--data-dir PATH] [--keep-data] [--out report.json]
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


def parse_ready_port(line: str) -> int | None:
    text = line.strip()
    if text.startswith("TS_READY "):
        try:
            return int(text.split(" ", 1)[1])
        except ValueError:
            return None
    return None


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


def _timed(label: str, fn: Any) -> tuple[float, Any]:
    start = time.monotonic()
    result = fn()
    return round(time.monotonic() - start, 3), result


def measure(args: argparse.Namespace) -> dict[str, Any]:
    exe = Path(args.exe).resolve()
    resources = exe.parent / "resources"
    bundled_python = resources / "runtime" / "python" / "python.exe"
    if not bundled_python.is_file():
        raise SystemExit(f"bundled Python not found at {bundled_python} (build the installer first)")
    created_data_dir = args.data_dir is None
    data_dir = Path(args.data_dir).resolve() if args.data_dir else Path(tempfile.mkdtemp(prefix="tuningsea-measure-"))
    data_dir.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe()
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PYTHON") and not key.upper().startswith("TS_")
    }
    env.update({"TS_TOKEN": token, "TS_PORT": "0", "TS_DATA_DIR": str(data_dir), "PYTHONUTF8": "1"})
    proc = subprocess.Popen(
        [str(bundled_python), "-I", "-X", "utf8", "-m", "ts_backend"],
        cwd=str(resources),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    report: dict[str, Any] = {"exe": str(exe), "data_dir": str(data_dir), "steps": {}}
    try:
        boot_start = time.monotonic()
        lines: list[str] = []

        def _reader() -> None:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.append(line)

        reader = threading.Thread(target=_reader, daemon=True)
        reader.start()
        deadline = boot_start + float(args.timeout_s)
        port: int | None = None
        while time.monotonic() < deadline:
            for line in lines:
                port = parse_ready_port(line)
                if port is not None:
                    break
            if port is not None or proc.poll() is not None:
                break
            time.sleep(0.05)
        if port is None:
            tail = "".join(lines[-20:])
            raise SystemExit(f"backend did not become ready within timeout; output tail:\n{tail}")
        report["steps"]["boot_to_ready_s"] = round(time.monotonic() - boot_start, 3)
        base = f"http://127.0.0.1:{port}"

        elapsed, health_result = _timed("health", lambda: _http("GET", f"{base}/v1/system/health", token))
        report["steps"]["health_s"] = elapsed
        health = health_result[1] if isinstance(health_result, tuple) else {}
        report["health"] = {k: health.get(k) for k in ("status", "schema_version", "bind")}

        elapsed, _hw = _timed("hardware", lambda: _http("GET", f"{base}/v1/system/hardware", token))
        report["steps"]["hardware_s"] = elapsed

        elapsed, runtime_result = _timed("runtime_status", lambda: _http("GET", f"{base}/v1/system/runtime", token))
        runtime = runtime_result[1] if isinstance(runtime_result, tuple) else {}
        report["steps"]["runtime_status_s"] = elapsed
        plan = (runtime or {}).get("plan") or {}
        report["downloads_separate"] = {
            "measured": False,
            "missing_packages": plan.get("missing"),
            "bytes_to_download": plan.get("total_bytes"),
            "note": (
                "Downloads are excluded from install-to-first-run timing per DESIGN section 10; "
                "sizes are the runtime plan totals at boot."
            ),
        }

        repo_id = args.repo_id
        if not repo_id:
            _status, catalog = _http("GET", f"{base}/v1/system/models", token)
            models = (catalog or {}).get("models") or []
            repo_id = models[0]["id"] if models else "unknown"
        stem = args.dataset_stem or "missing-dataset"
        start_start = time.monotonic()
        status, payload = _http(
            "POST",
            f"{base}/v1/system/training/start",
            token,
            {"repo_id": repo_id, "dataset_stem": stem, "tier": "low", "overrides": {}},
        )
        report["steps"]["first_start_attempt_s"] = round(time.monotonic() - start_start, 3)
        report["first_start"] = {"http_status": status, "repo_id": repo_id, "dataset_stem": stem}
        error = (payload or {}).get("error") or {}
        if status == 200 and isinstance(payload, dict) and payload.get("id"):
            report["first_start"]["outcome"] = "started"
            report["first_start"]["job_id"] = payload["id"]
            # Leave the job paused cleanly; full-run duration is the benchmark script's job.
            _http("POST", f"{base}/v1/system/training/stop", token, {"job_id": payload["id"], "pause": True})
        else:
            report["first_start"]["outcome"] = "preflight_rejected"
            report["first_start"]["error_code"] = error.get("code")
        return report
    finally:
        try:
            if "port" in locals() and port:
                _http("POST", f"http://127.0.0.1:{port}/v1/system/shutdown", token, {})
        except Exception:  # noqa: BLE001 - cleanup must not mask the report
            pass
        try:
            proc.terminate()
            proc.wait(timeout=float(args.timeout_s))
        except Exception:  # noqa: BLE001
            proc.kill()
        if created_data_dir and not args.keep_data:
            shutil.rmtree(data_dir, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--exe", required=True, help="Packaged TuningSea Studio.exe path")
    parser.add_argument("--timeout-s", required=True, type=float, help="Boot/shutdown timeout in seconds")
    parser.add_argument(
        "--repo-id", default=None, help="Model repo id for the start attempt (default: first catalog entry)"
    )
    parser.add_argument(
        "--dataset-stem", default=None, help="Dataset stem for the start attempt (default: a missing dataset)"
    )
    parser.add_argument("--data-dir", default=None, help="Fresh app-data directory (default: temporary, removed after)")
    parser.add_argument("--keep-data", action="store_true", help="Keep the temporary data directory")
    parser.add_argument("--out", default=None, help="Also write the JSON report to this file")
    args = parser.parse_args()
    report = measure(args)
    text = json.dumps(report, indent=2)
    print(text)
    if args.out:
        Path(args.out).write_text(text + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
