"""Tests for the PR roadmap guard (``app/scripts/check_pr_roadmap.py``).

The guard fails a PR that changes ``app/`` without touching
``docs/ROADMAP.md`` and without declaring ``no roadmap change`` in the PR
body. These tests pin the pure decision logic; the workflow itself only
supplies the changed-file list and the body text.
"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "check_pr_roadmap.py"


def _load():
    spec = importlib.util.spec_from_file_location("check_pr_roadmap", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


cc = _load()


def test_app_change_without_roadmap_or_declaration_fails() -> None:
    assert cc.needs_roadmap_change(["app/ui/app.js"], body="some PR") is True


def test_app_change_with_roadmap_passes() -> None:
    changed = ["app/ui/app.js", "docs/ROADMAP.md"]
    assert cc.needs_roadmap_change(changed, body="some PR") is False


def test_app_change_with_declaration_passes() -> None:
    body = "docs only fix.\n\nno roadmap change"
    assert cc.needs_roadmap_change(["app/ui/app.js"], body=body) is False


def test_docs_only_change_passes() -> None:
    assert cc.needs_roadmap_change(["docs/DESIGN.md", "README.md"], body="") is False


def test_declaration_is_case_insensitive() -> None:
    assert cc.needs_roadmap_change(["app/main.cjs"], body="No Roadmap Change") is False
