"""Slice 7 history: filters, pagination, detail, projects, best-validation."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ts_backend.history import service as hist
from ts_backend.storage import db
from ts_backend.training.presets import PRESETS, parse_stored_preset

SYNTHETIC_PROMPT = "SYNTHETIC-PROMPT-SECRET-1"  # noqa: S105 - synthetic test marker


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def insert_run(
    data_dir: Path,
    *,
    status: str = "completed",
    repo_id: str = "Qwen/Qwen2.5-0.5B-Instruct",
    stem: str = "drill",
    tier: str = "low",
    quantization: str = "4bit",
    preset: dict | None = None,
    started_at: str | None = "2026-01-01T00:00:00+00:00",
    finished_at: str | None = "2026-01-01T00:05:00+00:00",
    exit_code: int | None = 0,
    error_code: str | None = None,
    resume_of: int | None = None,
    dataset_fingerprint: str | None = None,
    losses: list[dict] | None = None,
    log_lines: list[str] | None = None,
    checkpoints: tuple[tuple[int, bool], ...] = (),
    adapter: bool = False,
) -> int:
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, "
            "output_dir, log_path, started_at, finished_at, exit_code, error_code, resume_of, "
            "dataset_fingerprint) VALUES (?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)",
            (
                status,
                repo_id,
                stem,
                tier,
                quantization,
                json.dumps(preset or PRESETS[tier]),
                started_at,
                finished_at,
                exit_code,
                error_code,
                resume_of,
                dataset_fingerprint,
            ),
        )
        run_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    output_dir = data_dir / "runs" / str(run_id) / "output"
    output_dir.mkdir(parents=True, exist_ok=True)
    log_path = data_dir / "runs" / str(run_id) / "train.log"
    if losses is not None:
        (output_dir / "trainer_log.jsonl").write_text(
            "".join(json.dumps(entry) + "\n" for entry in losses), encoding="utf-8"
        )
    if log_lines is not None:
        log_path.write_text("\n".join(log_lines) + "\n", encoding="utf-8")
    for step, has_state in checkpoints:
        checkpoint = output_dir / f"checkpoint-{step}"
        checkpoint.mkdir(parents=True, exist_ok=True)
        if has_state:
            (checkpoint / "trainer_state.json").write_text("{}", encoding="utf-8")
    if adapter:
        (output_dir / "adapter_config.json").write_text("{}", encoding="utf-8")
        (output_dir / "adapter_model.safetensors").write_bytes(b"fake-weights")
    conn = db.connect()
    try:
        conn.execute(
            "UPDATE runs SET output_dir = ?, log_path = ? WHERE id = ?",
            (str(output_dir), str(log_path), run_id),
        )
        conn.commit()
    finally:
        conn.close()
    return run_id


def insert_score(
    run_id: int,
    split: str,
    pass_rate: float,
    *,
    status: str = "succeeded",
    n: int = 4,
    avg_f1: float = 0.5,
    created_at: str = "2026-01-01T01:00:00+00:00",
) -> None:
    metrics = {
        "n": n,
        "pass_rate": pass_rate,
        "avg_f1": avg_f1,
        "rows": [
            {
                "instruction": SYNTHETIC_PROMPT,
                "expected": "A",
                "got": "A",
                "f1": 1.0,
                "exact": True,
                "pass": True,
            }
        ],
    }
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at, status) VALUES (?, ?, ?, ?, ?)",
            (run_id, split, json.dumps(metrics), created_at, status),
        )
        conn.commit()
    finally:
        conn.close()


def insert_artifact(run_id: int, *, kind: str = "adapter", size: int = 123, sha: str = "abc123") -> None:
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO artifacts(run_id, kind, path, size_bytes, sha256, created_at) "
            "VALUES (?, ?, ?, ?, ?, '2026-01-01T02:00:00+00:00')",
            (run_id, kind, f"/exports/run-{run_id}", size, sha),
        )
        conn.commit()
    finally:
        conn.close()


def insert_export(run_id: int, *, status: str = "completed", sha: str | None = "def456", size: int | None = 456) -> int:
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO exports(run_id, kind, status, dest_path, size_bytes, sha256, created_at) "
            "VALUES (?, 'adapter', ?, '/exports/dest', ?, ?, '2026-01-01T03:00:00+00:00')",
            (run_id, status, size, sha),
        )
        export_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    return export_id


def test_run_history_enriches_and_orders(data_dir: Path) -> None:
    fingerprint = json.dumps({"train": "a" * 64, "validation": "b" * 64, "held_out": "c" * 64}, sort_keys=True)
    losses = [
        {"loss": 2.0, "step": 1, "total_steps": 10},
        {"loss": 1.5, "step": 5, "total_steps": 10},
        {"loss": 1.25, "step": 10, "total_steps": 10},
    ]
    newest = insert_run(
        data_dir,
        started_at="2026-01-03T00:00:00+00:00",
        losses=losses,
        adapter=True,
        dataset_fingerprint=fingerprint,
    )
    insert_score(newest, "validation", 0.75)
    insert_score(newest, "held_out", 0.5)
    insert_artifact(newest)
    export_id = insert_export(newest)
    insert_run(data_dir, started_at="2026-01-02T00:00:00+00:00", status="failed", error_code="crashed")
    insert_run(data_dir, started_at="2026-01-02T00:00:00+00:00", status="paused", stem="other")
    resumed = insert_run(data_dir, started_at="2026-01-04T00:00:00+00:00", resume_of=newest)

    result = hist.run_history(limit=10, offset=0)
    assert result["total"] == 4 and result["limit"] == 10 and result["offset"] == 0
    # started_at DESC, id DESC for equal started_at (paused inserted after failed).
    assert [item["id"] for item in result["items"]] == [resumed, newest, 3, 2]

    item = next(i for i in result["items"] if i["id"] == newest)
    assert item["preset"]["epochs"] == 1 and "preset_json" not in item
    assert item["progress"]["current_step"] == 10
    assert item["progress"]["total_steps"] == 10
    assert item["progress"]["last_loss"] == 1.25
    assert item["progress"]["loss_count"] == 3
    assert item["scores"]["validation"] == {
        "n": 4,
        "pass_rate": 0.75,
        "avg_f1": 0.5,
        "scored_at": "2026-01-01T01:00:00+00:00",
    }
    assert "rows" not in item["scores"]["validation"]
    assert SYNTHETIC_PROMPT not in json.dumps(item["scores"])
    assert item["adapter"] == {"usable": True, "size_bytes": len(b"fake-weights") + 2}
    assert item["artifacts"][0]["sha256"] == "abc123" and item["artifacts"][0]["size_bytes"] == 123
    assert item["exports"][0] == {
        "id": export_id,
        "kind": "adapter",
        "status": "completed",
        "sha256": "def456",
        "size_bytes": 456,
        "created_at": "2026-01-01T03:00:00+00:00",
    }
    assert item["resume_of"] is None and item["resumed_by"] == [resumed]
    assert item["lineage"] == {"resume_of": None, "resumed_by": [resumed]}
    assert item["dataset_fingerprint_short"] is not None and len(item["dataset_fingerprint_short"]) == 12
    child = next(i for i in result["items"] if i["id"] == resumed)
    assert child["resume_of"] == newest and child["resumed_by"] == []
    assert child["dataset_fingerprint_short"] is None


def test_run_history_scores_succeeded_only(data_dir: Path) -> None:
    run_id = insert_run(data_dir)
    insert_score(run_id, "validation", 0.9)
    # A failed validation row cannot coexist with the succeeded one (UNIQUE),
    # so use held_out for the failed row.
    insert_score(run_id, "held_out", 1.0, status="failed")
    item = hist.run_history(limit=10, offset=0)["items"][0]
    assert set(item["scores"]) == {"validation"}


def test_run_history_filters(data_dir: Path) -> None:
    insert_run(data_dir, status="completed", tier="low", repo_id="Qwen/Qwen2.5-0.5B-Instruct", stem="drill")
    insert_run(data_dir, status="failed", tier="high", repo_id="Mistral/Mistral-7B-Instruct-v0.3", stem="quiz")
    insert_run(data_dir, status="completed", tier="high", repo_id="Qwen/Qwen2.5-0.5B-Instruct", stem="quiz")

    assert hist.run_history(10, 0, status="completed")["total"] == 2
    assert hist.run_history(10, 0, tier="high")["total"] == 2
    assert hist.run_history(10, 0, repo_id="Mistral/Mistral-7B-Instruct-v0.3")["total"] == 1
    assert hist.run_history(10, 0, dataset_stem="quiz")["total"] == 2
    assert hist.run_history(10, 0, status="completed", tier="high")["total"] == 1
    # query: case-insensitive substring over repo/stem/status/tier.
    assert hist.run_history(10, 0, query="MISTRAL")["total"] == 1
    assert hist.run_history(10, 0, query="qwen")["total"] == 2
    assert hist.run_history(10, 0, query="drill")["total"] == 1
    assert hist.run_history(10, 0, query="completed")["total"] == 2
    assert hist.run_history(10, 0, query="no-such-thing")["total"] == 0


def test_run_history_pagination_bounds_and_walking(data_dir: Path) -> None:
    for index in range(5):
        insert_run(data_dir, started_at=f"2026-01-0{index + 1}T00:00:00+00:00")
    for bad_limit in (0, -1, 201, True, False, "10", 1.5, None):
        with pytest.raises(hist.HistoryError) as exc:
            hist.run_history(limit=bad_limit, offset=0)
        assert exc.value.code == "invalid_pagination"
    for bad_offset in (-1, True, "0", 0.5, None):
        with pytest.raises(hist.HistoryError) as exc:
            hist.run_history(limit=10, offset=bad_offset)
        assert exc.value.code == "invalid_pagination"
    assert hist.run_history(limit=200, offset=0)["total"] == 5

    seen: list[int] = []
    for offset in (0, 2, 4):
        page = hist.run_history(limit=2, offset=offset)
        assert page["total"] == 5 and page["offset"] == offset
        seen.extend(item["id"] for item in page["items"])
    assert sorted(seen) == [1, 2, 3, 4, 5] and len(seen) == len(set(seen))
    assert hist.run_history(limit=2, offset=99)["items"] == []


def test_run_history_rejects_invalid_filters(data_dir: Path) -> None:
    insert_run(data_dir)
    for kwargs in (
        {"status": "bogus"},
        {"status": 123},
        {"tier": "extreme"},
        {"tier": ""},
        {"repo_id": 42},
        {"repo_id": "   "},
        {"dataset_stem": ""},
        {"dataset_stem": "../escape"},
        {"dataset_stem": "CON"},
        {"query": 7},
    ):
        with pytest.raises(hist.HistoryError) as exc:
            hist.run_history(10, 0, **kwargs)
        assert exc.value.code == "invalid_filter"


def test_run_detail_invalid_stored_preset_is_null_not_projected(data_dir: Path) -> None:
    run_id = insert_run(data_dir, preset={"epochs": 1})
    detail = hist.run_detail(run_id)
    assert detail["preset"] is None and detail["preset_valid"] is False
    assert parse_stored_preset(json.dumps({"epochs": 1}), "low") is None


def test_run_detail_ignores_out_of_tree_db_paths(data_dir: Path, tmp_path: Path) -> None:
    run_id = insert_run(
        data_dir,
        losses=[{"loss": 1.0, "step": 1, "total_steps": 1}],
        log_lines=["inside-log"],
        checkpoints=((10, True),),
        adapter=True,
    )
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "trainer_log.jsonl").write_text('{"loss": 9.0, "step": 99}\n', encoding="utf-8")
    (outside / "train.log").write_text("outside-log-marker\n", encoding="utf-8")
    conn = db.connect()
    try:
        conn.execute(
            "UPDATE runs SET output_dir = ?, log_path = ? WHERE id = ?",
            (str(outside), str(outside / "train.log"), run_id),
        )
        conn.commit()
    finally:
        conn.close()

    detail = hist.run_detail(run_id)
    assert detail["progress"]["loss_count"] == 0
    assert detail["adapter"] == {"usable": False, "size_bytes": 0}
    assert detail["checkpoints"] == []
    assert detail["log_tail"] == []
    assert "outside-log-marker" not in json.dumps(detail)


def test_run_history_empty(data_dir: Path) -> None:
    assert hist.run_history(50, 0) == {"items": [], "total": 0, "limit": 50, "offset": 0}


def test_run_detail_losses_log_tail_and_checkpoints(data_dir: Path) -> None:
    losses = [{"loss": 3.0 - i * 0.01, "step": i, "total_steps": 250} for i in range(1, 251)]
    log_lines = [f"line {i}" for i in range(50)]
    log_lines.append("token hf_SYNTHETICSECRET1234567890abcd here")
    log_lines.append(f"path {data_dir / 'runs' / 'x' / 'train.log'} end")
    run_id = insert_run(
        data_dir,
        losses=losses,
        log_lines=log_lines,
        checkpoints=((200, False), (10, True), (100, True)),
    )

    detail = hist.run_detail(run_id)
    assert detail["id"] == run_id
    assert detail["progress"]["loss_count"] == 250
    assert len(detail["losses"]) == 200 and detail["losses_truncated"] is True
    assert detail["losses"][0]["step"] == 51 and detail["losses"][-1]["step"] == 250
    assert len(detail["log_tail"]) == 40 and detail["log_tail"][0] == "line 12"
    joined = "\n".join(detail["log_tail"])
    assert "hf_SYNTHETICSECRET1234567890abcd" not in joined and "hf_" not in joined
    assert str(data_dir) not in joined and "train.log" in joined
    output_dir = data_dir / "runs" / str(run_id) / "output"
    expected_checkpoints = [
        {
            "step": step,
            "name": f"checkpoint-{step}",
            "path": str(output_dir / f"checkpoint-{step}"),
            "has_trainer_state": has_state,
        }
        for step, has_state in ((10, True), (100, True), (200, False))
    ]
    assert detail["checkpoints"] == expected_checkpoints
    assert detail["hardware_snapshot"] is None
    assert detail["has_checkpoint"] is True  # checkpoint-10/100 carry trainer_state
    assert detail["resumable"] is False  # completed runs never resume


def test_run_detail_failed_without_checkpoint_not_resumable_and_error_detail(data_dir: Path) -> None:
    run_id = insert_run(
        data_dir,
        status="failed",
        exit_code=1,
        log_lines=[
            "training example:",
            "input_ids:",
            "[111, 222]",
            "inputs:",
            SYNTHETIC_PROMPT,
            "Traceback (most recent call last):",
            "TypeError: synthetic boom",
        ],
        checkpoints=((10, False),),  # dir without trainer_state is not a checkpoint
    )
    detail = hist.run_detail(run_id)
    assert detail["has_checkpoint"] is False
    assert detail["resumable"] is False
    assert detail["error_detail"] is not None and "TypeError: synthetic boom" in detail["error_detail"]
    assert SYNTHETIC_PROMPT not in json.dumps(detail)


def test_run_detail_rejects_bool_non_int_and_missing(data_dir: Path) -> None:
    real_id = insert_run(data_dir)
    for bad in (True, False, "1", 1.0, None, [real_id]):
        with pytest.raises(hist.HistoryError) as exc:
            hist.run_detail(bad)
        assert exc.value.code == "job_not_found"
    with pytest.raises(hist.HistoryError) as exc:
        hist.run_detail(999_999)
    assert exc.value.code == "job_not_found"
    assert hist.run_detail(real_id)["id"] == real_id


def test_projects_summary_uses_real_projects(data_dir: Path) -> None:
    # Schema v5: summaries come from real project rows (the slice-7 derived
    # grouping by stem was superseded); runs are linked by project_id.
    from ts_backend.projects import service as projects_svc

    quiz_project = projects_svc.create_project("quiz", goal="answer", dataset_stem="quiz")
    drill_project = projects_svc.create_project("drill", goal="style", dataset_stem="drill")
    drill_a = insert_run(data_dir, stem="drill", status="completed", started_at="2026-01-01T00:00:00+00:00")
    insert_score(drill_a, "validation", 0.6)
    insert_score(drill_a, "held_out", 1.0)
    drill_b = insert_run(
        data_dir,
        stem="drill",
        status="failed",
        repo_id="Mistral/Mistral-7B-Instruct-v0.3",
        started_at="2026-01-03T00:00:00+00:00",
    )
    drill_c = insert_run(data_dir, stem="drill", status="completed", started_at="2026-01-02T00:00:00+00:00")
    insert_score(drill_c, "validation", 0.8)
    quiz = insert_run(data_dir, stem="quiz", status="paused", started_at="2026-01-04T00:00:00+00:00")
    insert_score(quiz, "validation", 1.0, status="failed")

    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET project_id = ? WHERE dataset_stem = 'drill'", (drill_project["id"],))
        conn.execute("UPDATE runs SET project_id = ? WHERE dataset_stem = 'quiz'", (quiz_project["id"],))
        conn.commit()
    finally:
        conn.close()

    projects = hist.projects_summary()
    assert [p["dataset_stem"] for p in projects] == ["quiz", "drill"]
    assert next(p for p in projects if p["dataset_stem"] == "drill")["id"] == drill_project["id"]
    assert next(p for p in projects if p["dataset_stem"] == "drill")["goal"] == "style"

    drill = next(p for p in projects if p["dataset_stem"] == "drill")
    assert drill["run_count"] == 3
    assert drill["statuses"] == {"completed": 2, "failed": 1}
    assert drill["latest_run_id"] == drill_b and drill["latest_status"] == "failed"
    assert drill["best_validation_pass_rate"] == 0.8 and drill["best_validation_run_id"] == drill_c
    assert drill["models"] == ["Mistral/Mistral-7B-Instruct-v0.3", "Qwen/Qwen2.5-0.5B-Instruct"]

    quiz_project = next(p for p in projects if p["dataset_stem"] == "quiz")
    assert quiz_project["run_count"] == 1
    assert quiz_project["best_validation_pass_rate"] is None
    assert quiz_project["best_validation_run_id"] is None
    assert quiz_project["latest_run_id"] == quiz


def test_CTL_HIST_01_best_validation_run_ignores_held_out(data_dir: Path) -> None:
    run_a = insert_run(data_dir, started_at="2026-01-01T00:00:00+00:00")
    insert_score(run_a, "validation", 0.9)
    insert_score(run_a, "held_out", 0.0)
    run_b = insert_run(data_dir, started_at="2026-01-02T00:00:00+00:00")
    insert_score(run_b, "validation", 0.5)
    insert_score(run_b, "held_out", 1.0)  # perfect held-out must not win selection
    held_only = insert_run(data_dir, started_at="2026-01-03T00:00:00+00:00")
    insert_score(held_only, "held_out", 1.0)
    not_completed = insert_run(data_dir, status="failed", started_at="2026-01-04T00:00:00+00:00", error_code="crashed")
    insert_score(not_completed, "validation", 1.0)

    best = hist.best_validation_run()
    assert best is not None and best["id"] == run_a
    assert best["scores"]["validation"]["pass_rate"] == 0.9


def test_best_validation_run_tie_break_latest_and_none(data_dir: Path) -> None:
    older = insert_run(data_dir, started_at="2026-01-01T00:00:00+00:00")
    insert_score(older, "validation", 0.9)
    newer = insert_run(data_dir, started_at="2026-01-02T00:00:00+00:00")
    insert_score(newer, "validation", 0.9)
    best = hist.best_validation_run()
    assert best is not None and best["id"] == newer


def test_best_validation_ignores_structure_scored_runs(data_dir: Path) -> None:
    similarity_run = insert_run(data_dir, started_at="2026-01-01T00:00:00+00:00")
    insert_score(similarity_run, "validation", 0.5)
    structure_run = insert_run(data_dir, started_at="2026-01-02T00:00:00+00:00")
    conn = db.connect()
    try:
        conn.execute(
            "INSERT INTO evaluation_scores(run_id, split, metrics_json, created_at, status) "
            "VALUES (?, 'validation', ?, '2026-01-01T01:00:00+00:00', 'succeeded')",
            (
                structure_run,
                json.dumps({"metric": "structure", "n": 4, "pass_rate": 1.0, "avg_f1": 0.9, "rows": []}),
            ),
        )
        conn.commit()
    finally:
        conn.close()

    best = hist.best_validation_run()
    assert best is not None and best["id"] == similarity_run, "structure pass rates must not win best-run selection"


def test_best_validation_run_none_without_validation(data_dir: Path) -> None:
    run_id = insert_run(data_dir)
    insert_score(run_id, "held_out", 1.0)
    assert hist.best_validation_run() is None


def test_progress_total_from_dataset_rows(data_dir: Path) -> None:
    datasets = data_dir / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    (datasets / "rows-test-train.jsonl").write_text(
        "".join('{"instruction": "Q", "output": "A"}\n' for _ in range(16)), encoding="utf-8"
    )
    run_id = insert_run(
        data_dir,
        stem="rows-test",
        preset={**PRESETS["low"], "epochs": 2},
        losses=[{"loss": 1.0, "step": 2}],
    )
    item = hist.run_detail(run_id)
    # 16 rows / (1*4 per step) = 4 steps/epoch * 2 epochs = 8.
    assert item["progress"]["total_steps"] == 8
    assert item["progress"]["current_step"] == 2
