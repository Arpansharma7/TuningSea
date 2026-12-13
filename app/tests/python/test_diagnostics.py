"""Slice 7 diagnostics: bundle contents, redaction, secret/dataset exclusion."""

from __future__ import annotations

import hashlib
import json
import zipfile
from pathlib import Path

import pytest

from ts_backend.history import diagnostics
from ts_backend.storage import db
from ts_backend.system.settings import update_settings
from ts_backend.training.presets import PRESETS

HF_SECRET = "hf_SYNTHETICSECRET1234567890abcdefghij"
TS_SECRET = "synthetic-ts-token-value-123456"
LONG_HEX = "abcdef0123456789" * 4
PROMPT_SECRET = "SYNTHETIC-PROMPT-SECRET-42"
ANSWER_SECRET = "SYNTHETIC-ANSWER-SECRET-42"
DATASET_SECRET = "SYNTHETIC-DATASET-SECRET-42"


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def fake_hardware(data_dir: Path) -> dict:
    return {
        "gpu": {
            "name": "TestGPU 8GB",
            "present": True,
            "vram_total_bytes": 8 * 1024**3,
            "vram_free_bytes": 7 * 1024**3,
            "cuda_available": True,
        },
        "ram": {"total_bytes": 16 * 1024**3, "available_bytes": 9 * 1024**3},
        "os": {"system": "Windows", "release": "11", "version": "10.0.1", "machine": "AMD64"},
        "disk": {
            "data_directory": {"path": str(data_dir / "secret-home"), "free_bytes": 100, "total_bytes": 200},
            "app_data": {"path": str(data_dir / "app-secret"), "free_bytes": 300, "total_bytes": 400},
        },
        "internet": {"online": True},
        "machine_sense": {"tier": "medium", "unverified": True},
    }


def install_fake_hardware(monkeypatch, data_dir: Path) -> None:
    monkeypatch.setattr(diagnostics, "collect_hardware", lambda: fake_hardware(data_dir))


def insert_run(data_dir: Path, *, status: str = "completed", error_code: str | None = None) -> int:
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, "
            "output_dir, log_path, started_at, finished_at, exit_code, error_code) "
            "VALUES (?, 'Qwen/Qwen2.5-0.5B-Instruct', 'drill', 'low', '4bit', ?, '', '', "
            "'2026-01-01T00:00:00+00:00', '2026-01-01T00:05:00+00:00', 0, ?)",
            (status, json.dumps(PRESETS["low"]), error_code),
        )
        run_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    log_path = data_dir / "runs" / str(run_id) / "train.log"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(
        "\n".join(
            [
                "training started",
                f"auth {HF_SECRET} leaked",
                f"TS_TOKEN={TS_SECRET}",
                f"digest {LONG_HEX}",
                f"path {data_dir / 'runs' / str(run_id) / 'train.log'} done",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET log_path = ? WHERE id = ?", (str(log_path), run_id))
        conn.commit()
    finally:
        conn.close()
    return run_id


def insert_score(run_id: int, split: str, pass_rate: float, *, status: str = "succeeded") -> None:
    metrics = {
        "n": 4,
        "pass_rate": pass_rate,
        "avg_f1": 0.5,
        "rows": [
            {"instruction": PROMPT_SECRET, "expected": ANSWER_SECRET, "got": ANSWER_SECRET, "f1": 1.0, "pass": True}
        ],
    }
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at, status) "
            "VALUES (?, ?, ?, '2026-01-01T01:00:00+00:00', ?)",
            (run_id, split, json.dumps(metrics), status),
        )
        conn.commit()
    finally:
        conn.close()


def insert_export(run_id: int, status: str) -> None:
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO exports(run_id, kind, status, dest_path, created_at) "
            "VALUES (?, 'adapter', ?, '/exports/dest', '2026-01-01T03:00:00+00:00')",
            (run_id, status),
        )
        conn.commit()
    finally:
        conn.close()


def read_bundle(result: dict) -> dict[str, str]:
    with zipfile.ZipFile(result["path"]) as archive:
        return {name: archive.read(name).decode("utf-8") for name in archive.namelist()}


def test_bundle_created_with_expected_entries(data_dir: Path, monkeypatch) -> None:
    install_fake_hardware(monkeypatch, data_dir)
    insert_run(data_dir)

    result = diagnostics.build_diagnostics_bundle()

    assert set(result) == {"path", "size_bytes", "sha256", "entries", "created_at"}
    assert result["entries"] == ["manifest.json", "summary.json", "logs.txt"]
    path = Path(result["path"])
    assert path.is_file() and path.parent == data_dir / "diagnostics"
    assert path.name.startswith("diagnostics-") and path.suffix == ".zip"
    assert result["size_bytes"] == path.stat().st_size > 0
    assert result["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    with zipfile.ZipFile(path) as archive:
        assert archive.namelist() == result["entries"]
    assert result["created_at"]


def test_manifest_and_summary_contents(data_dir: Path, monkeypatch) -> None:
    install_fake_hardware(monkeypatch, data_dir)
    update_settings({"mode": "advanced"})
    completed = insert_run(data_dir, status="completed")
    insert_run(data_dir, status="failed", error_code="crashed")
    insert_score(completed, "validation", 0.75)
    insert_score(completed, "held_out", 0.5)
    insert_export(completed, "completed")
    insert_export(completed, "failed")

    entries = read_bundle(diagnostics.build_diagnostics_bundle())
    manifest = json.loads(entries["manifest.json"])
    assert manifest["schema_version"] == db.SCHEMA_VERSION
    assert manifest["app_version"] and manifest["backend_version"]
    assert manifest["bundle_version"] == diagnostics.BUNDLE_VERSION
    assert manifest["created_at"]

    summary = json.loads(entries["summary.json"])
    assert summary["mode"] == "advanced"
    assert summary["settings"] == {"mode": "advanced", "data_directory_name": data_dir.name}
    assert summary["counts"]["runs_by_status"] == {"completed": 1, "failed": 1}
    assert summary["counts"]["exports_by_status"] == {"completed": 1, "failed": 1}
    assert summary["counts"]["runs_included"] == 2
    assert summary["counts"]["runs_truncated"] is False

    hardware = summary["hardware"]
    assert hardware["gpu"]["name"] == "TestGPU 8GB"
    assert hardware["gpu"]["vram_total_bytes"] == 8 * 1024**3
    assert hardware["tier"] == "medium" and hardware["unverified"] is True
    assert hardware["ram"] == {"total_bytes": 16 * 1024**3, "available_bytes": 9 * 1024**3}
    assert hardware["os"]["system"] == "Windows"
    assert hardware["python"]
    assert hardware["internet"] is True
    assert hardware["disk"]["data_directory"] == {"free_bytes": 100, "total_bytes": 200}
    assert hardware["disk"]["app_data"] == {"free_bytes": 300, "total_bytes": 400}
    assert "path" not in json.dumps(hardware)

    runs = {run["id"]: run for run in summary["runs"]}
    assert runs[completed]["status"] == "completed"
    assert runs[completed]["repo_id"] == "Qwen/Qwen2.5-0.5B-Instruct"
    # The bundle carries only a short hash of the stem, never the stem itself.
    assert runs[completed]["dataset_stem_hash"] == hashlib.sha256(b"drill").hexdigest()[:16]
    assert "dataset_stem" not in runs[completed]
    assert "drill" not in json.dumps(runs[completed])
    assert runs[completed]["preset"] == PRESETS["low"] and runs[completed]["preset_valid"] is True
    assert runs[completed]["exit_code"] == 0 and runs[completed]["error_code"] is None
    assert runs[completed]["scores"]["validation"] == {
        "metric": "similarity",
        "n": 4,
        "pass_rate": 0.75,
        "avg_f1": 0.5,
    }
    assert runs[completed]["scores"]["held_out"]["pass_rate"] == 0.5
    assert runs[completed]["exports"] == {"count": 2, "by_status": {"completed": 1, "failed": 1}}
    failed = next(run for run in summary["runs"] if run["status"] == "failed")
    assert failed["error_code"] == "crashed"
    assert "log_path" not in json.dumps(summary["runs"])
    assert "output_dir" not in json.dumps(summary["runs"])


def test_bundle_invalid_stored_preset_is_null(data_dir: Path, monkeypatch) -> None:
    install_fake_hardware(monkeypatch, data_dir)
    run_id = insert_run(data_dir)
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET preset_json = ? WHERE id = ?", (json.dumps({"epochs": 1}), run_id))
        conn.commit()
    finally:
        conn.close()

    entries = read_bundle(diagnostics.build_diagnostics_bundle())
    summary = json.loads(entries["summary.json"])
    assert summary["runs"][0]["preset"] is None and summary["runs"][0]["preset_valid"] is False


def test_bundle_ignores_out_of_tree_run_log_paths(data_dir: Path, monkeypatch, tmp_path: Path) -> None:
    install_fake_hardware(monkeypatch, data_dir)
    run_id = insert_run(data_dir)
    outside = tmp_path / "outside-train.log"
    outside.write_text("OUTSIDE-DIAGNOSTICS-MARKER\n", encoding="utf-8")
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET log_path = ? WHERE id = ?", (str(outside), run_id))
        conn.commit()
    finally:
        conn.close()

    entries = read_bundle(diagnostics.build_diagnostics_bundle())
    assert "OUTSIDE-DIAGNOSTICS-MARKER" not in entries["logs.txt"]
    assert f"run {run_id} train.log" in entries["logs.txt"]


def test_bundle_excludes_secrets_rows_datasets_and_paths(data_dir: Path, monkeypatch) -> None:
    install_fake_hardware(monkeypatch, data_dir)
    run_id = insert_run(data_dir)
    insert_score(run_id, "validation", 0.75)
    datasets = data_dir / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    (datasets / "drill-train.jsonl").write_text(
        json.dumps({"instruction": DATASET_SECRET, "output": DATASET_SECRET}) + "\n", encoding="utf-8"
    )

    entries = read_bundle(diagnostics.build_diagnostics_bundle())
    joined = "\n".join(entries.values())
    for secret in (HF_SECRET, TS_SECRET, LONG_HEX, PROMPT_SECRET, ANSWER_SECRET, DATASET_SECRET):
        assert secret not in joined
    assert str(data_dir) not in joined
    assert "secret-home" not in joined and "app-secret" not in joined
    summary = json.loads(entries["summary.json"])
    assert "rows" not in summary["runs"][0]["scores"]["validation"]
    assert "train.log" in entries["logs.txt"]  # basename may remain; full path may not
    assert f"run {run_id} train.log" in entries["logs.txt"]


def test_redact_text_direct() -> None:
    home = Path.home()
    text = "\n".join(
        [f"line {i}" for i in range(60)]
        + [
            f"home {home / 'private' / 'file.txt'} end",
            f"explicit={TS_SECRET}",
            f"auth Bearer {HF_SECRET}",
            f"digest {LONG_HEX}",
            "x" * 600,
        ]
    )
    redacted = diagnostics.redact_text(text, [TS_SECRET], max_lines=40, max_line_length=500)
    assert TS_SECRET not in redacted
    assert HF_SECRET not in redacted and LONG_HEX not in redacted
    assert str(home) not in redacted and "file.txt" in redacted
    lines = redacted.splitlines()
    assert len(lines) == 40
    assert all(len(line) <= 500 for line in lines)


FAKE_DATASET_SECRET = "FAKE-DATASET-SECRET-do-not-leak-12345"


def test_redact_text_hides_printed_training_example_with_fake_secret() -> None:
    text = "\n".join(
        [
            "[INFO|2026-01-01] llamafactory ready",
            "training example:",
            "input_ids:",
            "[151644, 111, 222, 333]",
            "inputs:",
            f"<|im_start|>user {FAKE_DATASET_SECRET}<|im_end|>",
            "label_ids:",
            f"[-100, {FAKE_DATASET_SECRET}]",
            "labels:",
            FAKE_DATASET_SECRET + " answer text",
            "[INFO|2026-01-01] Quantizing model to 4 bit",
            "[42, 43]",
        ]
    )
    redacted = diagnostics.redact_text(text, max_lines=40)
    assert FAKE_DATASET_SECRET not in redacted
    assert "111, 222" not in redacted
    assert "[example hidden]" in redacted and "input_ids: [hidden]" in redacted
    assert "[hidden]" in redacted  # the bare token-id list outside the block
    assert "Quantizing model to 4 bit" in redacted  # following log lines survive


def test_bundle_json_is_deterministic_sorted(data_dir: Path, monkeypatch) -> None:
    install_fake_hardware(monkeypatch, data_dir)
    insert_run(data_dir)
    entries = read_bundle(diagnostics.build_diagnostics_bundle())
    for name in ("manifest.json", "summary.json"):
        parsed = json.loads(entries[name])
        assert list(parsed) == sorted(parsed)
        assert entries[name] == json.dumps(parsed, sort_keys=True, indent=2, ensure_ascii=False) + "\n"


def test_bundle_write_failure_raises_diagnostics_error(data_dir: Path, monkeypatch) -> None:
    install_fake_hardware(monkeypatch, data_dir)
    insert_run(data_dir)
    blocker = data_dir / "diagnostics"
    blocker.write_text("not a directory", encoding="utf-8")

    with pytest.raises(diagnostics.DiagnosticsError) as exc:
        diagnostics.build_diagnostics_bundle()
    assert exc.value.code == "bundle_write_failed"
    assert exc.value.message


def test_hardware_falls_back_to_latest_snapshot(data_dir: Path, monkeypatch) -> None:
    def boom() -> dict:
        raise RuntimeError("nvidia-smi exploded")

    monkeypatch.setattr(diagnostics, "collect_hardware", boom)
    insert_run(data_dir)
    snapshot = fake_hardware(data_dir)
    snapshot["machine_sense"] = {"tier": "low", "unverified": True}
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO hardware_snapshot(captured_at, tier, verdict, payload) "
            "VALUES ('2026-01-01T00:00:00+00:00', 'low', 'Will be slow', ?)",
            (json.dumps(snapshot),),
        )
        conn.commit()
    finally:
        conn.close()

    entries = read_bundle(diagnostics.build_diagnostics_bundle())
    summary = json.loads(entries["summary.json"])
    assert summary["hardware"]["tier"] == "low"
    assert summary["hardware"]["gpu"]["name"] == "TestGPU 8GB"
    assert "secret-home" not in entries["summary.json"]
