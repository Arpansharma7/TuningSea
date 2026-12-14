"""Storage overview + guarded deletes (CTL-STORAGE-03).

The Storage screen reads overview(); deletes must refuse active work and
tampered paths, and remove files + DB rows together otherwise.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from ts_backend.storage import db
from ts_backend.system import settings as settings_mod
from ts_backend.system import storage_ops
from ts_backend.system.storage_ops import StorageError

MODEL_ID = "Qwen/Qwen2.5-0.5B-Instruct"


def _insert_run(data_dir: Path, *, status: str = "completed", repo_id: str = MODEL_ID) -> tuple[int, Path]:
    db.initialize(app_version="0.1.0")
    conn = db.connect()
    try:
        cur = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES (?, ?, 'tiny', 'low', '4bit', '{}', '', '')",
            (status, repo_id),
        )
        run_id = int(cur.lastrowid)
        conn.commit()
    finally:
        conn.close()
    job_dir = data_dir / "runs" / str(run_id)
    output_dir = job_dir / "output"
    (output_dir / "checkpoint-10").mkdir(parents=True)
    (output_dir / "checkpoint-10" / "trainer_state.json").write_text("{}", encoding="utf-8")
    (output_dir / "checkpoint-10" / "optimizer.pt").write_bytes(b"x" * 100)
    (output_dir / "adapter_config.json").write_text("{}", encoding="utf-8")
    (output_dir / "adapter_model.safetensors").write_bytes(b"y" * 50)
    (job_dir / "train.log").write_text("log line\n", encoding="utf-8")
    conn = db.connect()
    try:
        conn.execute(
            "UPDATE runs SET output_dir=?, log_path=? WHERE id=?",
            (str(output_dir), str(job_dir / "train.log"), run_id),
        )
        conn.commit()
    finally:
        conn.close()
    return run_id, job_dir


def _insert_export(data_dir: Path, run_id: int, *, status: str = "completed") -> tuple[int, Path]:
    dest = data_dir / "exports" / f"run-{run_id}-adapter"
    dest.mkdir(parents=True, exist_ok=True)
    (dest / "adapter_model.safetensors").write_bytes(b"z" * 40)
    log = data_dir / "exports" / "logs" / "export-1.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    log.write_text("export log\n", encoding="utf-8")
    conn = db.connect()
    try:
        cur = conn.execute(
            "INSERT INTO exports(run_id, kind, status, dest_path, staging_path, log_path, idempotency_key, created_at) "
            "VALUES (?, 'adapter', ?, ?, '', ?, ?, '2026-01-01T00:00:00+00:00')",
            (run_id, status, str(dest), str(log), f"key-{run_id}-{status}"),
        )
        export_id = int(cur.lastrowid)
        conn.commit()
    finally:
        conn.close()
    return export_id, dest


def test_overview_categories_and_items(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    run_id, job_dir = _insert_run(tmp_path)
    export_id, dest = _insert_export(tmp_path, run_id)
    (tmp_path / "runtime" / "downloads").mkdir(parents=True)
    (tmp_path / "runtime" / "downloads" / "torch.whl.part").write_bytes(b"r" * 30)
    (tmp_path / "cache" / "huggingface").mkdir(parents=True)
    (tmp_path / "cache" / "huggingface" / "blob").write_bytes(b"c" * 20)
    (tmp_path / "datasets").mkdir(parents=True)
    (tmp_path / "datasets" / "tiny.jsonl").write_text("{}\n", encoding="utf-8")

    ov = storage_ops.overview()
    cats = ov["categories"]
    assert cats["runtime"]["bytes"] == 30
    assert cats["runtime"]["temp_bytes"] == 30
    assert cats["caches"]["bytes"] == 20
    assert cats["runs"]["checkpoints_bytes"] == 100 + 2  # optimizer + trainer_state
    assert cats["runs"]["adapters_bytes"] == 50 + 2
    assert cats["exports"]["bytes"] == 40
    assert cats["logs"]["bytes"] > 0
    assert ov["runs"][0]["id"] == run_id and ov["runs"][0]["bytes"] > 0
    assert ov["exports"][0]["id"] == export_id and ov["exports"][0]["bytes"] == 40
    # Categories are disjoint: total is their sum, logs counted once.
    assert ov["total_bytes"] == sum(c["bytes"] for c in cats.values())


def test_delete_run_removes_files_and_rows(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    run_id, job_dir = _insert_run(tmp_path)
    export_id, dest = _insert_export(tmp_path, run_id)
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at) "
            "VALUES (?, 'validation', '{}', '2026-01-01T00:00:00+00:00')",
            (run_id,),
        )
        conn.commit()
    finally:
        conn.close()

    result = storage_ops.delete_run(run_id)
    assert result["deleted"] is True and result["freed_bytes"] > 0
    assert not job_dir.exists() and not dest.exists()
    conn = db.connect()
    try:
        assert conn.execute("SELECT COUNT(*) FROM runs WHERE id=?", (run_id,)).fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM exports WHERE id=?", (export_id,)).fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM evaluation_scores WHERE run_id=?", (run_id,)).fetchone()[0] == 0
    finally:
        conn.close()


def test_delete_run_refuses_active_and_tampered(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    run_id, job_dir = _insert_run(tmp_path, status="running")
    with pytest.raises(StorageError) as exc:
        storage_ops.delete_run(run_id)
    assert exc.value.code == "run_active"
    assert job_dir.exists()

    # Tampered output_dir outside both roots: refuse, touch nothing.
    outside = tmp_path.parent / "evil-outside"
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET status='completed', output_dir=?, log_path=? WHERE id=?",
                     (str(outside / "output"), str(outside / "train.log"), run_id))
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(StorageError) as exc2:
        storage_ops.delete_run(run_id)
    assert exc2.value.code == "corrupt_run"


def test_delete_export_refuses_active_and_removes_completed(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    run_id, _job_dir = _insert_run(tmp_path)
    export_id, dest = _insert_export(tmp_path, run_id, status="running")
    with pytest.raises(StorageError) as exc:
        storage_ops.delete_export(export_id)
    assert exc.value.code == "export_active"
    assert dest.exists()

    conn = db.connect()
    try:
        conn.execute("UPDATE exports SET status='completed' WHERE id=?", (export_id,))
        conn.commit()
    finally:
        conn.close()
    result = storage_ops.delete_export(export_id)
    assert result["freed_bytes"] == 52  # 40-byte dest file + 12-byte log
    assert not dest.exists()
    ov = storage_ops.overview()
    assert ov["exports"] == []


def test_delete_model_and_guards(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    repo_dir = tmp_path / "models" / MODEL_ID
    repo_dir.mkdir(parents=True)
    (repo_dir / "model.safetensors").write_bytes(b"m" * 64)

    monkeypatch.setattr(storage_ops, "_downloading_repo", lambda: MODEL_ID)
    with pytest.raises(StorageError) as exc:
        storage_ops.delete_model(MODEL_ID)
    assert exc.value.code == "model_downloading"

    monkeypatch.setattr(storage_ops, "_downloading_repo", lambda: None)
    run_id, _ = _insert_run(tmp_path, status="running")
    with pytest.raises(StorageError) as exc2:
        storage_ops.delete_model(MODEL_ID)
    assert exc2.value.code == "model_in_use"

    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET status='completed' WHERE id=?", (run_id,))
        conn.commit()
    finally:
        conn.close()
    result = storage_ops.delete_model(MODEL_ID)
    assert result["freed_bytes"] == 64
    assert not repo_dir.exists()
    assert not repo_dir.parent.exists()  # owner folder pruned

    with pytest.raises(StorageError) as exc3:
        storage_ops.delete_model("Nobody/Nothing-1B")
    assert exc3.value.code == "model_not_found"


def test_delete_run_with_active_export_refused(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    run_id, job_dir = _insert_run(tmp_path)
    _insert_export(tmp_path, run_id, status="running")
    with pytest.raises(StorageError) as exc:
        storage_ops.delete_run(run_id)
    assert exc.value.code == "export_active"
    assert job_dir.exists()


def _seed_movable_root(tmp_path, monkeypatch):
    old = tmp_path / "old-root"
    old.mkdir()
    monkeypatch.setenv("TS_DATA_DIR", str(old))
    monkeypatch.setenv("TS_STORAGE_POINTER", str(tmp_path / "ptr" / "storage-location.json"))
    db.initialize(app_version="0.1.0")
    run_id, job_dir = _insert_run(old)
    return old, run_id, job_dir


def test_move_copies_verifies_switches_and_removes_old(tmp_path, monkeypatch):
    old, run_id, _job_dir = _seed_movable_root(tmp_path, monkeypatch)
    target = tmp_path / "other-drive" / "TuningSeaData"

    result = storage_ops.set_location(str(target))
    assert result["moved"] is True and result["bytes_copied"] > 0
    assert result["files_copied"] > 0 and result["warnings"] == []
    assert not old.exists(), "old copy removed only after verify"
    assert (target / "ts_backend.db").exists()
    assert (target / "runs" / str(run_id) / "output" / "adapter_model.safetensors").exists()

    # Pointer now chooses the new root (drop the test env override).
    monkeypatch.delenv("TS_DATA_DIR")
    assert db.resolve_data_dir() == target
    current = settings_mod.get_settings()
    assert current["managed_root"] == str(target)
    assert current["data_directory"] == str(target)
    assert current["storage_location_chosen"] is True

    # DB paths were remapped to the new root.
    conn = db.connect()
    try:
        row = conn.execute("SELECT output_dir, log_path FROM runs WHERE id=?", (run_id,)).fetchone()
    finally:
        conn.close()
    assert row[0].startswith(str(target)) and row[1].startswith(str(target))


def test_move_into_preexisting_empty_folder(tmp_path, monkeypatch):
    # Folder-dialog picks usually pre-create the folder: copytree must accept
    # an existing EMPTY target (Windows raised [WinError 183] without
    # dirs_exist_ok=True when the user picked an existing empty folder).
    old, _run_id, _job_dir = _seed_movable_root(tmp_path, monkeypatch)
    target = tmp_path / "picked folder (dont delete)"
    target.mkdir(parents=True)

    result = storage_ops.set_location(str(target))
    assert result["moved"] is True
    assert (target / "ts_backend.db").exists()
    assert not old.exists()


def test_move_refuses_active_run_and_nonempty_target(tmp_path, monkeypatch):
    old, run_id, job_dir = _seed_movable_root(tmp_path, monkeypatch)
    target = tmp_path / "dest"
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET status='running' WHERE id=?", (run_id,))
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(StorageError) as exc:
        storage_ops.set_location(str(target))
    assert exc.value.code == "busy"
    assert old.exists() and job_dir.exists() and not target.exists()

    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET status='completed' WHERE id=?", (run_id,))
        conn.commit()
    finally:
        conn.close()
    target.mkdir()
    (target / "keep.txt").write_text("not yours", encoding="utf-8")
    with pytest.raises(StorageError) as exc2:
        storage_ops.set_location(str(target))
    assert exc2.value.code == "target_not_empty"
    assert (target / "keep.txt").read_text(encoding="utf-8") == "not yours"


def test_same_location_marks_chosen_without_copying(tmp_path, monkeypatch):
    old, _run_id, _job_dir = _seed_movable_root(tmp_path, monkeypatch)
    result = storage_ops.set_location(str(old))
    assert result["moved"] is False
    assert settings_mod.get_settings()["storage_location_chosen"] is True
    assert old.exists()


def test_move_refuses_inside_current_and_drive_root(tmp_path, monkeypatch):
    old, _run_id, _job_dir = _seed_movable_root(tmp_path, monkeypatch)
    with pytest.raises(StorageError) as exc:
        storage_ops.set_location(str(old / "nested"))
    assert exc.value.code == "invalid_path"
    with pytest.raises(StorageError):
        storage_ops.set_location(str(Path(old.anchor)))


def test_disk_check_reports_free_space(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    (tmp_path / "blob").write_bytes(b"x" * 10)
    check = storage_ops.disk_check(str(tmp_path / "new place"))
    assert check["free_bytes"] > 0
    assert check["current_data_bytes"] >= 10
    assert check["enough_for_move"] is True
    with pytest.raises(StorageError):
        storage_ops.disk_check("relative/path")
    # settings still default to the managed root in this fixture
    assert settings_mod.get_settings()["data_directory"] == str(tmp_path)


# --- database backups (pre-migration .bak files beside the live DB) --- #

_BAK_OLD = "ts_backend.db.pre-v5-20260101T000000Z.bak"
_BAK_MID = "ts_backend.db.pre-v5-20260201T000000Z.bak"
_BAK_NEW = "ts_backend.db.pre-v5-20260301T000000Z.bak"
_T0 = 1_700_000_000.0


def _seed_backup(data_dir: Path, name: str, size: int, mtime: float) -> Path:
    path = data_dir / name
    path.write_bytes(b"b" * size)
    os.utime(path, (mtime, mtime))
    return path


def _seed_decoys(data_dir: Path) -> dict[str, Path]:
    decoys = {
        "notes": _seed_backup(data_dir, "ts_backend.db.pre-v5-notes.txt", 11, _T0),
        "other_db": _seed_backup(data_dir, "other.db.pre-v5-20260101T000000Z.bak", 12, _T0),
        "no_stamp": _seed_backup(data_dir, "ts_backend.db.pre-v5.bak", 13, _T0),
        "bad_version": _seed_backup(data_dir, "ts_backend.db.pre-vX-20260101T000000Z.bak", 14, _T0),
    }
    sub = data_dir / "nested"
    sub.mkdir(exist_ok=True)
    decoys["subdir"] = _seed_backup(sub, _BAK_OLD, 15, _T0 + 9999)
    return decoys


def test_db_backups_listed_counted_newest_first(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    _seed_backup(tmp_path, _BAK_OLD, 100, _T0)
    _seed_backup(tmp_path, _BAK_MID, 200, _T0 + 100)
    _seed_backup(tmp_path, _BAK_NEW, 300, _T0 + 200)
    decoys = _seed_decoys(tmp_path)

    ov = storage_ops.overview()
    backups = ov["categories"]["database"]["backups"]
    assert backups["count"] == 3
    assert backups["total_bytes"] == 600
    assert [f["name"] for f in backups["files"]] == [_BAK_NEW, _BAK_MID, _BAK_OLD]
    assert backups["newest_at"] == backups["files"][0]["modified_at"]
    assert backups["oldest_at"] == backups["files"][-1]["modified_at"]
    for decoy in decoys.values():
        assert all(f["path"] != str(decoy) for f in backups["files"])
    # Backups count inside the database category; categories stay disjoint
    # so the total is still exactly their sum (no double counting).
    assert ov["categories"]["database"]["bytes"] >= 600
    assert ov["total_bytes"] == sum(c["bytes"] for c in ov["categories"].values())


def test_delete_old_backups_keeps_newest_and_skips_decoys(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    old = _seed_backup(tmp_path, _BAK_OLD, 100, _T0)
    mid = _seed_backup(tmp_path, _BAK_MID, 200, _T0 + 100)
    new = _seed_backup(tmp_path, _BAK_NEW, 300, _T0 + 200)
    decoys = _seed_decoys(tmp_path)

    result = storage_ops.delete_old_backups()
    assert result["deleted_count"] == 2
    assert result["freed_bytes"] == 300
    assert result["kept"] == _BAK_NEW
    assert {f["name"] for f in result["deleted_files"]} == {_BAK_OLD, _BAK_MID}
    assert new.exists() and not old.exists() and not mid.exists()
    for decoy in decoys.values():
        assert decoy.exists(), f"decoy must survive: {decoy}"
    assert (tmp_path / "ts_backend.db").exists()

    # Second call is a no-op: only the newest eligible backup remains.
    again = storage_ops.delete_old_backups()
    assert again["deleted_count"] == 0 and again["freed_bytes"] == 0
    assert new.exists()


def test_delete_old_backups_refused_while_migrating(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    first = _seed_backup(tmp_path, _BAK_OLD, 100, _T0)
    second = _seed_backup(tmp_path, _BAK_NEW, 200, _T0 + 100)

    with db._migration_guard():  # noqa: SLF001 - same-package test hook
        assert db.migration_in_progress() is True
        with pytest.raises(StorageError) as exc:
            storage_ops.delete_old_backups()
    assert exc.value.code == "migration_running"
    assert first.exists() and second.exists()
    assert db.migration_in_progress() is False

    # Once the migration finishes, the same call goes through.
    assert storage_ops.delete_old_backups()["deleted_count"] == 1
    assert not first.exists() and second.exists()


def test_initialize_sets_migration_flag_during_run(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    seen: list[bool] = []
    real = db._initialize_database  # noqa: SLF001

    def spy(*args, **kwargs):
        seen.append(db.migration_in_progress())
        return real(*args, **kwargs)

    monkeypatch.setattr(db, "_initialize_database", spy)
    db.initialize(app_version="0.1.0")
    assert seen == [True]
    assert db.migration_in_progress() is False


def test_backups_move_with_storage_and_remain_counted(tmp_path, monkeypatch):
    old, _run_id, _job_dir = _seed_movable_root(tmp_path, monkeypatch)
    _seed_backup(old, _BAK_OLD, 100, _T0)
    _seed_backup(old, _BAK_NEW, 250, _T0 + 100)
    target = tmp_path / "other-drive" / "TuningSeaData"

    result = storage_ops.set_location(str(target))
    assert result["moved"] is True
    assert (target / _BAK_OLD).exists() and (target / _BAK_OLD).stat().st_size == 100
    assert (target / _BAK_NEW).exists() and (target / _BAK_NEW).stat().st_size == 250
    assert not old.exists()

    monkeypatch.delenv("TS_DATA_DIR")
    backups = storage_ops.overview()["categories"]["database"]["backups"]
    assert backups["count"] == 2 and backups["total_bytes"] == 350
    assert storage_ops.delete_old_backups()["deleted_count"] == 1
    assert (target / _BAK_NEW).exists() and not (target / _BAK_OLD).exists()
