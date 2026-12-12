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


def test_structure_check_good_invalid_missing_wrong_and_extra() -> None:
    good = ev.structure_check('{"city": "Paris", "n": 1}', '{"city": "Paris", "n": 1}')
    assert good == {"valid_json": True, "missing_fields": [], "wrong_fields": [], "extra_fields": [], "pass": True}
    invalid = ev.structure_check('{"city": "Paris"}', "Paris is the capital")
    assert invalid["valid_json"] is False and invalid["pass"] is False and invalid["missing_fields"] == ["city"]
    missing = ev.structure_check('{"city": "Paris", "n": 1}', '{"city": "Paris"}')
    assert missing["valid_json"] is True and missing["missing_fields"] == ["n"] and missing["pass"] is False
    wrong = ev.structure_check('{"city": "Paris"}', '{"city": "Berlin"}')
    assert wrong["wrong_fields"] == ["city"] and wrong["pass"] is False
    extra = ev.structure_check('{"city": "Paris"}', '{"city": "Paris", "extra": 9}')
    assert extra["extra_fields"] == ["extra"] and extra["pass"] is True
    non_object_expected = ev.structure_check("Paris", '{"city": "Paris"}')
    assert non_object_expected["valid_json"] is True and non_object_expected["pass"] is True
    bool_trap = ev.structure_check('{"flag": true}', '{"flag": 1}')
    assert bool_trap["wrong_fields"] == ["flag"] and bool_trap["pass"] is False


def test_score_answers_structure_metric() -> None:
    scored = ev.score_answers(
        [
            {"instruction": "Q1", "expected": '{"a": 1}', "got": '{"a": 1}'},
            {"instruction": "Q2", "expected": '{"a": 1}', "got": "not json"},
            {"instruction": "Q3", "expected": '{"a": 1, "b": 2}', "got": '{"a": 1}'},
        ],
        metric="structure",
    )
    assert scored["metric"] == "structure"
    assert scored["n"] == 3 and scored["pass_rate"] == pytest.approx(1 / 3, abs=1e-4)
    assert scored["rows"][1]["valid_json"] is False
    assert scored["rows"][2]["missing_fields"] == ["b"]
    with pytest.raises(ValueError, match="unknown metric"):
        ev.score_answers([], metric="bogus")
    # Default remains similarity for every existing caller.
    assert ev.score_answers([{"instruction": "Q", "expected": "A B", "got": "A B"}])["metric"] == "similarity"


def _insert_run(data_dir: Path, status: str = "completed") -> int:
    conn = db.connect()
    try:
        cursor = conn.execute(
            "INSERT INTO runs(status, repo_id, dataset_stem, tier, quantization, preset_json, output_dir, log_path) "
            "VALUES (?, 'Qwen/Qwen2.5-0.5B-Instruct', 'drill', 'low', '4bit', '{}', ?, '')",
            (status, str(data_dir / "runs" / "1" / "output")),
        )
        run_id = int(cursor.lastrowid)
        conn.commit()
    finally:
        conn.close()
    # Inference guards require the downloaded base model + a complete adapter.
    model_dir = data_dir / "models" / "Qwen" / "Qwen2.5-0.5B-Instruct"
    model_dir.mkdir(parents=True, exist_ok=True)
    (model_dir / "config.json").write_text("{}", encoding="utf-8")
    adapter_dir = data_dir / "runs" / str(run_id) / "output"
    adapter_dir.mkdir(parents=True, exist_ok=True)
    (adapter_dir / "adapter_config.json").write_text("{}", encoding="utf-8")
    (adapter_dir / "adapter_model.safetensors").write_bytes(b"fake-weights")
    conn = db.connect()
    try:
        conn.execute("UPDATE runs SET output_dir = ? WHERE id = ?", (str(adapter_dir), run_id))
        conn.commit()
    finally:
        conn.close()
    return run_id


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


def test_CTL_EVAL_01_held_out_is_scored_exactly_once(data_dir: Path, monkeypatch) -> None:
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


def test_score_split_structure_metric_and_held_out_once_across_metrics(data_dir: Path, monkeypatch) -> None:
    run_id = _insert_run(data_dir)
    datasets = data_dir / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    rows = [
        {"instruction": "Q1?", "output": '{"city": "Paris"}'},
        {"instruction": "Q2?", "output": '{"city": "Paris", "n": 2}'},
    ]
    (datasets / "drill-held-out.jsonl").write_text(
        "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
    )
    (datasets / "drill-validation.jsonl").write_text(
        "".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8"
    )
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

    with pytest.raises(ev.EvaluationError) as exc:
        ev.score_split(run_id, "validation", metric="bogus")
    assert exc.value.code == "invalid_metric"

    first = ev.score_split(run_id, "held_out", metric="structure")
    assert first["metric"] == "structure" and first["pass_rate"] == 1.0 and first["already_scored"] is False
    assert calls["n"] == 1

    # Switching metric afterwards must NOT re-score held-out: stored wins.
    second = ev.score_split(run_id, "held_out", metric="similarity")
    assert second["already_scored"] is True and second["metric"] == "structure"
    assert calls["n"] == 1

    # Validation can be re-checked with the other metric.
    rescored = ev.score_split(run_id, "validation", metric="structure")
    assert rescored["metric"] == "structure" and rescored["pass_rate"] == 1.0


def test_chat_returns_tuned_only_answer(data_dir: Path, monkeypatch) -> None:
    run_id = _insert_run(data_dir)
    seen: dict = {}

    def fake_runner(payload):
        seen.update(payload)
        return {"answer": "Tuned only"}

    monkeypatch.setattr(ev, "_run_runner", fake_runner)
    result = ev.chat_with_run(run_id, "  Hello?  ")
    assert result["answer"] == "Tuned only"
    assert result["prompt"] == "Hello?"
    assert seen["mode"] == "chat"


def _echo_answers(payload) -> dict:
    return {
        "answers": [
            {"instruction": r["instruction"], "expected": r["expected"], "got": r["expected"]}
            for r in payload["rows"]
        ]
    }


def test_malformed_runner_result_does_not_burn_held_out(data_dir: Path, monkeypatch) -> None:
    run_id = _insert_run(data_dir)
    _write_split(data_dir, "drill-held-out.jsonl", 2)
    monkeypatch.setattr(ev, "_run_runner", lambda payload: {"answers": []})
    with pytest.raises(ev.EvaluationError) as exc:
        ev.score_split(run_id, "held_out")
    assert exc.value.code == "inference_failed"
    assert ev.list_scores(run_id)["scores"] == {}

    monkeypatch.setattr(ev, "_run_runner", _echo_answers)
    scored = ev.score_split(run_id, "held_out")
    assert scored["already_scored"] is False
    assert scored["pass_rate"] == 1.0


def test_concurrent_held_out_calls_infer_once(data_dir: Path, monkeypatch) -> None:
    import threading

    run_id = _insert_run(data_dir)
    _write_split(data_dir, "drill-held-out.jsonl", 2)
    calls = {"n": 0}
    barrier = threading.Barrier(2)

    def fake_runner(payload):
        calls["n"] += 1
        return _echo_answers(payload)

    monkeypatch.setattr(ev, "_run_runner", fake_runner)
    results: list[dict] = []
    errors: list[Exception] = []

    def worker() -> None:
        barrier.wait(timeout=5)
        try:
            results.append(ev.score_split(run_id, "held_out"))
        except Exception as exc:  # noqa: BLE001 - asserted below
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)
    # One call scores; the other either sees the stored result or a plain
    # busy/scoring-in-progress error — but inference must run exactly once.
    assert calls["n"] == 1
    assert len(results) >= 1
    assert all(r["pass_rate"] == 1.0 for r in results)
    listed = ev.list_scores(run_id)
    assert listed["scores"]["held_out"]["pass_rate"] == 1.0


def test_malformed_split_line_is_plain_error(data_dir: Path) -> None:
    run_id = _insert_run(data_dir)
    datasets = data_dir / "datasets"
    datasets.mkdir(parents=True, exist_ok=True)
    (datasets / "drill-validation.jsonl").write_text("{not json}\n", encoding="utf-8")
    with pytest.raises(ev.EvaluationError) as exc:
        ev.score_split(run_id, "validation")
    assert exc.value.code == "dataset_invalid"
