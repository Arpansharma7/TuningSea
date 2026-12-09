"""Slice 2 import: CSV/JSON/JSONL/Excel -> cleaned, split, registered dataset.

The original file must stay byte-identical; problems are reported as plain
counts (empty rows, duplicates removed, conflicting answers).
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from ts_backend.datasets import import_data as imp
from ts_backend.storage import db


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    db.initialize(app_version="0.1.0")
    return tmp_path


def write(path: Path, text: str, encoding: str = "utf-8") -> Path:
    path.write_text(text, encoding=encoding)
    return path


def test_dataset_stem_rule_allows_user_names_but_rejects_traversal() -> None:
    assert imp.validate_dataset_stem("my dataset café") == "my dataset café"
    assert imp.validate_dataset_stem("café-2026") == "café-2026"
    invalid_stems = (
        "",
        " drill",
        "drill ",
        "../escape",
        "a/b",
        "a\\b",
        "a..b",
        "CON",
        "con.txt",
        "COM1",
        "bad\x01name",
        42,
        None,
    )
    for invalid in invalid_stems:
        assert imp.validate_dataset_stem(invalid) is None, invalid
    assert imp.dataset_fingerprints("../escape") == {"train": "", "validation": "", "held_out": ""}


def test_csv_import_cleans_splits_and_leaves_original(data_dir: Path, tmp_path: Path) -> None:
    source = write(
        tmp_path / "qa.csv",
        "question,answer\n"
        "Q1?,A1\n"
        "Q1?,A1\n"  # exact duplicate -> removed
        "Q2?,A2\n"
        ",orphan answer\n"  # empty question -> skipped
        "Q3?,A3\n"
        "Q3?,different\n"  # conflicting answer -> skipped
        "Q4?,A4\n"
        "Q5?,A5\n"
        "Q6?,A6\n"
        "Q7?,A7\n"
        "Q8?,A8\n"
        "Q9?,A9\n"
        "Q10?,A10\n",
    )
    before = source.read_bytes()

    summary = imp.import_file(str(source))

    assert source.read_bytes() == before, "original file must stay untouched"
    assert summary["total_examples"] == 13
    assert summary["usable"] == 10
    assert summary["problems"] == 3
    assert summary["fixed"] == 1
    assert summary["duplicates_removed"] == 1
    assert summary["empty_skipped"] == 1
    assert summary["conflicting"] == 1
    splits = summary["splits"]
    assert splits["train"] + splits["validation"] + splits["held_out"] == 10
    # 10 usable examples -> small-set rule (70/15/15): bands of 2
    assert splits["held_out"] == 2 and splits["validation"] == 2 and splits["train"] == 6
    assert summary["small_data"] is True
    assert "70%" in summary["split_rule"]
    # duplicate-question rule: first answer wins, the conflict is reported
    assert summary["conflict_example"] == {
        "question": "Q3?",
        "kept_answer": "A3",
        "skipped_answer": "different",
    }

    out_jsonl = Path(summary["output_path"])
    rows = [json.loads(line) for line in out_jsonl.read_text(encoding="utf-8").splitlines()]
    assert rows[0]["instruction"].startswith("Q")
    assert all(set(r) == {"instruction", "output"} for r in rows)

    info = json.loads(Path(summary["info_path"]).read_text(encoding="utf-8"))
    assert info["qa"]["formatting"] == "alpaca"
    assert info["qa"]["file_name"] == "qa-train.jsonl", "training must use the train split only"
    assert info["qa_validation"]["file_name"] == "qa-validation.jsonl"
    assert summary["preview"][0]["question"] == "Q1?"


def test_instruction_output_columns_are_accepted(data_dir: Path, tmp_path: Path) -> None:
    source = write(tmp_path / "alt.csv", "instruction,output\nSay hi,Hello\n")
    summary = imp.import_file(str(source))
    assert summary["usable"] == 1
    assert summary["columns"] == {"question": "instruction", "answer": "output"}


def test_json_and_jsonl(data_dir: Path, tmp_path: Path) -> None:
    rows = [{"question": "Q?", "answer": "A"}, {"question": "Q2?", "answer": "A2"}]
    json_path = write(tmp_path / "a.json", json.dumps(rows))
    assert imp.import_file(str(json_path))["usable"] == 2

    jsonl_path = write(tmp_path / "b.jsonl", '{"question":"Q?","answer":"A"}\n{"question":"Q2?","answer":"A2"}\n')
    assert imp.import_file(str(jsonl_path))["usable"] == 2


def test_excel_import(data_dir: Path, tmp_path: Path) -> None:
    openpyxl = pytest.importorskip("openpyxl")
    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.append(["question", "answer"])
    sheet.append(["Q?", "A"])
    sheet.append(["Q2?", "A2"])
    source = tmp_path / "sheet.xlsx"
    workbook.save(source)

    summary = imp.import_file(str(source))
    assert summary["usable"] == 2
    assert summary["preview"][0] == {"question": "Q?", "answer": "A"}


def test_latin1_encoding_is_recovered(data_dir: Path, tmp_path: Path) -> None:
    source = tmp_path / "latin.csv"
    source.write_bytes("question,answer\nCafé?,Oui, café fermé\n".encode("cp1252"))
    summary = imp.import_file(str(source))
    assert summary["usable"] == 1
    assert "windows-1252" in summary["encoding"]


def test_bad_inputs_report_plain_codes(data_dir: Path, tmp_path: Path) -> None:
    empty = write(tmp_path / "empty.csv", "")
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(empty))
    assert exc.value.code == "empty_file"

    bad_columns = write(tmp_path / "bad.csv", "name,age\nBob,3\n")
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(bad_columns))
    assert exc.value.code == "bad_columns"
    assert "question" in exc.value.message

    notes = write(tmp_path / "notes.txt", "hello")
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(notes))
    assert exc.value.code == "unsupported_file"

    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(tmp_path / "missing.csv"))
    assert exc.value.code == "file_not_found"

    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file("relative.csv")
    assert exc.value.code == "invalid_path"

    unusable = write(tmp_path / "blank.csv", "question,answer\n,\n,\n")
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(unusable))
    assert exc.value.code == "no_usable_examples"


def test_file_size_limit(data_dir: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(imp, "MAX_FILE_BYTES", 64)
    source = write(tmp_path / "big.csv", "question,answer\n" + "Q?,A\n" * 40)
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(source))
    assert exc.value.code == "file_too_large"
    assert "MB limit" in exc.value.message or "limit" in exc.value.message


def test_row_limit_streams_and_stops(data_dir: Path, tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(imp, "MAX_ROWS", 5)
    source = write(tmp_path / "many.csv", "question,answer\n" + "".join(f"Q{i}?,A{i}\n" for i in range(50)))
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(source))
    assert exc.value.code == "too_many_rows"


def test_excel_zip_bomb_is_rejected_before_open(data_dir: Path, tmp_path: Path) -> None:
    import zipfile

    source = tmp_path / "bomb.xlsx"
    with zipfile.ZipFile(source, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("xl/worksheets/sheet1.xml", "<x>" + "A" * 5_000_000 + "</x>")
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(source))
    assert exc.value.code in {"excel_too_large", "invalid_file"}


def test_excel_row_limit(data_dir: Path, tmp_path: Path, monkeypatch) -> None:
    openpyxl = pytest.importorskip("openpyxl")
    monkeypatch.setattr(imp, "MAX_EXCEL_ROWS", 2)
    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.append(["question", "answer"])
    for i in range(10):
        sheet.append([f"Q{i}?", f"A{i}"])
    source = tmp_path / "many.xlsx"
    workbook.save(source)
    with pytest.raises(imp.DatasetImportError) as exc:
        imp.import_file(str(source))
    assert exc.value.code == "too_many_rows"


def test_split_rule_by_size() -> None:
    rows = [{"instruction": f"Q{i}", "output": "A"} for i in range(6)]
    splits, rule = imp.split_rows(rows)
    assert len(splits["train"]) == 6 and splits["validation"] == [] and splits["held_out"] == []
    assert "too few" in rule

    rows = [{"instruction": f"Q{i}", "output": "A"} for i in range(100)]
    splits, rule = imp.split_rows(rows)
    assert (len(splits["train"]), len(splits["validation"]), len(splits["held_out"])) == (80, 10, 10)
    assert rule.startswith("80%")


def test_template_and_example_data(data_dir: Path) -> None:
    template = imp.template_csv()
    assert template.splitlines()[0] == "question,answer"
    assert len(template.splitlines()) == 3

    summary = imp.import_example_data()
    assert summary["usable"] >= 8
    assert Path(summary["output_path"]).exists()
