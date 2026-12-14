"""Guardrail: every command and path referenced by AGENTS.md must exist.

AGENTS.md is the cold-start entry point, so a stale reference there is worse
than no reference. This test fails when AGENTS.md names an npm script that is
not in ``app/package.json`` or a repo path (``app/...``, ``docs/...``,
``.github/...``, or a root ``*.md`` file) that is neither tracked nor on disk.
Generated directories (``app/out``, ``app/runtime``, ``app/.venv``,
``app/node_modules``) are exempt — they are git-ignored build products — but
their parent (``app/``) must exist, which the tracked-path check covers.
"""

from __future__ import annotations

import glob
import json
import re
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
AGENTS = REPO / "AGENTS.md"
PACKAGE_JSON = REPO / "app" / "package.json"

GENERATED_PREFIXES = ("app/out", "app/runtime", "app/.venv", "app/node_modules")

PATH_TOKEN = re.compile(
    r"[A-Za-z0-9_.\-/\\*{}]+\.(?:md|cjs|json|js|py|ps1|yml|yaml|toml|css|txt)(?![A-Za-z])"
)


def _agents_text() -> str:
    assert AGENTS.is_file(), "AGENTS.md is missing at the repo root"
    return AGENTS.read_text(encoding="utf-8")


def _tracked() -> set[str]:
    out = subprocess.run(
        ["git", "ls-files"], cwd=REPO, capture_output=True, text=True, check=False
    )
    if out.returncode != 0:
        return set()
    return set(out.stdout.splitlines())


def _is_generated(token: str) -> bool:
    return any(token == p or token.startswith(p + "/") for p in GENERATED_PREFIXES)


def _path_ok(token: str, tracked: set[str]) -> bool:
    token = token.replace("\\", "/")
    if "*" in token:
        return bool(glob.glob(str(REPO / token), recursive=True))
    if _is_generated(token):
        return True
    if "/" not in token:
        return (REPO / token).exists() or token in tracked
    if token in tracked or (REPO / token).exists():
        return True
    # Command blocks run from app/, so `scripts/...` resolves under app/.
    app_relative = "app/" + token
    return app_relative in tracked or (REPO / app_relative).exists()


def test_agents_md_exists() -> None:
    assert AGENTS.is_file()


def test_agents_npm_scripts_exist() -> None:
    text = _agents_text()
    scripts = json.loads(PACKAGE_JSON.read_text(encoding="utf-8"))["scripts"]
    named = set(re.findall(r"npm run ([\w:.-]+)", text))
    named |= set(re.findall(r"\bnpm (start|test)\b", text))
    missing = sorted(name for name in named if name not in scripts)
    assert not missing, f"AGENTS.md references npm scripts not in app/package.json: {missing}"


def test_agents_paths_exist() -> None:
    text = _agents_text()
    tracked = _tracked()
    offenders: list[str] = []
    for raw in PATH_TOKEN.findall(text):
        token = raw.removeprefix("./")
        if not token or "://" in token or token.startswith(("http", "127.")):
            continue
        if "{" in token or "}" in token:  # placeholder pattern, not a literal path
            continue
        if "/" not in token and not token.endswith(".md"):
            continue  # bare filenames other than root docs are too ambiguous to police
        if not _path_ok(token, tracked):
            offenders.append(token)
    # Folder references such as `app/ui/` carry no file extension.
    for raw in re.findall(r"`((?:app|docs|\.github)/)`", text):
        if raw.rstrip("/") not in tracked and not (REPO / raw).is_dir():
            offenders.append(raw)
    assert not offenders, f"AGENTS.md references paths that do not exist: {sorted(set(offenders))}"
