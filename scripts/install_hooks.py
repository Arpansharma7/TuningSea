#!/usr/bin/env python3
"""Point this clone's git hooks at the versioned hooks in scripts/githooks.

Run once per clone (part of repo setup):

    python scripts/install_hooks.py [--check | --doctor] [repo]

Sets ``core.hooksPath`` to ``<repo>/scripts/githooks`` (absolute path, so
it also works from subdirectories and across worktrees of this clone)
and marks the hooks executable on POSIX. The path is per-clone: re-run
this after moving/renaming the checkout. ``--doctor`` is a read-only
health report. Uses only the standard library.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import stat
import subprocess
import sys
from pathlib import Path


def git(args, cwd) -> str:
    result = subprocess.run(
        ["git", *args], cwd=str(cwd), capture_output=True, text=True,
        timeout=30,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise SystemExit(f"install_hooks: git {' '.join(args)} failed: {detail}")
    return result.stdout.strip()


def _report(label, ok, detail="") -> bool:
    ok = bool(ok)
    print(f"doctor: {'OK  ' if ok else 'FAIL'}: {label}"
          + (f" -- {detail}" if detail else ""))
    return ok


def doctor(top: Path, hooks_dir: Path, expected: str) -> int:
    """Read-only enforcement health check. Never writes tracked files."""
    results = []
    print(f"doctor: repo: {top}")

    probe = subprocess.run(
        ["git", "config", "--local", "--get", "core.hooksPath"],
        cwd=str(top), capture_output=True, text=True, timeout=30)
    local = probe.stdout.strip() if probe.returncode == 0 else ""
    results.append(_report("core.hooksPath (local) is the absolute clone path",
                           local == expected,
                           f"local={local or '(unset)'}, expected={expected}"))
    if local != expected:
        stale = bool(local) and not Path(local).exists()
        print(f"doctor:   hint: "
              f"{'stale absolute path from a moved/renamed clone' if stale else 'hooksPath points elsewhere'}; "
              "re-run: python scripts/install_hooks.py")

    for name in ("pre-commit", "pre-push"):
        hook = hooks_dir / name
        if not _report(f"hook {name} exists", hook.is_file(), str(hook)):
            results.append(False)
            continue
        data = hook.read_bytes()
        results.append(_report(f"hook {name} is LF-only", b"\r\n" not in data))
        text = data.decode("utf-8", "replace")
        results.append(_report(f"hook {name} has /bin/sh shebang",
                               text.startswith("#!/bin/sh")))
        for marker in ("agent_coord.py", "AGENT_COORD_BYPASS", "check"):
            results.append(_report(f"hook {name} references {marker}",
                                   marker in text))
        if os.name == "posix":
            results.append(_report(f"hook {name} is executable",
                                   os.access(hook, os.X_OK),
                                   "re-run install_hooks.py to chmod"))

    override = os.environ.get("AGENT_COORD_PYTHON", "").strip()
    candidates = shlex.split(override) if override else [
        ["python"], ["python3"], ["py", "-3"]]
    chosen = None
    for cand in candidates:
        try:
            run = subprocess.run([*cand, "--version"], cwd=str(top),
                                 capture_output=True, text=True, timeout=30)
        except OSError:
            continue
        if run.returncode != 0:
            continue
        version = (run.stdout or run.stderr).strip()
        match = re.search(r"(\d+)\.(\d+)", version)
        if match and (int(match.group(1)), int(match.group(2))) >= (3, 11):
            chosen = (cand, version)
            break
        print(f"doctor:   note: candidate {' '.join(cand)} is {version} "
              "(<3.11); skipped")
    results.append(_report("Python >=3.11 interpreter resolves",
                           chosen is not None,
                           f"{' '.join(chosen[0])} -> {chosen[1]}" if chosen
                           else "set AGENT_COORD_PYTHON or install 3.11+"))
    if chosen:
        run = subprocess.run(
            [*chosen[0], str(top / "scripts" / "agent_coord.py"), "doctor"],
            cwd=str(top), capture_output=True, text=True, timeout=30)
        results.append(_report("agent_coord.py doctor runs",
                               run.returncode == 0,
                               (run.stderr or "").strip()[:200]))

    plugin_dir = top / ".opencode" / "plugins" / "agent-coord"
    index, package = plugin_dir / "index.js", plugin_dir / "package.json"
    results.append(_report("V2 plugin index.js present", index.is_file(),
                           str(index)))
    results.append(_report("V2 plugin package.json present", package.is_file(),
                           str(package)))
    if index.is_file():
        text = index.read_text(encoding="utf-8", errors="replace")
        results.append(_report('plugin uses ctx.tool.hook("execute.before")',
                               'ctx.tool.hook("execute.before"' in text))
        for tool in ("claim_task", "release_task", "board_status", "set_next",
                     "coord_doctor"):
            results.append(_report(f"plugin registers {tool}",
                                   f'"{tool}"' in text))
    if (top / ".opencode" / "plugin").exists():
        print("doctor: note: legacy V1 plugin dir present; V1 is UNTESTED "
              "(see AGENTS.md). V2 is the supported path.")

    common = Path(git(["rev-parse", "--path-format=absolute",
                       "--git-common-dir"], top))
    state = Path(os.environ.get("AGENT_COORD_DIR", "").strip() or
                 str(common / "agent-coord")).expanduser().absolute()
    results.append(_report("state dir readable (missing = FREE, not created yet)",
                           (not state.exists()) or state.is_dir(), str(state)))
    board = state / "board.json"
    if board.exists():
        try:
            json.loads(board.read_text(encoding="utf-8"))
            results.append(_report("board.json parses", True))
        except (OSError, ValueError) as exc:
            results.append(_report("board.json parses", False, str(exc)))
    events = state / "events.jsonl"
    if events.exists():
        results.append(_report("events.jsonl readable",
                               os.access(events, os.R_OK)))

    bad = results.count(False)
    print(f"doctor: {len(results) - bad}/{len(results)} checks passed")
    return 1 if bad else 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="install_hooks.py",
        description="Install the agent-coordination git hooks for this "
                    "clone (sets core.hooksPath to scripts/githooks).",
    )
    parser.add_argument("repo", nargs="?", default=".",
                        help="repo checkout to configure (default: cwd)")
    parser.add_argument("--check", action="store_true",
                        help="only report whether hooks are installed")
    parser.add_argument("--doctor", action="store_true",
                        help="read-only health report: hooksPath, hook files, "
                             "interpreter, plugin, lock/state")
    args = parser.parse_args(argv)

    cwd = Path(args.repo).expanduser().resolve()
    top = Path(git(["rev-parse", "--show-toplevel"], cwd)).resolve()
    hooks_dir = top / "scripts" / "githooks"
    for name in ("pre-commit", "pre-push"):
        if not (hooks_dir / name).is_file():
            print(f"install_hooks: error: expected hook not found: "
                  f"{hooks_dir / name}", file=sys.stderr)
            return 1

    current = ""
    probe = subprocess.run(
        ["git", "config", "--local", "--get", "core.hooksPath"],
        cwd=str(top), capture_output=True, text=True, timeout=30,
    )
    if probe.returncode == 0:
        current = probe.stdout.strip()

    expected = str(hooks_dir)
    if args.doctor:
        return doctor(top, hooks_dir, expected)
    if args.check:
        if current == expected:
            print(f"install_hooks: core.hooksPath -> {current} (installed)")
            return 0
        stale = bool(current) and not Path(current).exists()
        print(f"install_hooks: core.hooksPath is {current or '(unset)'}; "
              f"expected ABSOLUTE path {expected}. "
              + ("This looks like a stale path from a moved/renamed clone. "
                 if stale else "")
              + "The path is tied to this clone location; re-run "
              "python scripts/install_hooks.py (or use --doctor).",
              file=sys.stderr)
        return 1

    git(["config", "core.hooksPath", expected], top)
    if os.name == "posix":
        not_executable = []
        for name in ("pre-commit", "pre-push"):
            hook = hooks_dir / name
            try:
                mode = hook.stat().st_mode
                hook.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
            except OSError as exc:
                print(f"install_hooks: warning: could not chmod {hook}: {exc}",
                      file=sys.stderr)
            if not os.access(hook, os.X_OK):
                not_executable.append(hook)
        if not_executable:
            for hook in not_executable:
                print(f"install_hooks: error: hook is not executable: {hook} "
                      "(noexec/FAT mount or failed chmod); git would silently "
                      "skip it on POSIX", file=sys.stderr)
            return 1

    verify = git(["config", "--local", "--get", "core.hooksPath"], top)
    print(f"install_hooks: core.hooksPath set to ABSOLUTE path {verify}")
    print("This path is specific to this clone location; after moving or "
          "renaming the clone, re-run install_hooks.py (check with --doctor).")
    print("Hooks active for this clone: pre-commit and pre-push refuse "
          "unless this session holds the repo-write lease; the lock is FREE "
          "and blocks writes until you claim it.")
    print("Audited, owner-gated escape hatch: AGENT_COORD_BYPASS=1 "
          "(logged in events.jsonl). See AGENTS.md.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
