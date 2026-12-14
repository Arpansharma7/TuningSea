#!/usr/bin/env python3
"""Fail a PR that changes ``app/`` without a roadmap touch or declaration.

A pull request must either update ``docs/ROADMAP.md`` (the single task list)
or say ``no roadmap change`` in its body. Docs-only PRs always pass. The
GitHub workflow ``roadmap-guard`` feeds this script the changed files (from
``git diff`` against the base branch) and the PR body (``PR_BODY`` env var).

Usage (from ``app/``)::

    python scripts/check_pr_roadmap.py --base origin/main
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from collections.abc import Sequence

ROADMAP = "docs/ROADMAP.md"
DECLARATION = "no roadmap change"


def needs_roadmap_change(changed_files: Sequence[str], body: str) -> bool:
    app_changed = any(p == "app" or p.startswith("app/") for p in changed_files)
    if not app_changed:
        return False
    if ROADMAP in changed_files:
        return False
    return DECLARATION not in body.lower()


def changed_files(base_ref: str, head_ref: str = "HEAD") -> list[str]:
    for refspec in (f"{base_ref}...{head_ref}", f"{base_ref}..{head_ref}"):
        out = subprocess.run(
            ["git", "diff", "--name-only", refspec],
            capture_output=True,
            text=True,
            check=False,
        )
        if out.returncode == 0:
            return [line.strip() for line in out.stdout.splitlines() if line.strip()]
    return []


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="origin/main", help="base ref to diff against")
    parser.add_argument("--body", default=None, help="PR body (default: $PR_BODY)")
    parser.add_argument(
        "--files-from",
        default=None,
        help="read changed files from this text file instead of git diff (testing)",
    )
    args = parser.parse_args(argv)

    if args.files_from:
        with open(args.files_from, encoding="utf-8") as fh:
            files = [line.strip() for line in fh if line.strip()]
    else:
        files = changed_files(args.base)
    body = args.body if args.body is not None else os.environ.get("PR_BODY", "")

    if needs_roadmap_change(files, body):
        print(
            "FAIL: this PR changes app/ but does not touch docs/ROADMAP.md "
            "and does not declare 'no roadmap change' in the PR body.",
            file=sys.stderr,
        )
        return 1
    print("OK: roadmap guard passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
