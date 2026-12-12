"""Slice 6 exports/library: state machine, idempotency, preflight, chat reuse."""

from __future__ import annotations

import shutil
import sqlite3
import threading
import time
from pathlib import Path

import pytest

from ts_backend.exports import service
from ts_backend.storage import db
from ts_backend.training.jobs import get_job


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def make_completed_run(data_dir: Path, *, adapter: bool = True) -> int:
    model_dir = data_dir / "models" / "Qwen" / "Qwen2.5-0.5B-Instruct"
    model_dir.mkdir(parents=True, exist_ok=True)
    (model_dir / "config.json").write_text("{}", encoding="utf-8")
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, "
            "output_dir, log_path, started_at, finished_at) "
            "VALUES ('completed', 'Qwen/Qwen2.5-0.5B-Instruct', 'drill', 'low', '4bit', '{}', ?, '', "
            "'2026-01-01T00:00:00+00:00', '2026-01-01T00:05:00+00:00')",
            ("",),
        )
        run_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    output_dir = data_dir / "runs" / str(run_id) / "output"
    if adapter:
        output_dir.mkdir(parents=True, exist_ok=True)
        (output_dir / "adapter_config.json").write_text("{}", encoding="utf-8")
        (output_dir / "adapter_model.safetensors").write_bytes(b"fake-adapter-weights")
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET output_dir = ? WHERE id = ?", (str(output_dir), run_id))
        conn.commit()
    finally:
        conn.close()
    return run_id


def wait_export(export_id: int, timeout: float = 15.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        record = service.get_export(export_id)
        assert record is not None
        if record["status"] in {"completed", "failed", "cancelled"}:
            return record
        time.sleep(0.05)
    raise AssertionError(f"export did not finish: {service.get_export(export_id)}")


def test_CTL_EXP_01_adapter_export_completes_and_is_idempotent(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    first = service.start_export(run_id, "adapter", "key-1")
    finished = wait_export(int(first["id"]))
    assert finished["status"] == "completed"
    dest = Path(str(finished["dest_path"]))
    assert (dest / "adapter_model.safetensors").exists()
    assert finished["size_bytes"] > 0 and finished["sha256"]

    same_key = service.start_export(run_id, "adapter", "key-1")
    assert same_key["id"] == first["id"]
    other_key = service.start_export(run_id, "adapter", "key-2")
    assert other_key["id"] == first["id"], "a completed export is returned, not duplicated"
    assert len(service.list_exports(run_id)) == 1

    items = service.library_items()
    assert items[0]["run_id"] == run_id
    assert items[0]["adapter"]["usable"] is True
    assert items[0]["exports"][0]["status"] == "completed"


def test_export_rejects_invalid_requests(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    with pytest.raises(service.ExportError) as exc:
        service.start_export(run_id, "gguf", "key-x")
    assert exc.value.code == "invalid_kind"
    with pytest.raises(service.ExportError) as exc:
        service.start_export(run_id, "adapter", "bad key!")
    assert exc.value.code == "invalid_idempotency_key"
    with pytest.raises(service.ExportError) as exc:
        service.start_export(True, "adapter", "key-bool")
    assert exc.value.code == "job_not_found"
    with pytest.raises(service.ExportError) as exc:
        service.start_export(999999, "adapter", "key-missing")
    assert exc.value.code == "job_not_found"


def test_merged_export_blocked_on_low_ram_offers_adapter(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 0, "total_bytes": 8 * 1024**3})
    started = service.start_export(run_id, "merged", "merge-1")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "failed"
    assert finished["error_code"] == "merge_blocked"
    assert finished["offer_adapter_only"] is True
    assert "adapter instead" in finished["error_plain"]
    assert not Path(str(finished["dest_path"])).exists()


def test_merged_export_success_publishes_atomically(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 64 * 1024**3, "total_bytes": 64 * 1024**3})

    def fake_merge(export_id, run, model, staging):
        staging.mkdir(parents=True, exist_ok=True)
        (staging / "config.json").write_text("{}", encoding="utf-8")
        (staging / "model.safetensors").write_bytes(b"merged-weights")

    monkeypatch.setattr(service, "_run_merged_export", fake_merge)
    started = service.start_export(run_id, "merged", "merge-ok")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "completed"
    dest = Path(str(finished["dest_path"]))
    assert (dest / "model.safetensors").read_bytes() == b"merged-weights"
    assert finished["offer_adapter_only"] is False


def test_merged_export_failure_leaves_no_destination(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 64 * 1024**3, "total_bytes": 64 * 1024**3})

    def boom(*args):
        raise service._ExportFailure("merged_failed", "Merging failed. Nothing incomplete was saved.")

    monkeypatch.setattr(service, "_run_merged_export", boom)
    started = service.start_export(run_id, "merged", "merge-fail")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "failed"
    assert not Path(str(finished["dest_path"])).exists()


def test_cancel_running_merged_export(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 64 * 1024**3, "total_bytes": 64 * 1024**3})
    release = threading.Event()

    def slow_merge(export_id, run, model, staging):
        release.wait(timeout=10)

    monkeypatch.setattr(service, "_run_merged_export", slow_merge)
    started = service.start_export(run_id, "merged", "merge-cancel")
    deadline = time.time() + 10
    while time.time() < deadline:
        current = service.get_export(int(started["id"]))
        assert current is not None
        if current["status"] == "running":
            break
        time.sleep(0.05)
    cancelled = service.cancel_export(int(started["id"]))
    assert cancelled["status"] in {"running", "cancelled"}
    release.set()
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "cancelled"
    assert not Path(str(finished["dest_path"])).exists()


def test_reconcile_exports_marks_running_failed(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO exports(run_id, kind, status, dest_path, staging_path, created_at) "
            "VALUES (?, 'adapter', 'running', ?, ?, '2026-01-01T00:00:00+00:00')",
            (run_id, str(data_dir / "exports" / "run-x-adapter"), str(data_dir / "exports" / ".staging" / "export-1")),
        )
        conn.commit()
        export_id = int(cursor.lastrowid)
    finally:
        conn.close()
    assert service.reconcile_exports() == 1
    record = service.get_export(export_id)
    assert record is not None and record["status"] == "failed" and record["error_code"] == "interrupted"


def test_completed_export_cannot_be_cancelled(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    started = service.start_export(run_id, "adapter", "key-done")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "completed"
    with pytest.raises(service.ExportError) as exc:
        service.cancel_export(int(started["id"]))
    assert exc.value.code == "invalid_transition"


def test_library_hides_non_completed_and_broken_adapter(data_dir: Path) -> None:
    good = make_completed_run(data_dir, adapter=True)
    broken = make_completed_run(data_dir, adapter=False)
    assert get_job(good) is not None and get_job(broken) is not None
    items = {item["run_id"]: item for item in service.library_items()}
    assert items[good]["adapter"]["usable"] is True
    assert items[broken]["adapter"]["usable"] is False


def _insert_active_resumed_run(source_run_id: int, output_dir: Path) -> None:
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, "
            "output_dir, log_path, started_at, resume_of) "
            "VALUES ('running', 'Qwen/Qwen2.5-0.5B-Instruct', 'drill', 'low', '4bit', '{}', ?, '', "
            "'2026-01-01T00:00:00+00:00', ?)",
            (str(output_dir), source_run_id),
        )
        conn.commit()
    finally:
        conn.close()


def test_worker_step_survives_claim_error(data_dir: Path, monkeypatch) -> None:
    def boom():
        raise sqlite3.OperationalError("no such table: exports")

    monkeypatch.setattr(service, "_claim_next", boom)
    assert service._worker_step() == "claim_failed"
    monkeypatch.setattr(service, "_claim_next", lambda: None)
    assert service._worker_step() == "idle"


def test_worker_survives_injected_claim_failure_and_keeps_processing(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    real_claim = service._claim_next
    attempts = {"count": 0}

    def flaky_claim():
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise sqlite3.OperationalError("no such table: exports")
        return real_claim()

    monkeypatch.setattr(service, "_claim_next", flaky_claim)
    monkeypatch.setattr(service, "_WORKER_CLAIM_BACKOFF_SECONDS", 0.05)
    started = service.start_export(run_id, "adapter", "claim-fail-1")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "completed"
    assert attempts["count"] >= 2, "the injected claim failure must have been retried"
    assert service._worker is not None and service._worker.is_alive()

    # Subsequent processing still happens on the same surviving worker.
    run2 = make_completed_run(data_dir)
    started2 = service.start_export(run2, "adapter", "claim-fail-2")
    finished2 = wait_export(int(started2["id"]))
    assert finished2["status"] == "completed"
    assert service._worker.is_alive()


def test_database_ready_probe_gates_uninitialized_db(data_dir: Path, monkeypatch, tmp_path: Path) -> None:
    assert service._database_ready() is True
    uninit = tmp_path / "uninitialized"
    uninit.mkdir()
    monkeypatch.setenv("TS_DATA_DIR", str(uninit))
    assert service._database_ready() is False
    db.initialize(app_version="0.1.0")
    assert service._database_ready() is True


def test_start_export_rejects_adapter_changed_since_completion(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET adapter_fingerprint = ? WHERE id = ?", ("0" * 64, run_id))
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(service.ExportError) as exc:
        service.start_export(run_id, "adapter", "fp-mismatch")
    assert exc.value.code == "adapter_changed"
    assert service.list_exports(run_id) == []


def test_adapter_export_fails_closed_when_source_changes_during_copy(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    job = get_job(run_id)
    assert job is not None
    adapter_dir = Path(str(job["output_dir"]))
    real_copy = service._copy_adapter

    def mutating_copy(source_dir, staging, export_id):
        real_copy(source_dir, staging, export_id)
        (source_dir / "adapter_model.safetensors").write_bytes(b"changed-mid-export")

    monkeypatch.setattr(service, "_copy_adapter", mutating_copy)
    started = service.start_export(run_id, "adapter", "changed-copy")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "failed"
    assert finished["error_code"] == "adapter_changed"
    assert not Path(str(finished["dest_path"])).exists()
    assert not Path(str(finished["staging_path"])).exists()
    assert (adapter_dir / "adapter_model.safetensors").read_bytes() == b"changed-mid-export"


def test_merged_export_fails_closed_when_source_changes_during_merge(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 64 * 1024**3, "total_bytes": 64 * 1024**3})

    def mutating_merge(export_id, run, model, staging):
        staging.mkdir(parents=True, exist_ok=True)
        (staging / "config.json").write_text("{}", encoding="utf-8")
        (staging / "model.safetensors").write_bytes(b"merged-weights")
        (Path(str(run["output_dir"])) / "adapter_model.safetensors").write_bytes(b"changed-during-merge")

    monkeypatch.setattr(service, "_run_merged_export", mutating_merge)
    started = service.start_export(run_id, "merged", "changed-merge")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "failed"
    assert finished["error_code"] == "adapter_changed"
    assert not Path(str(finished["dest_path"])).exists()


def test_merged_export_fails_closed_when_resumed_run_becomes_active(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 64 * 1024**3, "total_bytes": 64 * 1024**3})

    def activating_merge(export_id, run, model, staging):
        staging.mkdir(parents=True, exist_ok=True)
        (staging / "config.json").write_text("{}", encoding="utf-8")
        (staging / "model.safetensors").write_bytes(b"merged-weights")
        _insert_active_resumed_run(int(run["id"]), Path(str(run["output_dir"])))

    monkeypatch.setattr(service, "_run_merged_export", activating_merge)
    started = service.start_export(run_id, "merged", "resumed-active")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "failed"
    assert finished["error_code"] == "adapter_changed"
    assert not Path(str(finished["dest_path"])).exists()


def test_adapter_export_not_gated_by_merge_ram_preflight(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 0, "total_bytes": 8 * 1024**3})
    started = service.start_export(run_id, "adapter", "adapter-low-ram")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "completed"


def test_reexport_after_completed_destination_deleted(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    first = service.start_export(run_id, "adapter", "reexport-1")
    finished1 = wait_export(int(first["id"]))
    assert finished1["status"] == "completed"
    dest = Path(str(finished1["dest_path"]))
    assert (dest / "adapter_model.safetensors").exists()

    shutil.rmtree(dest)
    second = service.start_export(run_id, "adapter", "reexport-2")
    assert int(second["id"]) != int(first["id"])
    finished2 = wait_export(int(second["id"]))
    assert finished2["status"] == "completed"
    assert int(finished2["id"]) == int(second["id"])
    assert (dest / "adapter_model.safetensors").read_bytes() == b"fake-adapter-weights"

    # History preserved: the superseded completed record is still listed.
    records = service.list_exports(run_id)
    assert len(records) == 2
    old = service.get_export(int(first["id"]))
    assert old is not None and old["status"] == "completed"

    # While the new destination verifies, single-flight returns it again.
    third = service.start_export(run_id, "adapter", "reexport-3")
    assert int(third["id"]) == int(second["id"])
    assert len(service.list_exports(run_id)) == 2


def test_completed_destination_corruption_allows_attempt_but_fails_closed(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    first = service.start_export(run_id, "adapter", "corrupt-1")
    finished1 = wait_export(int(first["id"]))
    assert finished1["status"] == "completed"
    dest = Path(str(finished1["dest_path"]))
    (dest / "adapter_model.safetensors").write_bytes(b"corrupted-bytes")

    second = service.start_export(run_id, "adapter", "corrupt-2")
    assert int(second["id"]) != int(first["id"]), "a destination that no longer verifies allows a new attempt"
    finished2 = wait_export(int(second["id"]))
    assert finished2["status"] == "failed"
    assert finished2["error_code"] == "destination_conflict"
    # Never adopted as-is and never overwritten.
    assert (dest / "adapter_model.safetensors").read_bytes() == b"corrupted-bytes"


def test_merged_reexport_after_destination_deleted(data_dir: Path, monkeypatch) -> None:
    run_id = make_completed_run(data_dir)
    monkeypatch.setattr(service, "collect_ram", lambda: {"available_bytes": 64 * 1024**3, "total_bytes": 64 * 1024**3})
    calls = {"count": 0}

    def fake_merge(export_id, run, model, staging):
        calls["count"] += 1
        staging.mkdir(parents=True, exist_ok=True)
        (staging / "config.json").write_text("{}", encoding="utf-8")
        (staging / "model.safetensors").write_bytes(b"merged-weights")

    monkeypatch.setattr(service, "_run_merged_export", fake_merge)
    first = service.start_export(run_id, "merged", "merge-reexport-1")
    finished1 = wait_export(int(first["id"]))
    assert finished1["status"] == "completed"
    dest = Path(str(finished1["dest_path"]))

    shutil.rmtree(dest)
    second = service.start_export(run_id, "merged", "merge-reexport-2")
    assert int(second["id"]) != int(first["id"])
    finished2 = wait_export(int(second["id"]))
    assert finished2["status"] == "completed"
    assert calls["count"] == 2
    assert (dest / "model.safetensors").read_bytes() == b"merged-weights"
    assert len(service.list_exports(run_id)) == 2


def test_adapter_under_legacy_app_data_root_still_exports(data_dir: Path) -> None:
    # make_completed_run writes the adapter under TS_DATA_DIR/runs, i.e. the
    # legacy resolve_data_dir() root. Pointing data_directory elsewhere must
    # not strand it: both runs roots are accepted, while exports themselves
    # stay under the settings data_directory.
    run_id = make_completed_run(data_dir)
    user_data = data_dir / "user-data"
    user_data.mkdir()
    conn = db.connect()
    try:
        conn.execute(
            "INSERT OR REPLACE INTO settings(key, value, updated_at) VALUES ('data_directory', ?, "
            "'2026-01-01T00:00:00+00:00')",
            (str(user_data),),
        )
        conn.commit()
    finally:
        conn.close()

    started = service.start_export(run_id, "adapter", "legacy-root-1")
    finished = wait_export(int(started["id"]))
    assert finished["status"] == "completed"
    dest = Path(str(finished["dest_path"]))
    assert dest.is_relative_to(user_data / "exports")
    assert (dest / "adapter_model.safetensors").exists()


def test_adapter_outside_both_runs_roots_is_rejected(data_dir: Path) -> None:
    run_id = make_completed_run(data_dir)
    outside = data_dir / "outside" / "output"
    outside.mkdir(parents=True)
    (outside / "adapter_config.json").write_text("{}", encoding="utf-8")
    (outside / "adapter_model.safetensors").write_bytes(b"fake-adapter-weights")
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET output_dir = ? WHERE id = ?", (str(outside), run_id))
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(service.ExportError) as exc:
        service.start_export(run_id, "adapter", "outside-roots")
    assert exc.value.code == "missing_adapter"
    assert service.list_exports(run_id) == []
