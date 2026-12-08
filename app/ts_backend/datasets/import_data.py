"""Import a user file into a normalized Alpaca dataset (DESIGN slice 2).

Reads CSV/JSON/JSONL/Excel (streamed for CSV/JSONL, read-only for Excel with
size/row/zip-expansion limits), maps question/answer columns, reports
problems (empty rows, duplicates, conflicting answers) in plain counts,
removes exact duplicates, and writes the cleaned set plus a reproducible
split under the user's data directory. The original file is only ever read,
never modified.

Duplicate-question rule: if the same question appears with different
answers, the FIRST answer wins and later ones are skipped (counted as
conflicts, with one example reported back).

Messages here are written for the Simple UI: what happened + what to do,
never a raw traceback (DESIGN §5).
"""

from __future__ import annotations

import csv
import io
import json
import random
import zipfile
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import Any

from ..artifacts import file_sha256
from ..system.settings import get_settings

SUPPORTED_EXTENSIONS = {".csv", ".json", ".jsonl", ".xlsx"}
QUESTION_KEYS = ("question", "instruction", "prompt")
ANSWER_KEYS = ("answer", "output", "response")
SPLIT_SEED = 42

MAX_FILE_BYTES = 100 * 1024**2
MAX_ROWS = 200_000
MAX_EXCEL_ROWS = 50_000
MAX_ZIP_EXPANSION = 100
MAX_ZIP_ENTRY_BYTES = 500 * 1024**2
SMALL_DATA_THRESHOLD = 50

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


SPLIT_FILE_PATTERNS = {
    "train": "{stem}-train.jsonl",
    "validation": "{stem}-validation.jsonl",
    "held_out": "{stem}-held-out.jsonl",
}


def validate_dataset_stem(stem: Any) -> str | None:
    """One stem rule for import, training, evaluation, and history.

    Stems originate from user filenames, so spaces and non-ASCII letters are
    valid. Reject only values that cannot be one safe filename component:
    empty/whitespace-only, path separators, traversal tokens, control
    characters, surrounding whitespace (stem is never trimmed silently), or
    Windows reserved device names.
    """
    if not isinstance(stem, str) or not stem or stem != stem.strip():
        return None
    if stem in {".", ".."} or ".." in stem or "/" in stem or "\\" in stem:
        return None
    if any(ord(char) < 32 or ord(char) == 127 for char in stem):
        return None
    reserved = stem.rsplit(".", 1)[0].upper()
    if reserved in {
        "CON", "PRN", "AUX", "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }:
        return None
    return stem


def split_path(stem: str, split: str, data_directory: str | Path | None = None) -> Path:
    if validate_dataset_stem(stem) is None:
        raise ValueError("invalid dataset stem")
    pattern = SPLIT_FILE_PATTERNS[split]
    base = Path(data_directory) if data_directory is not None else Path(get_settings()["data_directory"])
    return base / "datasets" / pattern.format(stem=stem)


def dataset_fingerprints(stem: str, data_directory: str | Path | None = None) -> dict[str, str]:
    """sha256 per split file (empty string when that split file is absent)."""
    if validate_dataset_stem(stem) is None:
        return {split: "" for split in SPLIT_FILE_PATTERNS}
    fingerprints: dict[str, str] = {}
    for split in SPLIT_FILE_PATTERNS:
        path = split_path(stem, split, data_directory)
        fingerprints[split] = file_sha256(path) if path.is_file() else ""
    return fingerprints


def template_csv() -> str:
    """The starter template users download before adding their own examples."""
    return (
        "question,answer\n"
        "What is the capital of France?,The capital of France is Paris.\n"
        "How do I reset my password?,Go to Settings, then choose Reset password.\n"
    )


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


def _open_text(path: Path) -> tuple[io.TextIOWrapper, str]:
    """Stream a text file, sniffing utf-8-sig with a windows-1252 fallback."""
    raw = path.open("rb")
    peek = raw.read(65536)
    try:
        peek.decode("utf-8-sig")
        encoding = "utf-8-sig"
        label = "utf-8"
    except UnicodeDecodeError:
        encoding = "cp1252"
        label = "windows-1252 (recovered)"
    raw.seek(0)
    return io.TextIOWrapper(raw, encoding=encoding, newline=""), label


def _check_excel_zip(path: Path) -> None:
    """Reject zip-bomb style workbooks before openpyxl touches them."""
    try:
        with zipfile.ZipFile(path) as archive:
            infos = archive.infolist()
    except (zipfile.BadZipFile, OSError) as exc:
        raise DatasetImportError(
            "invalid_file", "This Excel file couldn't be opened. Check the file and try again."
        ) from exc
    total_uncompressed = sum(info.file_size for info in infos)
    compressed = path.stat().st_size
    if (
        len(infos) > 10_000
        or any(info.file_size > MAX_ZIP_ENTRY_BYTES for info in infos)
        or total_uncompressed > max(MAX_FILE_BYTES * MAX_ZIP_EXPANSION, compressed * MAX_ZIP_EXPANSION)
    ):
        raise DatasetImportError(
            "excel_too_large",
            "This Excel file expands to an unreasonable size when opened, so we won't open it. "
            "Save it as CSV and try again.",
        )


def iter_pairs(path: Path) -> tuple[tuple[str, str], str, Iterator[tuple[str, str]]]:
    """Open a supported file and stream (question, answer) pairs from it."""
    suffix = path.suffix.lower()
    if suffix == ".xlsx":
        return _iter_excel_pairs(path)
    if suffix == ".json":
        return _iter_json_pairs(path)

    stream, encoding = _open_text(path)
    if suffix == ".csv":
        reader = csv.DictReader(stream)
        if not reader.fieldnames:
            stream.close()
            raise DatasetImportError(
                "empty_file", "This file is empty. Add at least one question and answer, then try again."
            )
        columns = _detect_columns(list(reader.fieldnames))
        q_key, a_key = columns

        def from_csv() -> Iterator[tuple[str, str]]:
            try:
                for count, row in enumerate(reader, start=1):
                    if count > MAX_ROWS:
                        raise DatasetImportError(
                            "too_many_rows",
                            f"This file has more than {MAX_ROWS:,} examples. "
                            "Split it into smaller files and try again.",
                        )
                    yield (str(row.get(q_key) or ""), str(row.get(a_key) or ""))
            finally:
                stream.close()

        return columns, encoding, from_csv()

    # .jsonl: columns are known from the first non-empty line (lookahead).
    return _jsonl_with_header(stream, encoding)


def _jsonl_with_header(
    stream: io.TextIOWrapper, encoding: str
) -> tuple[tuple[str, str], str, Iterator[tuple[str, str]]]:
    first_line = ""
    for line in stream:
        if line.strip():
            first_line = line
            break
    if not first_line:
        stream.close()
        raise DatasetImportError("empty_file", "This file has no examples. Add at least one question and answer.")
    try:
        first = json.loads(first_line)
    except json.JSONDecodeError as exc:
        stream.close()
        raise DatasetImportError(
            "invalid_file", "One line in this file isn't valid. Check the file and try again."
        ) from exc
    if not isinstance(first, dict):
        stream.close()
        raise DatasetImportError("invalid_file", "This file doesn't look like a list of examples.")
    columns = _detect_columns(list(first.keys()))

    def generate() -> Iterator[tuple[str, str]]:
        try:
            yield (str(first.get(columns[0]) or ""), str(first.get(columns[1]) or ""))
            count = 1
            for line in stream:
                if not line.strip():
                    continue
                count += 1
                if count > MAX_ROWS:
                    raise DatasetImportError(
                        "too_many_rows",
                        f"This file has more than {MAX_ROWS:,} examples. Split it into smaller files and try again.",
                    )
                try:
                    item = json.loads(line)
                except json.JSONDecodeError as exc:
                    raise DatasetImportError(
                        "invalid_file", "One line in this file isn't valid. Check the file and try again."
                    ) from exc
                if not isinstance(item, dict):
                    raise DatasetImportError("invalid_file", "This file doesn't look like a list of examples.")
                yield (str(item.get(columns[0]) or ""), str(item.get(columns[1]) or ""))
        finally:
            stream.close()

    return columns, encoding, generate()


def _iter_json_pairs(path: Path) -> tuple[tuple[str, str], str, Iterator[tuple[str, str]]]:
    # JSON lists must be read whole; the file-size limit above bounds memory.
    text = path.read_text(encoding="utf-8-sig", errors="replace")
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
    if len(parsed) > MAX_ROWS:
        raise DatasetImportError(
            "too_many_rows",
            f"This file has more than {MAX_ROWS:,} examples. Split it into smaller files and try again.",
        )
    columns = _detect_columns(list(parsed[0].keys()))
    pairs = [(str(item.get(columns[0]) or ""), str(item.get(columns[1]) or "")) for item in parsed]
    return columns, "utf-8", iter(pairs)


def _iter_excel_pairs(path: Path) -> tuple[tuple[str, str], str, Iterator[tuple[str, str]]]:
    _check_excel_zip(path)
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
    q_idx = fieldnames.index(columns[0])
    a_idx = fieldnames.index(columns[1])

    def generate() -> Iterator[tuple[str, str]]:
        try:
            for count, row in enumerate(rows_iter, start=1):
                if count > MAX_EXCEL_ROWS:
                    raise DatasetImportError(
                        "too_many_rows",
                        f"This spreadsheet has more than {MAX_EXCEL_ROWS:,} rows. "
                        "Split it into smaller files and try again.",
                    )
                question = row[q_idx] if q_idx < len(row) else None
                answer = row[a_idx] if a_idx < len(row) else None
                yield ("" if question is None else str(question), "" if answer is None else str(answer))
        finally:
            workbook.close()

    return columns, "utf-8", generate()


def clean_pairs(
    pairs: Iterable[tuple[str, str]],
) -> tuple[list[dict[str, str]], dict[str, Any]]:
    """Trim, drop empties, dedupe exact pairs, flag conflicting answers.

    Duplicate-question rule: the FIRST answer wins. Later rows with the same
    question but a different answer are skipped and counted as conflicts;
    the first conflict is reported back as an example.
    """
    cleaned: list[dict[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    seen_questions: dict[str, str] = {}
    report: dict[str, Any] = {
        "empty_skipped": 0,
        "duplicates_removed": 0,
        "conflicting": 0,
        "conflict_example": None,
    }
    total = 0
    for raw_question, raw_answer in pairs:
        total += 1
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
            if report["conflict_example"] is None:
                report["conflict_example"] = {
                    "question": question,
                    "kept_answer": seen_questions[question],
                    "skipped_answer": answer,
                }
            continue
        seen_pairs.add((question, answer))
        seen_questions[question] = answer
        cleaned.append({"instruction": question, "output": answer})
    report["total"] = total
    report["problems"] = report["empty_skipped"] + report["duplicates_removed"] + report["conflicting"]
    report["fixed"] = report["duplicates_removed"]
    return cleaned, report


def split_rows(rows: list[dict[str, str]]) -> tuple[dict[str, list[dict[str, str]]], str]:
    """Reproducible split (DESIGN slice 2), sensible at small sizes.

    - fewer than 10 examples: everything trains (too few to split safely)
    - 10–49 examples: 70% train / 15% validation / 15% held-out
    - 50+: 80% / 10% / 10%
    """
    shuffled = list(rows)
    random.Random(SPLIT_SEED).shuffle(shuffled)
    n = len(shuffled)
    if n < 10:
        return {"train": shuffled, "validation": [], "held_out": []}, (
            "All examples are used for training (too few to split safely)."
        )
    if n < SMALL_DATA_THRESHOLD:
        band = max(1, round(n * 0.15))
        rule = "Small set: 70% training, 15% checking, 15% held back for a final test."
    else:
        band = max(1, round(n * 0.1))
        rule = "80% training, 10% checking, 10% held back for a final test."
    held_out = shuffled[:band]
    validation = shuffled[band : 2 * band]
    train = shuffled[2 * band :]
    return {"train": train, "validation": validation, "held_out": held_out}, rule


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
    size = path.stat().st_size
    if size == 0:
        raise DatasetImportError(
            "empty_file", "This file is empty. Add at least one question and answer, then try again."
        )
    if size > MAX_FILE_BYTES:
        raise DatasetImportError(
            "file_too_large",
            f"This file is {size / 1024**2:.0f} MB, over the {MAX_FILE_BYTES // 1024**2} MB limit. "
            "Split it into smaller files and try again.",
        )

    (q_key, a_key), encoding, pairs = iter_pairs(path)
    cleaned, report = clean_pairs(pairs)
    if not cleaned:
        raise DatasetImportError(
            "no_usable_examples",
            f"We found {report['total']} examples but none were usable. "
            "Each example needs a question and an answer - check the file and try again.",
        )

    settings = get_settings()
    out_dir = Path(settings["data_directory"]) / "datasets"
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = path.stem or "dataset"
    if validate_dataset_stem(stem) is None:
        raise DatasetImportError(
            "invalid_file_name", "That file name can't be used safely. Rename the file, then try again."
        )

    _write_jsonl(out_dir / f"{stem}.jsonl", cleaned)
    splits, split_rule = split_rows(cleaned)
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
    # Training registers the TRAIN split only; validation is registered
    # separately for later evaluation. Held-out rows never train.
    info[stem] = {
        "file_name": f"{stem}-train.jsonl",
        "formatting": "alpaca",
        "columns": {"prompt": "instruction", "response": "output"},
    }
    info[f"{stem}_validation"] = {
        "file_name": f"{stem}-validation.jsonl",
        "formatting": "alpaca",
        "columns": {"prompt": "instruction", "response": "output"},
    }
    info_path.write_text(json.dumps(info, indent=2, ensure_ascii=False), encoding="utf-8")

    return {
        "file_name": path.name,
        "total_examples": report["total"],
        "usable": len(cleaned),
        "problems": report["problems"],
        "fixed": report["fixed"],
        "empty_skipped": report["empty_skipped"],
        "duplicates_removed": report["duplicates_removed"],
        "conflicting": report["conflicting"],
        "conflict_example": report["conflict_example"],
        "small_data": len(cleaned) < SMALL_DATA_THRESHOLD,
        "encoding": encoding,
        "columns": {"question": q_key, "answer": a_key},
        "splits": {name: len(part) for name, part in splits.items()},
        "split_rule": split_rule,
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
