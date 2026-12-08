"""Import a user file into a normalized Alpaca dataset (DESIGN slice 2).

Reads CSV/JSON/JSONL/Excel, maps question/answer columns, reports problems
(empty rows, duplicates, conflicting answers) in plain counts, removes exact
duplicates, and writes the cleaned set plus a reproducible
train/validation/held-out split under the user's data directory. The
original file is only ever read, never modified.

Messages here are written for the Simple UI: what happened + what to do,
never a raw traceback (DESIGN §5).
"""

from __future__ import annotations

import csv
import io
import json
import random
from pathlib import Path
from typing import Any

from ..system.settings import get_settings

SUPPORTED_EXTENSIONS = {".csv", ".json", ".jsonl", ".xlsx"}
QUESTION_KEYS = ("question", "instruction", "prompt")
ANSWER_KEYS = ("answer", "output", "response")
SPLIT_SEED = 42

EXAMPLE_CSV = """question,answer
What is the capital of France?,The capital of France is Paris.
How do I reset my password?,Go to Settings, then choose Reset password.
What are the opening hours?,We are open Monday to Friday, 9am to 5pm.
How much does shipping cost?,Shipping is free on orders over 50.
Can I return an item?,Yes, returns are free within 30 days.
Where is my order?,You can track your order from the link in your email.
Do you offer support on weekends?,Support is available Saturday 10am to 2pm.
What payment methods do you accept?,We accept cards, bank transfer, and cash on delivery.
How do I change my address?,Update your address in your account settings.
Is my data private?,Your data stays on this computer and is never uploaded.
"""


class DatasetImportError(ValueError):
    """A user-facing import failure with a stable machine code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def template_csv() -> str:
    """The starter template users download before adding their own examples."""
    return (
        "question,answer\n"
        "What is the capital of France?,The capital of France is Paris.\n"
        "How do I reset my password?,Go to Settings, then choose Reset password.\n"
    )


def _decode(data: bytes) -> tuple[str, str]:
    try:
        return data.decode("utf-8-sig"), "utf-8"
    except UnicodeDecodeError:
        return data.decode("cp1252"), "windows-1252 (recovered)"


def _detect_columns(fieldnames: list[str]) -> tuple[str, str]:
    lowered = {name.strip().lower(): name for name in fieldnames if name}
    question = next((lowered[k] for k in QUESTION_KEYS if k in lowered), None)
    answer = next((lowered[k] for k in ANSWER_KEYS if k in lowered), None)
    if question is None or answer is None:
        found = ", ".join(fieldnames) or "no columns"
        raise DatasetImportError(
            "bad_columns",
            f"We couldn't find question and answer columns. Found: {found}. "
            "Use the starter template and try again.",
        )
    return question, answer


def _rows_from_csv(text: str) -> tuple[list[dict[str, Any]], tuple[str, str]]:
    reader = csv.DictReader(io.StringIO(text))
    if not reader.fieldnames:
        raise DatasetImportError(
            "empty_file", "This file is empty. Add at least one question and answer, then try again."
        )
    columns = _detect_columns(list(reader.fieldnames))
    return list(reader), columns


def _rows_from_json(text: str) -> tuple[list[dict[str, Any]], tuple[str, str]]:
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise DatasetImportError(
            "invalid_file", "This file doesn't look like a valid data file. Try a CSV, JSON, or Excel file."
        ) from exc
    if isinstance(parsed, dict):
        parsed = parsed.get("data") or parsed.get("examples") or []
    if not isinstance(parsed, list) or not all(isinstance(item, dict) for item in parsed):
        raise DatasetImportError(
            "invalid_file", "This file doesn't look like a list of examples. Try a CSV, JSON, or Excel file."
        )
    if not parsed:
        raise DatasetImportError("empty_file", "This file has no examples. Add at least one question and answer.")
    columns = _detect_columns(list(parsed[0].keys()))
    return parsed, columns


def _rows_from_jsonl(text: str) -> tuple[list[dict[str, Any]], tuple[str, str]]:
    rows: list[dict[str, Any]] = []
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError as exc:
            raise DatasetImportError(
                "invalid_file", "One line in this file isn't valid. Check the file and try again."
            ) from exc
        if not isinstance(item, dict):
            raise DatasetImportError("invalid_file", "This file doesn't look like a list of examples.")
        rows.append(item)
    if not rows:
        raise DatasetImportError("empty_file", "This file has no examples. Add at least one question and answer.")
    return rows, _detect_columns(list(rows[0].keys()))


def _rows_from_xlsx(path: Path) -> tuple[list[dict[str, Any]], tuple[str, str]]:
    try:
        import openpyxl
    except ImportError as exc:  # pragma: no cover - openpyxl is a pinned dep
        raise DatasetImportError("invalid_file", "Excel support is unavailable in this build.") from exc
    try:
        workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    except Exception as exc:
        raise DatasetImportError(
            "invalid_file", "This Excel file couldn't be opened. Check the file and try again."
        ) from exc
    sheet = workbook.active
    rows_iter = sheet.iter_rows(values_only=True)
    try:
        header = next(rows_iter)
    except StopIteration as exc:
        raise DatasetImportError("empty_file", "This file is empty. Add at least one question and answer.") from exc
    fieldnames = [str(h).strip() if h is not None else "" for h in header]
    columns = _detect_columns(fieldnames)
    rows = [dict(zip(fieldnames, row, strict=False)) for row in rows_iter]
    return rows, columns


def read_rows(path: Path) -> tuple[list[dict[str, Any]], tuple[str, str], str]:
    data = path.read_bytes()
    if not data:
        raise DatasetImportError(
            "empty_file", "This file is empty. Add at least one question and answer, then try again."
        )
    suffix = path.suffix.lower()
    if suffix == ".xlsx":
        rows, columns = _rows_from_xlsx(path)
        return rows, columns, "utf-8"
    text, encoding = _decode(data)
    if suffix == ".csv":
        rows, columns = _rows_from_csv(text)
    elif suffix == ".jsonl":
        rows, columns = _rows_from_jsonl(text)
    else:  # .json
        rows, columns = _rows_from_json(text)
    return rows, columns, encoding


def clean_pairs(
    pairs: list[tuple[str, str]],
) -> tuple[list[dict[str, str]], dict[str, int]]:
    """Trim, drop empties, dedupe exact pairs, flag conflicting answers."""
    cleaned: list[dict[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    seen_questions: dict[str, str] = {}
    report = {"empty_skipped": 0, "duplicates_removed": 0, "conflicting": 0}
    for raw_question, raw_answer in pairs:
        question = (raw_question or "").strip()
        answer = (raw_answer or "").strip()
        if not question or not answer:
            report["empty_skipped"] += 1
            continue
        if (question, answer) in seen_pairs:
            report["duplicates_removed"] += 1
            continue
        if question in seen_questions and seen_questions[question] != answer:
            report["conflicting"] += 1
            continue
        seen_pairs.add((question, answer))
        seen_questions[question] = answer
        cleaned.append({"instruction": question, "output": answer})
    report["problems"] = report["empty_skipped"] + report["duplicates_removed"] + report["conflicting"]
    report["fixed"] = report["duplicates_removed"]
    return cleaned, report


def split_rows(rows: list[dict[str, str]]) -> dict[str, list[dict[str, str]]]:
    """Reproducible train/validation/held-out split (DESIGN slice 2)."""
    shuffled = list(rows)
    random.Random(SPLIT_SEED).shuffle(shuffled)
    if len(shuffled) < 3:
        return {"train": shuffled, "validation": [], "held_out": []}
    band = max(1, round(len(shuffled) * 0.1))
    held_out = shuffled[:band]
    validation = shuffled[band : 2 * band]
    train = shuffled[2 * band :]
    return {"train": train, "validation": validation, "held_out": held_out}


def _write_jsonl(path: Path, rows: list[dict[str, str]]) -> None:
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")


def import_file(raw_path: str) -> dict[str, Any]:
    """Validate, clean, split and persist one user file. Original untouched."""
    path = Path(raw_path.strip()) if isinstance(raw_path, str) else Path()
    if not raw_path or not str(raw_path).strip():
        raise DatasetImportError("invalid_path", "Choose a file first, then try again.")
    if not path.is_absolute():
        raise DatasetImportError(
            "invalid_path",
            "We need the full path to your file. Drop the file onto the page or browse for it.",
        )
    if not path.exists() or not path.is_file():
        raise DatasetImportError("file_not_found", "We couldn't find that file. Choose it again and try again.")
    if path.suffix.lower() not in SUPPORTED_EXTENSIONS:
        raise DatasetImportError(
            "unsupported_file",
            "We can read CSV, JSON, and Excel files. Convert this one to CSV and try again.",
        )

    rows, (q_key, a_key), encoding = read_rows(path)
    pairs = [(str(r.get(q_key) or ""), str(r.get(a_key) or "")) for r in rows]
    cleaned, report = clean_pairs(pairs)
    if not cleaned:
        raise DatasetImportError(
            "no_usable_examples",
            f"We found {len(pairs)} examples but none were usable. "
            "Each example needs a question and an answer - check the file and try again.",
        )

    settings = get_settings()
    out_dir = Path(settings["data_directory"]) / "datasets"
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = path.stem or "dataset"

    _write_jsonl(out_dir / f"{stem}.jsonl", cleaned)
    splits = split_rows(cleaned)
    _write_jsonl(out_dir / f"{stem}-train.jsonl", splits["train"])
    _write_jsonl(out_dir / f"{stem}-validation.jsonl", splits["validation"])
    _write_jsonl(out_dir / f"{stem}-held-out.jsonl", splits["held_out"])

    info_path = out_dir / "dataset_info.json"
    info: dict[str, Any] = {}
    if info_path.exists():
        try:
            info = json.loads(info_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            info = {}
    info[stem] = {
        "file_name": f"{stem}.jsonl",
        "formatting": "alpaca",
        "columns": {"prompt": "instruction", "response": "output"},
    }
    info_path.write_text(json.dumps(info, indent=2, ensure_ascii=False), encoding="utf-8")

    return {
        "file_name": path.name,
        "total_examples": len(pairs),
        "usable": len(cleaned),
        "problems": report["problems"],
        "fixed": report["fixed"],
        "empty_skipped": report["empty_skipped"],
        "duplicates_removed": report["duplicates_removed"],
        "conflicting": report["conflicting"],
        "encoding": encoding,
        "columns": {"question": q_key, "answer": a_key},
        "splits": {name: len(part) for name, part in splits.items()},
        "output_path": str(out_dir / f"{stem}.jsonl"),
        "info_path": str(info_path),
        "preview": [{"question": r["instruction"], "answer": r["output"]} for r in cleaned[:5]],
    }


def import_example_data() -> dict[str, Any]:
    """Write the built-in example file into the data folder and import it."""
    settings = get_settings()
    out_dir = Path(settings["data_directory"]) / "datasets"
    out_dir.mkdir(parents=True, exist_ok=True)
    example_path = out_dir / "example-questions.csv"
    example_path.write_text(EXAMPLE_CSV, encoding="utf-8")
    return import_file(str(example_path))
