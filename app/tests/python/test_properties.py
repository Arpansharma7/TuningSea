"""Property tests (approved testing plan): dataset import + auth checks.

Invariants are stated from the contracts in docs/DESIGN.md (CTL-DATA-*,
CTL-AUTH-*), not from the implementation. Pure-function level for
clean/split; one end-to-end import_file property with generated CSVs.
"""

from __future__ import annotations

import csv
from pathlib import Path

from hypothesis import given, settings
from hypothesis import strategies as st

from ts_backend.datasets import import_data as imp
from ts_backend.security.auth import host_ok, origin_ok, token_ok


@settings(max_examples=60, deadline=None)
@given(pairs=st.lists(st.tuples(st.text(max_size=20), st.text(max_size=20)), max_size=30))
def test_CTL_DATA_01_clean_pairs_invariants(pairs: list[tuple[str, str]]) -> None:
    cleaned, report = imp.clean_pairs(pairs)
    # Accounting: every input row is kept, empty, duplicate, or conflicting.
    assert report["total"] == len(pairs)
    assert report["total"] == (
        len(cleaned) + report["empty_skipped"] + report["duplicates_removed"] + report["conflicting"]
    )
    assert report["problems"] == report["empty_skipped"] + report["duplicates_removed"] + report["conflicting"]
    # Kept rows are trimmed, non-empty, and questions are unique.
    questions = [r["instruction"] for r in cleaned]
    assert len(questions) == len(set(questions))
    for row in cleaned:
        assert row["instruction"] == row["instruction"].strip() and row["instruction"]
        assert row["output"] == row["output"].strip() and row["output"]
    # First non-empty answer per question wins (the documented rule).
    first_answer: dict[str, str] = {}
    for raw_q, raw_a in pairs:
        q, a = raw_q.strip(), raw_a.strip()
        if q and a and q not in first_answer:
            first_answer[q] = a
    for row in cleaned:
        assert first_answer[row["instruction"]] == row["output"]


@settings(max_examples=60, deadline=None)
@given(n=st.integers(min_value=0, max_value=80))
def test_CTL_DATA_02_split_rows_partition_and_determinism(n: int) -> None:
    rows = [{"instruction": f"Q{i}", "output": f"A{i}"} for i in range(n)]
    splits, _rule = imp.split_rows(rows)
    merged = splits["train"] + splits["validation"] + splits["held_out"]
    assert sorted(r["instruction"] for r in merged) == sorted(r["instruction"] for r in rows)
    assert len(merged) == n
    if n < 10:
        assert splits["validation"] == [] and splits["held_out"] == []
        assert len(splits["train"]) == n
    # Same input -> identical split (fixed seed), and input list untouched.
    assert imp.split_rows(rows)[0] == splits
    assert rows == [{"instruction": f"Q{i}", "output": f"A{i}"} for i in range(n)]


@settings(max_examples=25, deadline=None)
@given(
    rows=st.lists(
        st.tuples(
            st.text(alphabet="abcXYZ012 ?", min_size=1, max_size=12).filter(lambda s: bool(s.strip())),
            st.text(alphabet="abcXYZ012 ?", min_size=1, max_size=12).filter(lambda s: bool(s.strip())),
        ),
        min_size=1,
        max_size=12,
    )
)
def test_CTL_DATA_01_import_file_never_touches_original(rows) -> None:
    # Fresh temp app-data per generated example (no shared fixture state).
    # Cleanup retries briefly: on Windows a just-closed SQLite file can be
    # transiently locked by antivirus at deletion time (WinError 32 in CI).
    # Assertions above the cleanup stay strict; only teardown tolerates it.
    import gc
    import os
    import shutil
    import tempfile
    import time

    from ts_backend.storage import db

    previous = os.environ.get("TS_DATA_DIR")
    td = tempfile.mkdtemp()
    os.environ["TS_DATA_DIR"] = td
    try:
        db.initialize(app_version="0.1.0")
        source = Path(td) / "generated.csv"
        with source.open("w", newline="", encoding="utf-8") as handle:
            writer = csv.writer(handle)
            writer.writerow(["question", "answer"])
            writer.writerows(rows)
        before = source.read_bytes()
        summary = imp.import_file(str(source))
        assert source.read_bytes() == before
        assert summary["total_examples"] == len(rows)
        splits = summary["splits"]
        assert splits["train"] + splits["validation"] + splits["held_out"] == summary["usable"]
    finally:
        if previous is None:
            os.environ.pop("TS_DATA_DIR", None)
        else:
            os.environ["TS_DATA_DIR"] = previous
        for _attempt in range(10):
            gc.collect()
            try:
                shutil.rmtree(td)
                break
            except OSError:
                time.sleep(0.2)
        else:
            shutil.rmtree(td, ignore_errors=True)


TOKEN_ALPHABET = "abcXYZ012-_"


@settings(max_examples=60, deadline=None)
@given(token=st.text(alphabet=TOKEN_ALPHABET, min_size=1, max_size=24))
def test_CTL_AUTH_01_token_ok(token: str) -> None:
    assert token_ok(f"Bearer {token}", token) is True
    assert token_ok(f"bearer {token}", token) is True
    assert token_ok(f"BEARER {token}", token) is True
    assert token_ok(f"Bearer {token}x", token) is False
    assert token_ok(token, token) is False  # missing scheme
    assert token_ok(f"Bearer {token}", "") is False  # empty expected never matches
    assert token_ok(None, token) is False
    assert token_ok("", token) is False


@settings(max_examples=60, deadline=None)
@given(port=st.integers(min_value=1, max_value=65534), label=st.text(alphabet="abcxyz", min_size=1, max_size=8))
def test_CTL_AUTH_02_host_ok(port: int, label: str) -> None:
    assert host_ok("127.0.0.1", port) is True
    assert host_ok("localhost", port) is True
    assert host_ok("LOCALHOST", port) is True
    assert host_ok(f"127.0.0.1:{port}", port) is True
    assert host_ok(f"localhost:{port}", port) is True
    assert host_ok(f"127.0.0.1:{port + 1}", port) is False
    assert host_ok(f"127.0.0.1:{label}", port) is False  # non-numeric port suffix
    assert host_ok(f"127.0.0.1.{label}", port) is False  # look-alike suffix
    assert host_ok(f"{label}.localhost", port) is False  # look-alike prefix
    assert host_ok(f"{label}.evil.example:{port}", port) is False
    assert host_ok(None, port) is False
    assert host_ok("", port) is False


@settings(max_examples=60, deadline=None)
@given(label=st.text(alphabet="abcxyz", min_size=1, max_size=8), port=st.integers(min_value=1, max_value=65535))
def test_CTL_AUTH_03_origin_ok(label: str, port: int) -> None:
    assert origin_ok(None) is True
    assert origin_ok("") is True
    assert origin_ok("http://localhost") is True
    assert origin_ok(f"https://127.0.0.1:{port}/ui/index.html") is True
    assert origin_ok(f"http://{label}.evil.example") is False
    assert origin_ok(f"http://localhost.{label}") is False
    assert origin_ok(f"http://127.0.0.1.{label}") is False
    assert origin_ok("file:///C:/ui/index.html") is False
    assert origin_ok("null") is False
    # A bad Referer rejects even when Origin is absent/good.
    assert origin_ok(None, f"http://{label}.evil.example/page") is False
    assert origin_ok("http://localhost", "http://localhost/page") is True
