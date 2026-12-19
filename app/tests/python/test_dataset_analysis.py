"""R-027/R-073 dataset insights: saved-dataset registry + measured statistics.

Everything here is real-file driven: the import path writes the split files,
then the analysis reads them back. No dataset text is asserted beyond the
clipped preview rows the UI is allowed to show.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ts_backend.datasets import analysis as an
from ts_backend.datasets import import_data as imp
from ts_backend.storage import db


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def write_rows(path: Path, rows: list[dict[str, str]]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
    return path


def make_csv(path: Path, count: int) -> Path:
    lines = ["question,answer"] + [f"Question {i}?, Answer number {i} with a few words." for i in range(count)]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


CHECK_IDS = {
    "empty_fields",
    "duplicate_pairs",
    "conflicting_answers",
    "near_duplicate_questions",
    "short_answers",
    "long_examples",
    "whitespace",
    "non_ascii",
    "invalid_lines",
    "tiny_dataset",
    "splits_missing",
}


def test_list_datasets_reads_saved_files(data_dir: Path) -> None:
    source = make_csv(data_dir / "qa.csv", 20)
    summary = imp.import_file(str(source))

    saved = an.list_datasets()
    assert [d["stem"] for d in saved] == ["qa"]
    entry = saved[0]
    assert entry["examples"] == 20
    assert entry["splits"] == summary["splits"]
    assert entry["bytes"] > 0
    assert set(entry["splits_present"]) == {"train", "validation", "held_out"}
    # the combined {stem}.jsonl is not mistaken for a second dataset
    assert len(saved) == 1


def test_list_includes_legacy_combined_only(data_dir: Path) -> None:
    write_rows(data_dir / "datasets" / "legacy.jsonl", [{"instruction": "Q", "output": "A"}])
    saved = an.list_datasets()
    assert saved == [
        {
            "stem": "legacy",
            "splits": {"all": 1},
            "examples": 1,
            "bytes": saved[0]["bytes"],
            "splits_present": ["all"],
        }
    ]


def test_list_is_empty_without_datasets_dir(data_dir: Path) -> None:
    assert an.list_datasets() == []


def test_analyze_dataset_measures_real_splits(data_dir: Path) -> None:
    make_csv(data_dir / "drill.csv", 100)
    summary = imp.import_file(str(data_dir / "drill.csv"))

    stats = an.analyze_dataset("drill")

    assert stats["stem"] == "drill"
    assert stats["examples"] == 100
    assert stats["sampled"] is False
    assert stats["invalid_lines"] == 0
    assert {s["name"]: s["examples"] for s in stats["splits"]} == summary["splits"]
    assert abs(sum(s["pct"] for s in stats["splits"]) - 100) <= 0.2

    for field in ("question", "answer", "tokens"):
        lengths = stats["lengths"][field]
        assert lengths["min"] <= lengths["median"] <= lengths["p90"] <= lengths["p99"] <= lengths["max"]
        assert sum(b["count"] for b in lengths["histogram"]) == 100

    vocab = stats["vocabulary"]
    assert vocab["total_words"] > 0
    assert 0 < vocab["unique_words"] <= vocab["total_words"]
    assert 0 <= vocab["type_token_ratio"] <= 1
    assert vocab["avg_question_words"] > 0 and vocab["avg_answer_words"] > 0
    assert vocab["top_words"], "content words are reported"
    assert all(w["word"] not in an.STOPWORDS for w in vocab["top_words"])

    classes = stats["characters"]["classes"]
    assert [c["id"] for c in classes] == ["letters", "digits", "punctuation", "spaces", "other"]
    assert abs(sum(c["count"] for c in classes) - sum(
        len(f"Question {i}?") + len(f"Answer number {i} with a few words.") for i in range(100)
    )) == 0
    assert abs(sum(c["pct"] for c in classes) - 100) <= 0.3

    quality = stats["quality"]
    assert {c["id"] for c in quality["checks"]} == CHECK_IDS
    assert all(c["status"] in {"pass", "warn", "fail", "info"} for c in quality["checks"])
    assert 0 <= quality["score"] <= 100

    assert len(stats["scatter"]["points"]) == 100
    assert stats["scatter"]["sampled"] is False
    assert all(set(p) == {"question", "answer"} for p in stats["scatter"]["points"])
    assert set(stats["preview"]) == {"train", "validation", "held_out"}
    assert all(len(rows) <= an.MAX_PREVIEW_PER_SPLIT for rows in stats["preview"].values())
    assert stats["files"] and all(f["bytes"] > 0 for f in stats["files"])


def test_analyze_flags_quality_problems(data_dir: Path) -> None:
    rows = [
        {"instruction": "Same question?", "output": "First answer"},
        {"instruction": "Same question?", "output": "First answer"},      # exact duplicate
        {"instruction": "Same question?", "output": "Different answer"},  # conflict
        {"instruction": "same question?", "output": "Other answer"},      # near duplicate
        {"instruction": "Short?", "output": "x"},                          # short answer
        {"instruction": "Messy?  ", "output": " spaced "},                 # whitespace
        {"instruction": "Café?", "output": "Oui"},                         # non-ascii
    ]
    path = write_rows(data_dir / "datasets" / "issues-train.jsonl", rows)
    path.write_text(path.read_text(encoding="utf-8") + "not json\n", encoding="utf-8")

    stats = an.analyze_dataset("issues")
    counts = {c["id"]: c["count"] for c in stats["quality"]["checks"]}

    assert stats["examples"] == 7
    assert stats["invalid_lines"] == 1
    assert counts["invalid_lines"] == 1
    assert counts["duplicate_pairs"] == 1
    assert counts["conflicting_answers"] == 1
    # the conflict row and the case-only variant both repeat a normalized question
    assert counts["near_duplicate_questions"] == 2
    assert counts["short_answers"] == 1
    assert counts["whitespace"] == 1
    assert counts["non_ascii"] == 1
    # under 10 examples the split check is deliberately skipped
    assert counts["splits_missing"] == 0
    assert stats["quality"]["score"] < 100

    by_id = {c["id"]: c["status"] for c in stats["quality"]["checks"]}
    assert by_id["invalid_lines"] == "fail"
    assert by_id["duplicate_pairs"] == "warn"
    assert by_id["non_ascii"] == "info"


def test_analyze_rejects_bad_stems_and_missing(data_dir: Path) -> None:
    for bad in ("../escape", "a/b", "", "  ", None, 42):
        with pytest.raises(imp.DatasetImportError) as exc:
            an.analyze_dataset(bad)
        assert exc.value.code == "invalid_stem"
    with pytest.raises(imp.DatasetImportError) as exc:
        an.analyze_dataset("never-imported")
    assert exc.value.code == "dataset_not_found"


def test_analyze_is_bounded(data_dir: Path, monkeypatch) -> None:
    monkeypatch.setattr(an, "MAX_ANALYZE_ROWS", 3)
    write_rows(data_dir / "datasets" / "big-train.jsonl", [{"instruction": f"Q{i}", "output": "A"} for i in range(50)])
    stats = an.analyze_dataset("big")
    assert stats["examples"] == 3
    assert stats["sampled"] is True


def test_analyze_combined_only_falls_back(data_dir: Path) -> None:
    write_rows(data_dir / "datasets" / "only.jsonl", [{"instruction": "Q", "output": "A"}])
    stats = an.analyze_dataset("only")
    assert [s["name"] for s in stats["splits"]] == ["all"]
    assert stats["examples"] == 1


def test_histogram_has_overflow_bucket(data_dir: Path) -> None:
    huge = "x" * 5000
    write_rows(data_dir / "datasets" / "huge-train.jsonl", [{"instruction": huge, "output": huge}])
    stats = an.analyze_dataset("huge")
    assert stats["lengths"]["question"]["histogram"][-1]["label"] == "2048+"
    assert stats["lengths"]["question"]["histogram"][-1]["count"] == 1
    assert stats["lengths"]["question"]["max"] == 5000


def test_missing_splits_are_flagged_when_a_split_is_expected(data_dir: Path) -> None:
    write_rows(
        data_dir / "datasets" / "many-train.jsonl",
        [{"instruction": f"Q{i}?", "output": "An answer"} for i in range(12)],
    )
    stats = an.analyze_dataset("many")
    by_id = {c["id"]: c for c in stats["quality"]["checks"]}
    assert by_id["splits_missing"]["status"] == "warn"
    assert by_id["splits_missing"]["count"] == 2


def test_small_dataset_warns_and_caps_score(data_dir: Path) -> None:
    write_rows(data_dir / "datasets" / "tiny-train.jsonl", [{"instruction": "Q?", "output": "A decent answer"}])
    stats = an.analyze_dataset("tiny")
    by_id = {c["id"]: c for c in stats["quality"]["checks"]}
    assert by_id["tiny_dataset"]["status"] == "warn"
    assert stats["quality"]["score"] <= 90
