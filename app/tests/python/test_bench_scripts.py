"""Slice 8 measurement scripts: helpers are pure and number-free (DESIGN §10).

The benchmark/measure scripts must not hard-code the DESIGN targets; these
tests pin the validation/selection logic offline (no backend, no training,
no downloads) and grep the scripts for the forbidden hard-coded counts.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP / "scripts"))

import bench_mistral_qlora as bench  # noqa: E402
import measure_install_to_train as measure  # noqa: E402


def test_split_counts_and_validation(tmp_path: Path) -> None:
    datasets = tmp_path / "datasets"
    datasets.mkdir()
    (datasets / "tiny-train.jsonl").write_text('{"a":1}\n\n{"a":2}\n', encoding="utf-8")
    (datasets / "tiny-validation.jsonl").write_text('{"a":1}\n', encoding="utf-8")
    counts = bench.split_counts(tmp_path, "tiny")
    assert counts == {"train": 2, "validation": 1, "held_out": None}
    bench.validate_split_counts(
        {"train": 2, "validation": 1, "held_out": 0}, {"train": 2, "validation": 1, "held_out": 0}
    )
    with pytest.raises(ValueError, match="train"):
        bench.validate_split_counts(counts, {"train": 5, "validation": 1, "held_out": 0})
    with pytest.raises(ValueError, match="held_out"):
        bench.validate_split_counts(counts, {"train": 2, "validation": 1, "held_out": 3})


def test_choose_best_uses_validation_only_and_latest_tiebreak() -> None:
    runs = [
        {"id": 1, "status": "completed", "started_at": "2026-01-01T00:00:00+00:00", "validation_pass_rate": 0.5},
        {"id": 2, "status": "completed", "started_at": "2026-01-02T00:00:00+00:00", "validation_pass_rate": 0.9},
        {"id": 3, "status": "completed", "started_at": "2026-01-03T00:00:00+00:00", "validation_pass_rate": 0.9},
        {"id": 4, "status": "failed", "started_at": "2026-01-04T00:00:00+00:00", "validation_pass_rate": 1.0},
        {"id": 5, "status": "completed", "started_at": "2026-01-05T00:00:00+00:00", "validation_pass_rate": None},
    ]
    best = bench.choose_best(runs)
    assert best is not None and best["id"] == 3
    assert bench.choose_best([]) is None
    assert bench.choose_best([runs[3], runs[4]]) is None


def test_heldout_action_never_rescores() -> None:
    assert bench.heldout_action({"held_out": {"pass_rate": 0.5}}) == "already_scored"
    assert bench.heldout_action({"validation": {"pass_rate": 0.5}}) == "score_once"
    assert bench.heldout_action(None) == "score_once"
    assert bench.heldout_action({}) == "score_once"


def test_parse_ready_port() -> None:
    assert measure.parse_ready_port("TS_READY 12345\n") == 12345
    assert measure.parse_ready_port('{"msg":"backend ready"}') is None
    assert measure.parse_ready_port("TS_READY nope") is None


def test_scripts_contain_no_hardcoded_benchmark_counts() -> None:
    for script in ("bench_mistral_qlora.py", "measure_install_to_train.py"):
        text = (APP / "scripts" / script).read_text(encoding="utf-8")
        for forbidden in ("2000", "2_000"):
            assert forbidden not in text, f"{script} must not hard-code {forbidden}"
        # The held-out example count from DESIGN must be supplied by the CLI:
        assert '"250"' not in text and "=250" not in text and "= 250" not in text, script


@pytest.mark.parametrize("script", ["bench_mistral_qlora.py", "measure_install_to_train.py"])
def test_script_help_runs(script: str) -> None:
    completed = subprocess.run(
        [sys.executable, str(APP / "scripts" / script), "--help"],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert completed.returncode == 0
    assert "usage:" in completed.stdout
