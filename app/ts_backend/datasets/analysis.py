"""Saved-dataset registry and per-dataset insight statistics.

The import path (``import_data.py``) writes cleaned Alpaca JSONL split files
under ``<data_directory>/datasets`` and never stores dataset text in the
database or logs. This module reads those files back on demand and returns
aggregate numbers plus a few clipped example rows for the Data screen's
insight panels. It never writes files, never logs dataset text, and never
touches the original user file.

Two entry points:

- ``list_datasets``: every dataset saved on this computer, with per-split
  example counts (the "Saved-datasets list" the Data screen renders).
- ``analyze_dataset``: one dataset measured in a single pass per split:
  length histograms, percentile summaries, vocabulary, character
  composition, quality checks with a 0-100 health score, split balance,
  a question/answer length scatter sample, outliers, and preview rows.

Everything is bounded: at most ``MAX_ANALYZE_ROWS`` rows are measured per
dataset (``sampled`` is then true), hash sets stop growing at
``MAX_TRACKED_KEYS`` (the duplicate scan then reports it is limited), and all
example text in the payload is clipped. The health score formula is
documented at ``_health_score``.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections import Counter
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from .import_data import (
    SPLIT_FILE_PATTERNS,
    DatasetImportError,
    validate_dataset_stem,
)

MAX_ANALYZE_ROWS = 200_000
MAX_TRACKED_KEYS = 300_000
MAX_WORD_KEYS = 50_000
MAX_SCATTER_POINTS = 300
MAX_OUTLIERS = 3
MAX_PREVIEW_PER_SPLIT = 5
PREVIEW_CHARS = 400
OUTLIER_CHARS = 160

# Character-length bucket edges. The final bucket is open-ended ("2048+").
LENGTH_EDGES = (0, 8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024, 2048)

# Small English filler list so the "most common words" panel shows content
# words instead of "the". Vocabulary totals are counted before filtering.
STOPWORDS = frozenset(
    """
    a about above after again all also am an and any are as at be because been
    before being below between both but by can could did do does doing down
    during each few for from further had has have having he her here hers him
    his how i if in into is it its itself just me more most my no nor not now
    of off on once only or other our out over own same she should so some such
    than that the their them then there these they this those through to too
    under until up very was we were what when where which while who whom why
    will with you your
    """.split()
)

WORD_RE = re.compile(r"\w+", re.UNICODE)

SPLIT_ORDER = ("train", "validation", "held_out", "all")


def datasets_dir(data_directory: str | Path | None = None) -> Path:
    from ..system.settings import get_settings

    base = Path(data_directory) if data_directory is not None else Path(get_settings()["data_directory"])
    return base / "datasets"


def _count_rows(path: Path) -> int:
    """Non-empty lines, bounded by the import row cap (never unbounded work)."""
    count = 0
    try:
        with path.open("rb") as handle:
            for line in handle:
                if line.strip():
                    count += 1
                    if count >= MAX_ANALYZE_ROWS:
                        break
    except OSError:
        return 0
    return count


def _split_files(stem: str, data_directory: str | Path | None = None) -> dict[str, Path]:
    base = datasets_dir(data_directory)
    files: dict[str, Path] = {}
    for split, pattern in SPLIT_FILE_PATTERNS.items():
        path = base / pattern.format(stem=stem)
        if path.is_file():
            files[split] = path
    if not files:
        combined = base / f"{stem}.jsonl"
        if combined.is_file():
            files["all"] = combined
    return files


def list_datasets(data_directory: str | Path | None = None) -> list[dict[str, Any]]:
    """Every saved dataset with per-split example counts and byte sizes.

    Stems come from the split files the importer always writes; a legacy
    combined-only ``{stem}.jsonl`` is still listed. The combined file of a
    real stem is never mistaken for a separate dataset because split-derived
    stems win.
    """
    base = datasets_dir(data_directory)
    if not base.is_dir():
        return []
    stems: set[str] = set()
    for split_suffix in ("-train.jsonl", "-validation.jsonl", "-held-out.jsonl"):
        for path in base.glob(f"*{split_suffix}"):
            stems.add(path.name[: -len(split_suffix)])
    for path in base.glob("*.jsonl"):
        if not path.stem.endswith(("-train", "-validation", "-held-out")):
            stems.add(path.stem)
    datasets: list[dict[str, Any]] = []
    for stem in sorted(stems, key=str.casefold):
        if validate_dataset_stem(stem) is None:
            continue
        files = _split_files(stem, data_directory)
        if not files:
            continue
        splits = {name: _count_rows(path) for name, path in files.items()}
        datasets.append(
            {
                "stem": stem,
                "splits": {name: splits.get(name, 0) for name in SPLIT_ORDER if name in splits},
                "examples": sum(splits.values()),
                "bytes": sum(path.stat().st_size for path in files.values() if path.is_file()),
                "splits_present": [name for name in SPLIT_ORDER if name in files],
            }
        )
    return datasets


def _bucket_index(value: int) -> int:
    for index in range(len(LENGTH_EDGES) - 1, -1, -1):
        if value >= LENGTH_EDGES[index]:
            return index
    return 0


def _bucket_label(index: int) -> str:
    if index >= len(LENGTH_EDGES) - 1:
        return f"{LENGTH_EDGES[-1]}+"
    return f"{LENGTH_EDGES[index]}-{LENGTH_EDGES[index + 1] - 1}"


def _empty_histogram() -> list[int]:
    return [0] * len(LENGTH_EDGES)


def _histogram_payload(counts: list[int]) -> list[dict[str, Any]]:
    return [{"label": _bucket_label(i), "count": counts[i]} for i in range(len(counts))]


def _percentile(ordered: list[int], pct: float) -> int:
    if not ordered:
        return 0
    index = min(len(ordered) - 1, max(0, round((pct / 100) * (len(ordered) - 1))))
    return ordered[index]


def _summary(lengths: list[int], histogram: list[int]) -> dict[str, Any]:
    if not lengths:
        return {
            "min": 0, "max": 0, "mean": 0.0, "median": 0, "p90": 0, "p99": 0,
            "histogram": _histogram_payload(histogram),
        }
    ordered = sorted(lengths)
    return {
        "min": ordered[0],
        "max": ordered[-1],
        "mean": round(sum(ordered) / len(ordered), 1),
        "median": _percentile(ordered, 50),
        "p90": _percentile(ordered, 90),
        "p99": _percentile(ordered, 99),
        "histogram": _histogram_payload(histogram),
    }


def _clip(text: str, limit: int) -> str:
    text = text or ""
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _digest(value: str) -> bytes:
    return hashlib.blake2b(value.encode("utf-8", "replace"), digest_size=8).digest()


def _normalize(text: str) -> str:
    lowered = text.casefold()
    stripped = "".join(ch for ch in lowered if ch.isalnum() or ch.isspace())
    return " ".join(stripped.split())


def _token_estimate(text: str) -> int:
    """Rough token count: characters / 4, at least one per non-empty text."""
    return max(1, (len(text) + 3) // 4)


class _SplitStats:
    __slots__ = ("examples", "question_chars", "answer_chars")

    def __init__(self) -> None:
        self.examples = 0
        self.question_chars = 0
        self.answer_chars = 0


class _Accumulator:
    """One bounded pass over every row of a dataset."""

    def __init__(self) -> None:
        self.examples = 0
        self.invalid_lines = 0
        self.sampled = False
        self.question_lengths: list[int] = []
        self.answer_lengths: list[int] = []
        self.token_lengths: list[int] = []
        self.question_hist = _empty_histogram()
        self.answer_hist = _empty_histogram()
        self.token_hist = _empty_histogram()
        self.char_counts: Counter[str] = Counter()
        self.words: Counter[str] = Counter()
        self.total_words = 0
        self.question_words = 0
        self.answer_words = 0
        self.word_keys_pruned = False
        self.pair_hashes: set[bytes] = set()
        self.question_answer: dict[str, bytes] = {}
        self.normalized_questions: set[bytes] = set()
        self.keys_limited = False
        self.empty_fields = 0
        self.duplicate_pairs = 0
        self.conflicting_answers = 0
        self.near_duplicate_questions = 0
        self.short_answers = 0
        self.long_examples = 0
        self.whitespace_issues = 0
        self.non_ascii = 0
        self.scatter: list[dict[str, int]] = []
        self.shortest: list[tuple[int, dict[str, Any]]] = []
        self.longest: list[tuple[int, dict[str, Any]]] = []
        self.longest_answer: list[tuple[int, dict[str, Any]]] = []
        self.preview: dict[str, list[dict[str, str]]] = {}
        self.splits: dict[str, _SplitStats] = {}

    # -- helpers -----------------------------------------------------
    def _split(self, split: str) -> _SplitStats:
        stats = self.splits.get(split)
        if stats is None:
            stats = self.splits[split] = _SplitStats()
        return stats

    def _track(self, row: dict[str, Any]) -> None:
        """Keep the 3 smallest/largest rows per measured dimension."""
        for bucket, value in (
            (self.shortest, row["question_chars"]),
            (self.longest, row["question_chars"]),
            (self.longest_answer, row["answer_chars"]),
        ):
            bucket.append((value, row))
            bucket.sort(key=lambda item: item[0])
            # shortest keeps the head, longest keeps the tail
            if bucket is self.shortest:
                del bucket[MAX_OUTLIERS:]
            else:
                del bucket[: -MAX_OUTLIERS]

    def _reservoir(self, point: dict[str, int]) -> None:
        """Deterministic reservoir sample (same rows -> same points, no RNG)."""
        seen = self.examples
        if len(self.scatter) < MAX_SCATTER_POINTS:
            self.scatter.append(point)
            return
        slot = int.from_bytes(_digest(str(seen)), "big") % seen
        if slot < MAX_SCATTER_POINTS:
            self.scatter[slot] = point

    # -- the pass ----------------------------------------------------
    def add(self, split: str, question: str, answer: str) -> None:
        self.examples += 1
        split_stats = self._split(split)
        split_stats.examples += 1
        split_stats.question_chars += len(question)
        split_stats.answer_chars += len(answer)

        q_len, a_len = len(question), len(answer)
        self.question_lengths.append(q_len)
        self.answer_lengths.append(a_len)
        token_len = _token_estimate(question) + _token_estimate(answer)
        self.token_lengths.append(token_len)
        self.question_hist[_bucket_index(q_len)] += 1
        self.answer_hist[_bucket_index(a_len)] += 1
        self.token_hist[_bucket_index(token_len)] += 1

        if not question or not answer:
            self.empty_fields += 1
        if len(answer) < 3:
            self.short_answers += 1
        if q_len + a_len > 2000:
            self.long_examples += 1
        if question != " ".join(question.split()) or answer != " ".join(answer.split()):
            self.whitespace_issues += 1
        if not question.isascii() or not answer.isascii():
            self.non_ascii += 1

        pair_hash = _digest(f"{question}\x00{answer}")
        exact_duplicate = pair_hash in self.pair_hashes
        if exact_duplicate:
            self.duplicate_pairs += 1
        elif len(self.pair_hashes) < MAX_TRACKED_KEYS:
            self.pair_hashes.add(pair_hash)
        else:
            self.keys_limited = True
        answer_hash = _digest(answer)
        seen_answer = self.question_answer.get(question)
        if seen_answer is not None and seen_answer != answer_hash:
            self.conflicting_answers += 1
        elif seen_answer is None and len(self.question_answer) < MAX_TRACKED_KEYS:
            self.question_answer[question] = answer_hash
        normalized = _digest(_normalize(question))
        if normalized in self.normalized_questions and not exact_duplicate:
            self.near_duplicate_questions += 1
        elif len(self.normalized_questions) < MAX_TRACKED_KEYS:
            self.normalized_questions.add(normalized)

        for char in question + answer:
            if char.isalpha():
                self.char_counts["letters"] += 1
            elif char.isdigit():
                self.char_counts["digits"] += 1
            elif char.isspace():
                self.char_counts["spaces"] += 1
            elif unicodedata.category(char)[0] in ("P", "S"):
                self.char_counts["punctuation"] += 1
            else:
                self.char_counts["other"] += 1

        for word in WORD_RE.findall((question + " " + answer).lower()):
            self.words[word] += 1
            self.total_words += 1
        self.question_words += len(question.split())
        self.answer_words += len(answer.split())
        if len(self.words) > MAX_WORD_KEYS:
            self.words = Counter(dict(self.words.most_common(MAX_WORD_KEYS // 2)))
            self.word_keys_pruned = True

        self._reservoir({"question": q_len, "answer": a_len})
        self._track(
            {
                "split": split,
                "question": _clip(question, OUTLIER_CHARS),
                "answer": _clip(answer, OUTLIER_CHARS),
                "question_chars": q_len,
                "answer_chars": a_len,
            }
        )
        bucket = self.preview.setdefault(split, [])
        if len(bucket) < MAX_PREVIEW_PER_SPLIT:
            bucket.append(
                {"question": _clip(question, PREVIEW_CHARS), "answer": _clip(answer, PREVIEW_CHARS)}
            )

    # -- output ------------------------------------------------------
    def split_payload(self) -> list[dict[str, Any]]:
        total = sum(stats.examples for stats in self.splits.values()) or 1
        payload = []
        for name in SPLIT_ORDER:
            stats = self.splits.get(name)
            if stats is None:
                continue
            payload.append(
                {
                    "name": name,
                    "examples": stats.examples,
                    "pct": round(100 * stats.examples / total, 1),
                    "avg_question_chars": round(stats.question_chars / stats.examples, 1) if stats.examples else 0,
                    "avg_answer_chars": round(stats.answer_chars / stats.examples, 1) if stats.examples else 0,
                }
            )
        return payload

    def character_payload(self) -> list[dict[str, Any]]:
        total = sum(self.char_counts.values()) or 1
        return [
            {
                "id": name,
                "count": self.char_counts.get(name, 0),
                "pct": round(100 * self.char_counts.get(name, 0) / total, 1),
            }
            for name in ("letters", "digits", "punctuation", "spaces", "other")
        ]

    def top_words(self, limit: int = 20) -> list[dict[str, Any]]:
        content = Counter({word: count for word, count in self.words.items() if word not in STOPWORDS})
        return [{"word": word, "count": count} for word, count in content.most_common(limit)]


def _health_score(checks: list[dict[str, Any]], examples: int) -> int:
    """0-100, higher is better. Penalties are capped rates, never raw counts.

    - exact duplicate pairs:      up to 30 points (rate x 3)
    - conflicting answers:        up to 30 points (rate x 5)
    - near-duplicate questions:   up to 15 points (rate x 3)
    - very short answers:         up to 10 points (rate x 2)
    - messy whitespace:           up to  5 points (rate x 1)
    - fewer than 50 examples:     10 points
    - unreadable lines:          20 points
    """
    counts = {check["id"]: check["count"] for check in checks}
    denominator = max(1, examples)

    def rate(key: str) -> float:
        return counts.get(key, 0) / denominator

    penalty = 0.0
    penalty += min(30.0, 100 * rate("duplicate_pairs") * 3)
    penalty += min(30.0, 100 * rate("conflicting_answers") * 5)
    penalty += min(15.0, 100 * rate("near_duplicate_questions") * 3)
    penalty += min(10.0, 100 * rate("short_answers") * 2)
    penalty += min(5.0, 100 * rate("whitespace") * 1)
    if examples < 50:
        penalty += 10
    if counts.get("invalid_lines", 0):
        penalty += 20
    return max(0, min(100, round(100 - penalty)))


def _quality(accumulator: _Accumulator) -> dict[str, Any]:
    examples = accumulator.examples
    checks: list[dict[str, Any]] = []

    def add(check_id: str, count: int, problem: bool = True) -> None:
        if not problem:
            status = "info"
        elif count == 0:
            status = "pass"
        elif check_id in ("empty_fields", "invalid_lines"):
            status = "fail"
        else:
            status = "warn"
        checks.append({"id": check_id, "status": status, "count": count})

    add("empty_fields", accumulator.empty_fields)
    add("duplicate_pairs", accumulator.duplicate_pairs)
    add("conflicting_answers", accumulator.conflicting_answers)
    add("near_duplicate_questions", accumulator.near_duplicate_questions)
    add("short_answers", accumulator.short_answers)
    add("long_examples", accumulator.long_examples)
    add("whitespace", accumulator.whitespace_issues)
    add("non_ascii", accumulator.non_ascii, problem=False)
    add("invalid_lines", accumulator.invalid_lines)
    add("tiny_dataset", examples if examples < 50 else 0)
    missing = 0
    if examples >= 10:
        missing = sum(
        1
        for name in ("validation", "held_out")
        if name not in accumulator.splits or accumulator.splits[name].examples == 0
    )
    checks.append(
        {
            "id": "splits_missing",
            "status": "warn" if missing else "pass",
            "count": missing,
        }
    )
    return {"score": _health_score(checks, examples), "checks": checks}


def _open_rows(path: Path) -> Iterable[tuple[int, dict[str, Any] | None]]:
    """Yield (line_number, row-or-None) for JSONL; None marks an unreadable line."""
    with path.open("r", encoding="utf-8", errors="replace", newline="") as handle:
        for number, line in enumerate(handle, start=1):
            if not line.strip():
                continue
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError:
                yield number, None
                continue
            yield number, parsed if isinstance(parsed, dict) else None


def _pair_of(row: dict[str, Any]) -> tuple[str, str]:
    question = row.get("instruction", row.get("question", ""))
    answer = row.get("output", row.get("answer", ""))
    return ("" if question is None else str(question), "" if answer is None else str(answer))


def analyze_dataset(stem: Any, data_directory: str | Path | None = None) -> dict[str, Any]:
    """Measure one saved dataset. Raises DatasetImportError for bad/missing stems."""
    if validate_dataset_stem(stem) is None:
        raise DatasetImportError("invalid_stem", "That dataset name can't be used.")
    files = _split_files(stem, data_directory)
    if not files:
        raise DatasetImportError(
            "dataset_not_found", "We couldn't find that dataset on this computer. Import a file first."
        )

    accumulator = _Accumulator()
    budget = MAX_ANALYZE_ROWS
    for split, path in files.items():
        if budget <= 0:
            accumulator.sampled = True
            break
        for _number, row in _open_rows(path):
            if budget <= 0:
                accumulator.sampled = True
                break
            budget -= 1
            if row is None:
                accumulator.invalid_lines += 1
                continue
            question, answer = _pair_of(row)
            accumulator.add(split, question, answer)

    quality = _quality(accumulator)
    splits = accumulator.split_payload()
    vocab_total = accumulator.total_words
    example_count = accumulator.examples
    return {
        "version": 1,
        "stem": stem,
        "examples": accumulator.examples,
        "sampled": accumulator.sampled,
        "invalid_lines": accumulator.invalid_lines,
        "duplicate_scan_limited": accumulator.keys_limited,
        "splits": splits,
        "files": [
            {"split": split, "bytes": path.stat().st_size}
            for split, path in files.items()
            if path.is_file()
        ],
        "lengths": {
            "question": _summary(accumulator.question_lengths, accumulator.question_hist),
            "answer": _summary(accumulator.answer_lengths, accumulator.answer_hist),
            "tokens": _summary(accumulator.token_lengths, accumulator.token_hist),
        },
        "vocabulary": {
            "total_words": vocab_total,
            "unique_words": len(accumulator.words),
            "type_token_ratio": round(len(accumulator.words) / vocab_total, 3) if vocab_total else 0,
            "top_words": accumulator.top_words(),
            "avg_question_words": round(accumulator.question_words / example_count, 1) if example_count else 0,
            "avg_answer_words": round(accumulator.answer_words / example_count, 1) if example_count else 0,
            "stopwords_filtered": True,
            "scan_limited": accumulator.word_keys_pruned,
        },
        "characters": {"classes": accumulator.character_payload()},
        "quality": quality,
        "scatter": {"points": accumulator.scatter, "sampled": accumulator.examples > MAX_SCATTER_POINTS},
        "outliers": {
            "shortest": [row for _value, row in accumulator.shortest],
            "longest": [row for _value, row in accumulator.longest],
            "longest_answer": [row for _value, row in accumulator.longest_answer],
        },
        "preview": accumulator.preview,
    }


def delete_dataset(stem: str, data_directory: str | Path | None = None) -> dict[str, Any]:
    """Delete a saved dataset's files (train/validation/held-out/combined) by stem.

    Only files inside the datasets directory that belong to the validated stem
    are removed. Missing files are ignored; deleting a non-existent dataset is
    reported as not found so the UI can stay honest.
    """
    safe = validate_dataset_stem(stem)
    if safe is None:
        raise DatasetImportError("invalid_stem", "Choose a dataset first, then try again.")
    base = datasets_dir(data_directory).resolve()
    candidates = [
        base / f"{safe}.jsonl",
        base / f"{safe}-train.jsonl",
        base / f"{safe}-validation.jsonl",
        base / f"{safe}-held-out.jsonl",
    ]
    removed: list[str] = []
    for path in candidates:
        try:
            resolved = path.resolve()
        except OSError:
            continue
        if resolved.parent != base or not resolved.is_file():
            continue
        try:
            resolved.unlink()
            removed.append(resolved.name)
        except OSError:
            # If a file vanished between checks or cannot be removed, keep going
            # so we remove what we safely can.
            continue
    if not removed:
        # Either never existed or already gone.
        raise DatasetImportError("not_found", "That dataset could not be found.")
    return {"stem": safe, "deleted": True, "files_removed": len(removed)}
