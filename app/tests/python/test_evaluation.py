"""Slice 5 evaluation: scoring math, held-out-once rule, ask plumbing."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ts_backend.evaluation import compare as ev
from ts_backend.storage import db


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def test_token_f1_and_pass_rule() -> None:
    assert ev.token_f1("the cat sat", "the cat sat") == 1.0
    assert ev.token_f1("the cat sat", "a dog runs") == 0.0
    scored = ev.score_answers(
        [
            {"instruction": "Q1", "expected": "Paris is the capital", "got": "Paris is the capital"},
            {"instruction": "Q2", "expected": "Paris is the capital", "got": "Paris, the capital city"},
            {"instruction": "Q3", "expected": "Paris is the capital", "got": "Berlin"},
        ]
    )
    assert scored["n"] == 3
    assert scored["rows"][0]["exact"] is True and scored["rows"][0]["pass"] is True
    assert scored["rows"][1]["pass"] is True  # F1 >= 0.5
    assert scored["rows"][2]["pass"] is False
    assert scored["pass_rate"] == pytest.approx(2 / 3, abs=1e-4)


def _insert_run(data_dir: Path, status: str = "completed") -> int:
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES (?, 'Qwen/Qwen2.5-0.5B-Instruct', 'drill', 'low', '4bit', '{}', ?, '')",
            (status, str(data_dir / "runs" / "1" / "output")),
        )
        conn.commit()
        return int(cursor.lastrowid)
    finally:
        conn.close()


def _write_split(data_dir: Path, name: str, rows: int) -> None:
    datasets = Path(data_dir) / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    lines = "".join(
        json.dumps({"instruction": f"Q{i}?", "output": f"A{i}"}) + "\n" for i in range(rows)
    )
    (datasets / name).write_text(lines, encoding="utf-8")


def test_ask_requires_completed_run(data_dir: Path) -> None:
    run_id = _insert_run(data_dir, status="running")
    with pytest.raises(ev.EvaluationError) as exc:
        ev.ask_question(run_id, "hello?")
    assert exc.value.code == "not_completed"

    with pytest.raises(ev.EvaluationError) as exc:
        ev.ask_question(9999, "hello?")
    assert exc.value.code == "job_not_found"


def test_ask_returns_base_and_tuned(data_dir: Path, monkeypatch) -> None:
    run_id = _insert_run(data_dir)
    seen: dict = {}

    def fake_runner(payload):
        seen.update(payload)
        return {"base_answer": "Base answer", "tuned_answer": "Tuned answer"}

    monkeypatch.setattr(ev, "_run_runner", fake_runner)
    result = ev.ask_question(run_id, "  Capital of France?  ")
    assert result["base_answer"] == "Base answer"
    assert result["tuned_answer"] == "Tuned answer"
    assert result["prompt"] == "Capital of France?"
    assert seen["adapter_dir"].endswith("output")
    assert seen["quantization_bit"] == 4


def test_held_out_is_scored_exactly_once(data_dir: Path, monkeypatch) -> None:
    run_id = _insert_run(data_dir)
    _write_split(data_dir, "drill-held-out.jsonl", 3)
    _write_split(data_dir, "drill-validation.jsonl", 3)
    calls = {"n": 0}

    def fake_runner(payload):
        calls["n"] += 1
        return {
            "answers": [
                {"instruction": r["instruction"], "expected": r["expected"], "got": r["expected"]}
                for r in payload["rows"]
            ]
        }

    monkeypatch.setattr(ev, "_run_runner", fake_runner)

    first = ev.score_split(run_id, "held_out")
    assert first["already_scored"] is False
    assert first["pass_rate"] == 1.0
    assert calls["n"] == 1

    second = ev.score_split(run_id, "held_out")
    assert second["already_scored"] is True
    assert calls["n"] == 1, "held-out must not be re-scored (runner not called again)"

    # validation may be rescored
    ev.score_split(run_id, "validation")
    ev.score_split(run_id, "validation")
    assert calls["n"] == 3

    listed = ev.list_scores(run_id)
    assert set(listed["scores"]) == {"held_out", "validation"}


def test_score_rejects_bad_split(data_dir: Path) -> None:
    run_id = _insert_run(data_dir)
    with pytest.raises(ev.EvaluationError) as exc:
        ev.score_split(run_id, "train")
    assert exc.value.code == "invalid_split"
