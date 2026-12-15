"""Tests for scripts/agent_coord.py, the git hooks, and repo references.

Standard library only (unittest), so this runs with a bare Python 3.11+:

    python -m unittest discover -s scripts/tests -v

also collected by pytest if present. Every functional test builds a
throwaway git repo under a path containing spaces, copies
``agent_coord.py`` + ``install_hooks.py`` + ``githooks/`` into it, and
exercises the real CLI/hooks as separate processes.
"""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT_SRC = REPO_ROOT / "scripts" / "agent_coord.py"
INSTALLER_SRC = REPO_ROOT / "scripts" / "install_hooks.py"
HOOKS_SRC = REPO_ROOT / "scripts" / "githooks"
PLUGIN_INDEX = REPO_ROOT / ".opencode" / "plugins" / "agent-coord" / "index.js"
PLUGIN_DIR = REPO_ROOT / ".opencode" / "plugins" / "agent-coord"


def load_coord_module():
    spec = importlib.util.spec_from_file_location("agent_coord_under_test",
                                                  SCRIPT_SRC)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse_owner_expiry(owner):
    return datetime.fromisoformat(owner["lease_expires"].replace("Z", "+00:00"))


def run_git(repo, *args, env_extra=None):
    env = dict(os.environ)
    env.setdefault("AGENT_COORD_PYTHON", sys.executable)
    env.update({
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "Coord Test",
        "GIT_AUTHOR_EMAIL": "coord@example.invalid",
        "GIT_COMMITTER_NAME": "Coord Test",
        "GIT_COMMITTER_EMAIL": "coord@example.invalid",
    })
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        ["git", *args], cwd=str(repo), capture_output=True, text=True,
        env=env, timeout=60,
    )


class CoordRepoTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="agent coord test ")
        self.base = Path(self._tmp.name)
        self.repo = self.base / "repo with spaces"
        self.repo.mkdir()
        scripts = self.repo / "scripts"
        scripts.mkdir()
        shutil.copyfile(SCRIPT_SRC, scripts / "agent_coord.py")
        shutil.copyfile(INSTALLER_SRC, scripts / "install_hooks.py")
        shutil.copytree(HOOKS_SRC, scripts / "githooks")
        # Doctor checks verify the V2 plugin location too, so mirror the
        # real repository layout in the throwaway repo.
        plugin_dest = self.repo / ".opencode" / "plugins" / "agent-coord"
        plugin_dest.mkdir(parents=True)
        shutil.copyfile(PLUGIN_DIR / "index.js", plugin_dest / "index.js")
        shutil.copyfile(PLUGIN_DIR / "package.json",
                        plugin_dest / "package.json")
        result = run_git(self.repo, "init", "-q", "-b", "main")
        self.assertEqual(result.returncode, 0, result.stderr)
        result = subprocess.run(
            [sys.executable, "scripts/install_hooks.py"],
            cwd=str(self.repo), capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.script = scripts / "agent_coord.py"
        self.sleepers = []

    def tearDown(self):
        for proc in self.sleepers:
            try:
                proc.kill()
                proc.wait(timeout=10)
            except Exception:
                pass
            for stream in (proc.stdout, proc.stderr):
                try:
                    if stream:
                        stream.close()
                except Exception:
                    pass
        self._tmp.cleanup()

    # -- helpers ---------------------------------------------------------

    def coord(self, session, *args, env_session=True):
        env = dict(os.environ)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        if env_session:
            if session is None:
                env.pop("AGENT_SESSION", None)
            else:
                env["AGENT_SESSION"] = session
        return subprocess.run(
            [sys.executable, str(self.script), *args],
            cwd=str(self.repo), capture_output=True, text=True,
            env=env, timeout=60,
        )

    def claim(self, session, task="R-001", note="work"):
        result = self.coord(session, "claim", "--task", task,
                            "--note", note)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def state_dir(self):
        return self.repo / ".git" / "agent-coord"

    def backdate_heartbeat(self, minutes=20, expire_lease=True):
        stamp = (datetime.now(timezone.utc) -
                 timedelta(minutes=minutes)).isoformat(timespec="seconds")
        for path in (self.state_dir() / "lock" / "owner.json",
                     self.state_dir() / "board.json"):
            data = json.loads(path.read_text(encoding="utf-8"))
            if path.name == "owner.json":
                data["heartbeat"] = stamp
                if expire_lease:
                    data["lease_expires"] = stamp
            else:
                for entry in data.get("sessions", {}).values():
                    entry["heartbeat"] = stamp
            path.write_text(json.dumps(data), encoding="utf-8")

    def read_owner(self):
        return json.loads((self.state_dir() / "lock" / "owner.json")
                          .read_text(encoding="utf-8"))

    def write_owner(self, owner):
        (self.state_dir() / "lock" / "owner.json").write_text(
            json.dumps(owner), encoding="utf-8")

    def expire_lease(self):
        owner = self.read_owner()
        owner["lease_expires"] = (datetime.now(timezone.utc) -
                                  timedelta(seconds=1)
                                  ).isoformat(timespec="seconds")
        self.write_owner(owner)

    def status_json(self, session="alice"):
        result = self.coord(session, "status", "--json")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def spawn_claiming_sleeper(self, session, task="R-001"):
        """A live process that claims the lock (recording ITS pid, as
        the CLI records the invoking parent process) then sleeps."""
        code = textwrap.dedent(f"""
            import os, subprocess, sys, time
            env = dict(os.environ)
            env["AGENT_SESSION"] = {session!r}
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            subprocess.run(
                [sys.executable, r"{self.script}", "claim",
                 "--task", {task!r}, "--note", "sleeper work",
                 "--pid", str(os.getpid())],
                cwd=r"{self.repo}", env=env, check=True,
                capture_output=True, text=True)
            print("ready", flush=True)
            time.sleep(300)
        """)
        proc = subprocess.Popen(
            [sys.executable, "-c", code],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        self.sleepers.append(proc)
        line = proc.stdout.readline()
        self.assertEqual(line.strip(), "ready",
                         "sleeper did not claim the lock in time")
        return proc

    def kill_sleeper(self, proc):
        proc.kill()
        proc.wait(timeout=10)
        for stream in (proc.stdout, proc.stderr):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass
        self.sleepers.remove(proc)

    def events(self):
        path = self.state_dir() / "events.jsonl"
        if not path.exists():
            return []
        return [json.loads(line)
                for line in path.read_text(encoding="utf-8").splitlines()
                if line.strip()]

    # -- tests -----------------------------------------------------------

    @unittest.skipUnless(os.name == "posix", "POSIX hook execution")
    def test_posix_hooks_executable_shebang_and_lf(self):
        for name in ("pre-commit", "pre-push"):
            hook = self.repo / "scripts" / "githooks" / name
            self.assertTrue(os.access(hook, os.X_OK), f"{name} not executable")
            text = hook.read_text(encoding="utf-8")
            self.assertTrue(text.startswith("#!/bin/sh"))
            self.assertNotIn("\r\n", text)

    @unittest.skipUnless(os.name == "posix", "POSIX interpreter fallback")
    def test_posix_hook_falls_back_from_broken_python_to_python3(self):
        fakebin = self.base / "fakebin"
        fakebin.mkdir()
        broken = fakebin / "python"
        broken.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
        broken.chmod(0o755)
        real3 = fakebin / "python3"
        real3.write_text(f"#!/bin/sh\nexec {sys.executable} \"$@\"\n",
                         encoding="utf-8")
        real3.chmod(0o755)
        env = dict(os.environ)
        env.pop("AGENT_COORD_PYTHON", None)
        env.pop("AGENT_SESSION", None)
        env["PATH"] = f"{fakebin}:/usr/bin:/bin"
        hook = "scripts/githooks/pre-commit"
        free = subprocess.run(["sh", hook], cwd=str(self.repo),
                              capture_output=True, text=True, env=env,
                              timeout=60)
        self.assertEqual(free.returncode, 1, free.stdout + free.stderr)
        # The fallback interpreter really ran the CLI: with no session it
        # refuses with its own "no session id" error and the hook adds its
        # lowercase blocked/FREE line (there is no uppercase BLOCKED on
        # this path -- pinned from the ubuntu CI failure, G6).
        self.assertIn("no session id", free.stderr)
        self.assertIn("FREE", free.stderr)
        self.assertNotIn("no Python 3 interpreter found", free.stderr)
        self.claim("alice")
        env["AGENT_SESSION"] = "alice"
        held = subprocess.run(["sh", hook], cwd=str(self.repo),
                              capture_output=True, text=True, env=env,
                              timeout=60)
        self.assertEqual(held.returncode, 0, held.stdout + held.stderr)

    def test_path_with_spaces(self):
        self.assertIn(" ", str(self.repo))
        self.claim("spacious")
        status = self.coord("spacious", "status")
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertIn("spacious", status.stdout)
        self.assertEqual(
            self.coord("spacious", "release").returncode, 0)

    def test_claim_status_check_release_happy_path(self):
        self.claim("alice", note="doing the thing")
        status = self.coord("alice", "status")
        self.assertIn("HELD by session 'alice'", status.stdout)
        self.assertIn("doing the thing", status.stdout)
        self.assertIn("Claimed ROADMAP ids: R-001 (session alice)",
                      status.stdout)
        self.assertEqual(self.coord("alice", "check").returncode, 0)
        # Another session: check/release/next/heartbeat all refused,
        # each naming the owner.
        for args in (("check",), ("release",), ("heartbeat",),
                     ("next", "--note", "sneaky")):
            result = self.coord("bob", *args)
            self.assertEqual(result.returncode, 1, args)
            self.assertIn("alice", result.stderr, args)
        nxt = self.coord("alice", "next", "--note", "then the other thing")
        self.assertEqual(nxt.returncode, 0, nxt.stderr)
        status = self.coord("alice", "status")
        self.assertIn("then the other thing", status.stdout)
        self.assertEqual(self.coord("alice", "heartbeat").returncode, 0)
        self.assertEqual(self.coord("alice", "release").returncode, 0)
        status = self.coord("alice", "status")
        self.assertIn("FREE", status.stdout)
        self.assertEqual(self.coord("alice", "check").returncode, 1)
        types = [e["type"] for e in self.events()]
        for expected in ("claim", "next", "heartbeat", "release"):
            self.assertIn(expected, types)

    def test_claim_refused_names_owner(self):
        self.claim("alice")
        result = self.coord("bob", "claim", "--task", "R-002",
                            "--note", "my work")
        self.assertEqual(result.returncode, 1)
        self.assertIn("alice", result.stderr)
        self.assertIn("claim", result.stderr)  # fix instructions present

    def test_concurrent_claim_race_exactly_one_wins(self):
        for round_no in range(3):
            repo = self.base / f"race repo {round_no} with spaces"
            repo.mkdir()
            scripts = repo / "scripts"
            scripts.mkdir()
            shutil.copyfile(SCRIPT_SRC, scripts / "agent_coord.py")
            self.assertEqual(
                run_git(repo, "init", "-q", "-b", "main").returncode, 0)
            env = dict(os.environ)
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            procs = []
            for i in range(4):
                procs.append(subprocess.Popen(
                    [sys.executable, str(scripts / "agent_coord.py"),
                     "claim", "--task", "R-001", "--note", f"racer {i}",
                     "--session", f"racer-{i}"],
                    cwd=str(repo), stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, text=True, env=env))
            results = [p.communicate(timeout=60) for p in procs]
            codes = [p.returncode for p in procs]
            self.assertEqual(codes.count(0), 1,
                             f"round {round_no}: codes={codes} "
                             f"results={results}")
            winner = f"racer-{codes.index(0)}"
            for code, (out, err) in zip(codes, results):
                if code != 0:
                    self.assertIn(winner, err)

    def test_claim_refuses_without_explicit_session(self):
        result = self.coord(None, "claim", "--task", "R-001",
                            "--note", "no session")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("--session", result.stderr)
        self.assertIn("AGENT_SESSION", result.stderr)
        self.assertIn("context.sessionID", result.stderr)
        self.assertFalse((self.state_dir() / "lock" / "owner.json").exists())
        status = self.status_json("alice")
        self.assertIsNone(status["lock"])
        self.assertEqual(status["claimed_task_ids"], [])

    def test_expired_lease_with_live_pid_allows_steal(self):
        # F1: an alive (shared server / owner) pid must not make a lease
        # immortal once it has expired.
        proc = self.spawn_claiming_sleeper("alice")
        self.backdate_heartbeat(minutes=20)
        result = self.coord("bob", "steal", "--reason",
                            "lease expired, owner gone")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.coord("bob", "check").returncode, 0)
        self.kill_sleeper(proc)

    def test_steal_refused_while_lease_live_even_if_heartbeat_old(self):
        proc = self.spawn_claiming_sleeper("alice")
        self.backdate_heartbeat(minutes=20, expire_lease=False)
        result = self.coord("bob", "steal", "--reason", "alice vanished")
        self.assertEqual(result.returncode, 1)
        self.assertIn("lease", result.stderr.lower())
        self.assertEqual(self.coord("alice", "check").returncode, 0)
        self.kill_sleeper(proc)

    def test_live_owner_renews_expired_on_paper_lease(self):
        self.claim("alice")
        self.expire_lease()
        before = parse_owner_expiry(self.read_owner())
        self.assertLessEqual(before, datetime.now(timezone.utc))
        self.assertEqual(self.coord("alice", "heartbeat").returncode, 0)
        after = parse_owner_expiry(self.read_owner())
        self.assertGreater(after, datetime.now(timezone.utc))
        self.assertEqual(self.coord("alice", "check").returncode, 0)
        steal = self.coord("bob", "steal", "--reason", "not gone")
        self.assertEqual(steal.returncode, 1)
        self.assertEqual(self.coord("alice", "release").returncode, 0)

    def test_plugin_kind_claim_records_lease_and_is_takeable_after_expiry(self):
        result = self.coord(
            "plugin-session", "claim", "--task", "R-001",
            "--note", "plugin work", "--owner-kind", "plugin",
            "--pid", str(os.getpid()))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        owner = self.read_owner()
        self.assertEqual(owner["owner_kind"], "plugin")
        self.assertEqual(owner["session"], "plugin-session")
        self.assertEqual(owner["pid"], os.getpid())
        self.assertEqual(owner["pid_source"], "explicit")
        self.assertGreater(parse_owner_expiry(owner),
                           datetime.now(timezone.utc))
        self.expire_lease()
        takeover = self.coord("bob", "claim", "--task", "R-002",
                              "--note", "taking over")
        self.assertEqual(takeover.returncode, 0,
                         takeover.stdout + takeover.stderr)
        self.assertEqual(self.read_owner()["session"], "bob")

    def test_steal_refused_when_heartbeat_fresh_even_if_pid_dead(self):
        proc = self.spawn_claiming_sleeper("alice")
        self.kill_sleeper(proc)
        result = self.coord("bob", "steal", "--reason", "alice vanished")
        self.assertEqual(result.returncode, 1)
        self.assertIn("REFUSED", result.stderr)

    def test_steal_succeeds_when_stale_and_logs_reason(self):
        proc = self.spawn_claiming_sleeper("alice")
        self.backdate_heartbeat(minutes=20)
        self.kill_sleeper(proc)
        result = self.coord("bob", "steal", "--reason",
                            "owner process gone, heartbeat old")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.coord("bob", "check").returncode, 0)
        steals = [e for e in self.events() if e["type"] == "steal"]
        self.assertEqual(len(steals), 1)
        self.assertIn("owner process gone", steals[0]["steal_reason"])
        self.assertEqual(steals[0]["previous_session"], "alice")

    def test_stale_takeover_by_plain_claim(self):
        proc = self.spawn_claiming_sleeper("alice")
        self.backdate_heartbeat(minutes=20)
        self.kill_sleeper(proc)
        result = self.coord("bob", "claim", "--task", "R-002",
                            "--note", "taking over")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("expired", result.stdout.lower())
        takeovers = [e for e in self.events()
                     if e["type"] == "stale-takeover"]
        self.assertEqual(len(takeovers), 1)
        self.assertEqual(takeovers[0]["previous_session"], "alice")

    def test_crash_corrupt_board_recovers(self):
        proc = self.spawn_claiming_sleeper("alice")
        board = self.state_dir() / "board.json"
        board.write_text("{ this is not json", encoding="utf-8")
        status = self.coord("alice", "status")
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertIn("alice", status.stdout)
        self.assertIn("HELD", status.stdout)
        # Heartbeat rewrites a valid board from the lock owner.
        self.assertEqual(self.coord("alice", "heartbeat").returncode, 0)
        json.loads(board.read_text(encoding="utf-8"))
        self.kill_sleeper(proc)
        self.assertEqual(self.coord("alice", "release").returncode, 0)

    def test_crash_abandoned_lock_dir_recovers(self):
        lock_dir = self.state_dir() / "lock"
        lock_dir.mkdir(parents=True)
        old = time.time() - 600
        os.utime(lock_dir, (old, old))
        status = self.coord("bob", "status")
        self.assertIn("ABANDONED", status.stdout)
        result = self.coord("bob", "claim", "--task", "R-003",
                            "--note", "recovering")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        takeovers = [e for e in self.events()
                     if e["type"] == "stale-takeover"]
        self.assertEqual(len(takeovers), 1)

    def test_board_holds_lock_invariant_and_owner_derived_claims(self):
        self.claim("alice", task="R-001")
        payload = self.status_json("alice")
        holders = [s for s in payload["sessions"] if s.get("holds_lock")]
        self.assertEqual([s["session"] for s in holders], ["alice"])
        self.assertEqual(payload["claimed_task_ids"], ["R-001"])

        # Seed a false historical holder directly in board.json; status
        # must derive claims from owner.json only and repair the flags.
        board_path = self.state_dir() / "board.json"
        board = json.loads(board_path.read_text(encoding="utf-8"))
        board["sessions"]["mallory"] = {
            "session": "mallory", "task": "R-999", "holds_lock": True,
            "heartbeat": board["sessions"]["alice"]["heartbeat"],
        }
        board_path.write_text(json.dumps(board), encoding="utf-8")
        payload = self.status_json("alice")
        self.assertEqual(payload["claimed_task_ids"], ["R-001"])
        holders = [s for s in payload["sessions"] if s.get("holds_lock")]
        self.assertEqual([s["session"] for s in holders], ["alice"])
        on_disk = json.loads(board_path.read_text(encoding="utf-8"))
        self.assertFalse(on_disk["sessions"]["mallory"]["holds_lock"])
        self.assertIn("released_at", on_disk["sessions"]["mallory"])

    def test_board_invariant_after_steal_and_release(self):
        proc = self.spawn_claiming_sleeper("alice", task="R-001")
        self.backdate_heartbeat(minutes=20)
        result = self.coord("bob", "steal", "--reason", "lease expired",
                            "--task", "R-002")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = self.status_json("bob")
        holders = [s for s in payload["sessions"] if s.get("holds_lock")]
        self.assertEqual([s["session"] for s in holders], ["bob"])
        self.assertEqual(payload["claimed_task_ids"], ["R-002"])
        alice = next(s for s in payload["sessions"]
                     if s["session"] == "alice")
        self.assertFalse(alice["holds_lock"])
        self.assertTrue(alice.get("released_at") or alice.get("invalidated_at"))
        self.assertEqual(self.coord("bob", "release").returncode, 0)
        payload = self.status_json("bob")
        self.assertEqual([s for s in payload["sessions"] if s.get("holds_lock")],
                         [])
        self.assertEqual(payload["claimed_task_ids"], [])
        self.kill_sleeper(proc)

    def test_crash_owner_newer_than_board_repairs_from_owner_truth(self):
        self.claim("alice", task="R-001")
        owner = self.read_owner()
        owner.update({"session": "bob", "task": "R-002",
                      "doing": "bob inherited after crash"})
        self.write_owner(owner)
        payload = self.status_json("bob")
        self.assertEqual(payload["claimed_task_ids"], ["R-002"])
        holders = [s for s in payload["sessions"] if s.get("holds_lock")]
        self.assertEqual([s["session"] for s in holders], ["bob"])
        self.assertEqual(self.coord("bob", "heartbeat").returncode, 0)
        board = json.loads((self.state_dir() / "board.json")
                           .read_text(encoding="utf-8"))
        self.assertEqual([sid for sid, e in board["sessions"].items()
                          if e.get("holds_lock")], ["bob"])

    def test_bypass_owner_only_emergency_denied_and_logged(self):
        # Non-owner plain bypass denied + logged.
        result = self.coord("bob", "bypass", "--reason", "just because")
        self.assertEqual(result.returncode, 1)
        self.assertIn("does not hold", result.stderr)
        denied = [e for e in self.events() if e["type"] == "bypass-denied"]
        self.assertEqual(len(denied), 1)
        self.assertEqual(denied[0]["session"], "bob")

        # Non-owner emergency (with reason) is denied too — emergency is
        # an owner acknowledgement, never a non-owner privilege.
        emergency = self.coord("bob", "bypass", "--emergency",
                               "--reason", "trying to escalate")
        self.assertEqual(emergency.returncode, 1,
                         emergency.stdout + emergency.stderr)
        self.assertIn("does not hold", emergency.stderr)
        denied = [e for e in self.events() if e["type"] == "bypass-denied"]
        self.assertEqual(len(denied), 2)
        self.assertTrue(denied[-1].get("emergency"))
        self.assertEqual([e for e in self.events() if e["type"] == "bypass"],
                         [])

        # Non-owner emergency without reason: denied AND logged.
        no_reason = self.coord("bob", "bypass", "--emergency")
        self.assertEqual(no_reason.returncode, 1)
        denied = [e for e in self.events() if e["type"] == "bypass-denied"]
        self.assertEqual(len(denied), 3)

        # Missing session: denied, logged as (missing), never "git-hook".
        missing = self.coord(None, "bypass", "--emergency",
                             "--reason", "no session")
        self.assertEqual(missing.returncode, 1)
        denied = [e for e in self.events() if e["type"] == "bypass-denied"]
        self.assertEqual(denied[-1]["session"], "(missing)")
        self.assertNotIn("git-hook", [e.get("session") for e in self.events()])

        # Owner bypass allowed + logged; owner emergency needs a reason.
        self.claim("alice")
        owner_no_reason = self.coord("alice", "bypass", "--emergency")
        self.assertEqual(owner_no_reason.returncode, 1)
        # The denial must say WHY (missing reason), not misclaim ownership.
        self.assertIn("non-empty reason", owner_no_reason.stderr)
        self.assertNotIn("does not hold", owner_no_reason.stderr)
        denied = [e for e in self.events() if e["type"] == "bypass-denied"]
        self.assertTrue(denied[-1].get("emergency"))
        self.assertEqual(
            len([e for e in self.events() if e["type"] == "bypass"]), 0)

        # Owner bypass renews an expired-on-paper lease (hook path liveness).
        self.expire_lease()
        self.assertLessEqual(parse_owner_expiry(self.read_owner()),
                             datetime.now(timezone.utc))
        ok = self.coord("alice", "bypass", "--reason", "owner fix")
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        self.assertGreater(parse_owner_expiry(self.read_owner()),
                           datetime.now(timezone.utc))
        bypasses = [e for e in self.events() if e["type"] == "bypass"]
        self.assertEqual(len(bypasses), 1)
        self.assertTrue(bypasses[0]["owner_held_lock"])
        self.assertFalse(bypasses[0].get("emergency"))

        emergency_ok = self.coord("alice", "bypass", "--emergency",
                                  "--reason", "owner emergency")
        self.assertEqual(emergency_ok.returncode, 0,
                         emergency_ok.stdout + emergency_ok.stderr)
        emergencies = [e for e in self.events()
                       if e["type"] == "bypass" and e.get("emergency")]
        self.assertEqual(len(emergencies), 1)
        self.assertTrue(emergencies[0]["owner_held_lock"])

    def test_check_branch_mismatch_blocks_and_worktree_block(self):
        self.claim("alice")
        self.assertEqual(run_git(self.repo, "checkout", "-q", "-b",
                                 "other-branch").returncode, 0)
        # Branch mismatch blocks by default; --strict is a deprecated alias.
        plain = self.coord("alice", "check")
        self.assertEqual(plain.returncode, 1, plain.stdout + plain.stderr)
        self.assertIn("branch", plain.stderr.lower())
        self.assertIn("other-branch", plain.stderr)
        self.assertIn("--allow-branch-mismatch", plain.stderr)
        strict = self.coord("alice", "check", "--strict")
        self.assertEqual(strict.returncode, 1)
        # Owner-only override warns and passes; worktree still blocks.
        allowed = self.coord("alice", "check", "--allow-branch-mismatch")
        self.assertEqual(allowed.returncode, 0, allowed.stdout + allowed.stderr)
        self.assertIn("WARNING", allowed.stderr)

        owner = self.read_owner()
        owner["worktree"] = str(self.base / "some other worktree")
        self.write_owner(owner)
        blocked = self.coord("alice", "check", "--allow-branch-mismatch")
        self.assertEqual(blocked.returncode, 1)
        self.assertIn("worktree", blocked.stderr.lower())

    def test_plain_check_and_status_do_not_renew_lease(self):
        self.claim("alice")
        self.expire_lease()
        before_owner = self.read_owner()
        before_events = self.events()
        check = self.coord("alice", "check")
        self.assertEqual(check.returncode, 0, check.stdout + check.stderr)
        self.assertEqual(self.read_owner(), before_owner)
        status = self.coord("alice", "status", "--json")
        self.assertEqual(status.returncode, 0, status.stderr)
        self.assertEqual(self.read_owner(), before_owner)
        self.assertEqual(self.events(), before_events)
        self.assertTrue(json.loads(status.stdout)["lease_expired"])
        # Expired and unrenewed: still stealable.
        steal = self.coord("bob", "steal", "--reason", "lease expired")
        self.assertEqual(steal.returncode, 0, steal.stdout + steal.stderr)

    def test_check_renew_renews_for_owner_only(self):
        self.claim("alice")
        self.expire_lease()
        before = self.read_owner()
        denied = self.coord("bob", "check", "--renew")
        self.assertEqual(denied.returncode, 1)
        self.assertEqual(self.read_owner(), before)
        ok = self.coord("alice", "check", "--renew")
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        after = self.read_owner()
        self.assertGreater(parse_owner_expiry(after),
                           datetime.now(timezone.utc))
        self.assertNotEqual(after["lease_expires"], before["lease_expires"])
        renews = [e for e in self.events() if e["type"] == "check-renew"]
        self.assertEqual(len(renews), 1)
        steal = self.coord("bob", "steal", "--reason", "not gone")
        self.assertEqual(steal.returncode, 1)

    def test_legacy_owner_without_lease_expires_uses_heartbeat_age(self):
        self.claim("alice")
        owner = self.read_owner()
        owner.pop("lease_expires", None)
        self.write_owner(owner)
        fresh = self.coord("bob", "steal", "--reason", "legacy fresh")
        self.assertEqual(fresh.returncode, 1)
        self.backdate_heartbeat(minutes=20, expire_lease=False)
        owner = self.read_owner()
        owner.pop("lease_expires", None)
        self.write_owner(owner)
        stale = self.coord("bob", "steal", "--reason", "legacy stale")
        self.assertEqual(stale.returncode, 0, stale.stdout + stale.stderr)

    def test_check_and_heartbeat_without_session_refused(self):
        self.claim("alice")
        for args in (("check",), ("heartbeat",)):
            result = self.coord(None, *args)
            self.assertEqual(result.returncode, 1, args)
            self.assertIn("--session", result.stderr)

    def test_doctor_fresh_clone_fails_only_hookspath_and_writes_nothing(self):
        self.assertFalse(self.state_dir().exists())
        self.assertEqual(run_git(self.repo, "config", "--local", "--unset",
                                 "core.hooksPath").returncode, 0)
        doctor = self.coord("alice", "doctor")
        self.assertEqual(doctor.returncode, 1, doctor.stdout + doctor.stderr)
        self.assertIn("FAIL: core.hooksPath", doctor.stdout)
        self.assertFalse(self.state_dir().exists(),
                         "doctor must not create coordination state")
        install = subprocess.run(
            [sys.executable, "scripts/install_hooks.py"],
            cwd=str(self.repo), capture_output=True, text=True, timeout=60)
        self.assertEqual(install.returncode, 0,
                         install.stdout + install.stderr)
        self.assertEqual(self.coord("alice", "doctor").returncode, 0)
        self.assertFalse(self.state_dir().exists())

    @unittest.skipUnless(os.name == "posix", "POSIX installer chmod")
    def test_posix_installer_chmods_hooks_from_0644(self):
        for name in ("pre-commit", "pre-push"):
            hook = self.repo / "scripts" / "githooks" / name
            hook.chmod(0o644)
            self.assertFalse(os.access(hook, os.X_OK))
        install = subprocess.run(
            [sys.executable, "scripts/install_hooks.py"],
            cwd=str(self.repo), capture_output=True, text=True, timeout=60)
        self.assertEqual(install.returncode, 0,
                         install.stdout + install.stderr)
        for name in ("pre-commit", "pre-push"):
            hook = self.repo / "scripts" / "githooks" / name
            self.assertTrue(os.access(hook, os.X_OK), name)

    def test_prune_dry_run_then_apply_preserves_live_lock(self):
        self.claim("alice")
        state = self.state_dir()
        old_aside = state / "lock.released-20000101T000000-old"
        old_aside.mkdir()
        (old_aside / "owner.json").write_text("{}", encoding="utf-8")
        old_time = time.time() - 40 * 86400
        os.utime(old_aside, (old_time, old_time))
        board_path = state / "board.json"
        board = json.loads(board_path.read_text(encoding="utf-8"))
        board["sessions"]["old-session"] = {
            "session": "old-session", "task": "R-000", "holds_lock": False,
            "released_at": (datetime.now(timezone.utc) -
                            timedelta(days=40)).isoformat(timespec="seconds"),
            "heartbeat": (datetime.now(timezone.utc) -
                          timedelta(days=40)).isoformat(timespec="seconds"),
        }
        board_path.write_text(json.dumps(board), encoding="utf-8")

        dry = self.coord("alice", "prune", "--older-than", "1")
        self.assertEqual(dry.returncode, 0, dry.stdout + dry.stderr)
        self.assertTrue(old_aside.exists())
        self.assertIn("old-session", json.loads(
            board_path.read_text(encoding="utf-8"))["sessions"])

        applied = self.coord("alice", "prune", "--older-than", "1", "--apply",
                             "--keep-events", "2")
        self.assertEqual(applied.returncode, 0,
                         applied.stdout + applied.stderr)
        self.assertFalse(old_aside.exists())
        after = json.loads(board_path.read_text(encoding="utf-8"))
        self.assertNotIn("old-session", after["sessions"])
        self.assertIn("alice", after["sessions"])
        self.assertTrue((state / "lock" / "owner.json").is_file())
        self.assertEqual(self.coord("alice", "check").returncode, 0)
        prunes = [e for e in self.events() if e["type"] == "prune"]
        self.assertEqual(len(prunes), 1)

    def test_doctor_and_install_hooks_absolute_path_moved_clone(self):
        self.claim("alice")
        doctor = self.coord("alice", "doctor")
        self.assertEqual(doctor.returncode, 0, doctor.stdout + doctor.stderr)
        self.assertIn("core.hooksPath", doctor.stdout)
        self.assertIn("plugin", doctor.stdout.lower())

        installed = run_git(self.repo, "config", "--local", "--get",
                            "core.hooksPath")
        self.assertEqual(installed.stdout.strip(),
                         str((self.repo / "scripts" / "githooks").resolve()))

        stale = str(self.base / "moved away" / "scripts" / "githooks")
        self.assertEqual(run_git(self.repo, "config", "--local",
                                 "core.hooksPath", stale).returncode, 0)
        bad = self.coord("alice", "doctor")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("stale", bad.stdout.lower())
        check = subprocess.run(
            [sys.executable, "scripts/install_hooks.py", "--check"],
            cwd=str(self.repo), capture_output=True, text=True, timeout=60)
        self.assertEqual(check.returncode, 1)
        self.assertIn("ABSOLUTE", check.stderr)
        reinstall = subprocess.run(
            [sys.executable, "scripts/install_hooks.py"],
            cwd=str(self.repo), capture_output=True, text=True, timeout=60)
        self.assertEqual(reinstall.returncode, 0,
                         reinstall.stdout + reinstall.stderr)
        self.assertEqual(self.coord("alice", "doctor").returncode, 0)

    def test_status_persists_board_repair_from_owner_truth(self):
        self.claim("alice")
        self.assertEqual(
            self.coord("alice", "next", "--note", "board next").returncode, 0)
        board_path = self.state_dir() / "board.json"
        # (a) Corrupt board: bare status (no heartbeat) must persist repair.
        board_path.write_text("{ not json", encoding="utf-8")
        payload = self.status_json("alice")
        self.assertEqual(payload["claimed_task_ids"], ["R-001"])
        disk = json.loads(board_path.read_text(encoding="utf-8"))
        self.assertTrue(disk["sessions"]["alice"]["holds_lock"])
        self.assertEqual(disk["sessions"]["alice"]["next"], "board next")
        # (b) Same-session owner-newer (only next changed): upsert detected.
        owner = self.read_owner()
        owner["next"] = "crash next"
        self.write_owner(owner)
        self.status_json("alice")
        disk = json.loads(board_path.read_text(encoding="utf-8"))
        self.assertEqual(disk["sessions"]["alice"]["next"], "crash next")
        # (c) Non-dict session entries: normalized, repaired, persisted.
        board_path.write_text(json.dumps(
            {"version": 1, "sessions": {"alice": "x", "mallory": None}}),
            encoding="utf-8")
        payload = self.status_json("alice")
        self.assertEqual(payload["claimed_task_ids"], ["R-001"])
        disk = json.loads(board_path.read_text(encoding="utf-8"))
        self.assertTrue(disk["sessions"]["alice"]["holds_lock"])
        self.assertNotIn("mallory", disk["sessions"])
        # (d) Resurrected holder clears stale released/invalidated stamps.
        stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
        entry = disk["sessions"]["alice"]
        entry.update({"holds_lock": False, "released_at": stamp,
                      "invalidated_at": stamp})
        board_path.write_text(json.dumps(disk), encoding="utf-8")
        self.status_json("alice")
        disk = json.loads(board_path.read_text(encoding="utf-8"))
        entry = disk["sessions"]["alice"]
        self.assertTrue(entry["holds_lock"])
        self.assertNotIn("released_at", entry)
        self.assertNotIn("invalidated_at", entry)

    def test_prune_keep_events_edges_and_corrupt_board_repair(self):
        self.claim("alice")
        state = self.state_dir()
        board_path = state / "board.json"
        board_path.write_text("{ not json", encoding="utf-8")
        applied = self.coord("alice", "prune", "--older-than", "1", "--apply")
        self.assertEqual(applied.returncode, 0,
                         applied.stdout + applied.stderr)
        disk = json.loads(board_path.read_text(encoding="utf-8"))
        self.assertTrue(disk["sessions"]["alice"]["holds_lock"])

        def seed_events(count=5):
            lines = [json.dumps({"ts": "2026-01-01T00:00:00+00:00",
                                 "type": "seed", "id": i})
                     for i in range(1, count + 1)]
            (state / "events.jsonl").write_text("\n".join(lines) + "\n",
                                                encoding="utf-8")

        def seed_ids():
            return [e["id"] for e in self.events() if e["type"] == "seed"]

        for keep in ("5", "99"):
            seed_events()
            result = self.coord("alice", "prune", "--keep-events", keep,
                                "--apply")
            self.assertEqual(result.returncode, 0,
                             result.stdout + result.stderr)
            self.assertEqual(seed_ids(), [1, 2, 3, 4, 5], keep)
        seed_events()
        result = self.coord("alice", "prune", "--keep-events", "2", "--apply")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(seed_ids(), [4, 5])
        seed_events()
        result = self.coord("alice", "prune", "--keep-events", "0", "--apply")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(seed_ids(), [])
        seed_events()
        before = (state / "events.jsonl").read_bytes()
        result = self.coord("alice", "prune", "--keep-events", "-1",
                            "--apply")
        self.assertEqual(result.returncode, 1)
        self.assertEqual((state / "events.jsonl").read_bytes(), before)

    def test_corrupt_owner_without_timestamps_is_expired_and_stealable(self):
        self.claim("alice")
        owner = self.read_owner()
        for key in ("lease_expires", "heartbeat", "started"):
            owner.pop(key, None)
        self.write_owner(owner)
        steal = self.coord("bob", "steal", "--reason", "corrupt owner record")
        self.assertEqual(steal.returncode, 0, steal.stdout + steal.stderr)

    @unittest.skipUnless(os.name == "posix", "POSIX flock revalidation")
    def test_posix_check_renew_revalidates_under_board_lock(self):
        import fcntl

        self.claim("alice")
        state = self.state_dir()
        holder = open(state / "board.lock", "a+b")
        fcntl.flock(holder.fileno(), fcntl.LOCK_EX)
        env = dict(os.environ)
        env["AGENT_SESSION"] = "alice"
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        proc = subprocess.Popen(
            [sys.executable, str(self.script), "check", "--renew",
             "--session", "alice"],
            cwd=str(self.repo), stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, env=env)
        try:
            time.sleep(1.5)  # child snapshots owner, blocks in check --renew
            owner = self.read_owner()
            expiry_before = owner["lease_expires"]
            owner["worktree"] = str(self.base / "swapped worktree")
            self.write_owner(owner)
        finally:
            fcntl.flock(holder.fileno(), fcntl.LOCK_UN)
            holder.close()
        _out, err = proc.communicate(timeout=30)
        self.assertEqual(proc.returncode, 1, err)
        self.assertIn("worktree", err.lower())
        self.assertEqual(self.read_owner()["lease_expires"], expiry_before)

    @unittest.skipUnless(os.name == "posix", "POSIX hook override probe")
    def test_posix_hook_rejects_bad_python_override(self):
        fakebin = self.base / "badbin"
        fakebin.mkdir()
        bad = fakebin / "python3"
        bad.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
        bad.chmod(0o755)
        env = dict(os.environ)
        env["AGENT_COORD_PYTHON"] = "python3"
        env.pop("AGENT_SESSION", None)
        env["PATH"] = f"{fakebin}:/usr/bin:/bin"
        result = subprocess.run(
            ["sh", "scripts/githooks/pre-commit"], cwd=str(self.repo),
            capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(result.returncode, 1,
                         result.stdout + result.stderr)
        self.assertIn("no Python 3 interpreter found", result.stderr)
        self.assertNotIn("repo-write lock is FREE", result.stderr)

    def test_free_lock_check_message_names_free_and_claim(self):
        result = self.coord("alice", "check")
        self.assertEqual(result.returncode, 1)
        self.assertIn("FREE", result.stderr)
        self.assertIn("claim", result.stderr.lower())

    def _commit(self, filename, content, session_env, extra_env=None):
        (self.repo / filename).write_text(content, encoding="utf-8")
        self.assertEqual(run_git(self.repo, "add", filename).returncode, 0)
        env = {}
        if session_env is not None:
            env["AGENT_SESSION"] = session_env
        if extra_env:
            env.update(extra_env)
        return run_git(self.repo, "commit", "-q", "-m", f"add {filename}",
                       env_extra=env)

    def test_hooks_reject_and_accept_commit_and_push(self):
        bare = self.base / "remote repo.git"
        bare_result = subprocess.run(
            ["git", "init", "-q", "--bare", str(bare)],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(bare_result.returncode, 0, bare_result.stderr)
        self.assertEqual(
            run_git(self.repo, "remote", "add", "origin",
                    str(bare)).returncode, 0)

        # No lock held: commit and push refused, with the fix command.
        result = self._commit("a.txt", "one\n", "alice")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("BLOCKED", result.stderr)
        self.assertIn("claim", result.stderr)

        # Held by alice: bob refused, alice accepted for commit+push.
        self.claim("alice")
        result = self._commit("a.txt", "one\n", "bob")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        result = run_git(self.repo, "commit", "-q", "-m", "add a.txt",
                         env_extra={"AGENT_SESSION": "alice"})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        result = run_git(self.repo, "push", "-q", "origin", "HEAD:main",
                         env_extra={"AGENT_SESSION": "alice"})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        # Bypass is owner-gated: bob (non-owner) is refused and logged as
        # denied; alice (owner) is allowed and logged with her reason.
        env = {"AGENT_SESSION": "bob", "AGENT_COORD_BYPASS": "1",
               "AGENT_COORD_BYPASS_REASON": "not the owner"}
        result = self._commit("b.txt", "two\n", "bob", env)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("BLOCKED", result.stderr)
        denied = [e for e in self.events() if e["type"] == "bypass-denied"]
        self.assertEqual(len(denied), 1)
        self.assertEqual(denied[0]["session"], "bob")

        env = {"AGENT_SESSION": "alice", "AGENT_COORD_BYPASS": "1",
               "AGENT_COORD_BYPASS_REASON": "owner emergency fix"}
        result = self._commit("b.txt", "two\n", "alice", env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        bypasses = [e for e in self.events() if e["type"] == "bypass"]
        self.assertEqual(len(bypasses), 1)
        self.assertEqual(bypasses[0]["session"], "alice")
        self.assertTrue(bypasses[0]["owner_held_lock"])
        self.assertIn("owner emergency fix", bypasses[0]["reason"])

        # Push again without holding the lock: refused.
        self.assertEqual(self.coord("alice", "release").returncode, 0)
        result = run_git(self.repo, "push", "-q", "origin", "HEAD:main",
                         env_extra={"AGENT_SESSION": "carol"})
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("BLOCKED", result.stderr)


    def test_hooks_renew_on_commit_block_branch_and_deny_emergency(self):
        self.claim("alice")
        self.expire_lease()
        result = self._commit("renew.txt", "renew\n", "alice")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertGreater(parse_owner_expiry(self.read_owner()),
                           datetime.now(timezone.utc))

        self.assertEqual(run_git(self.repo, "checkout", "-q", "-b",
                                 "feature-a").returncode, 0)
        expiry_before = self.read_owner()["lease_expires"]
        result = self._commit("branch.txt", "branch\n", "alice")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("BLOCKED", result.stderr)
        self.assertIn("branch", result.stderr.lower())
        self.assertEqual(self.read_owner()["lease_expires"], expiry_before)

        result = self._commit(
            "branch.txt", "branch\n", "alice",
            {"AGENT_COORD_ALLOW_BRANCH_MISMATCH": "1"})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        renews = [e for e in self.events()
                  if e["type"] == "check-renew" and e.get("branch_mismatch_allowed")]
        self.assertEqual(len(renews), 1)

        result = self._commit(
            "other.txt", "other\n", "bob",
            {"AGENT_COORD_ALLOW_BRANCH_MISMATCH": "1"})
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)

        denied_before = len([e for e in self.events()
                             if e["type"] == "bypass-denied"])
        env = {"AGENT_SESSION": "bob", "AGENT_COORD_BYPASS": "1",
               "AGENT_COORD_BYPASS_EMERGENCY": "1",
               "AGENT_COORD_BYPASS_REASON": "hook emergency attempt"}
        result = self._commit("emerg.txt", "emerg\n", "bob", env)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("BLOCKED", result.stderr)
        denied = [e for e in self.events() if e["type"] == "bypass-denied"]
        self.assertEqual(len(denied), denied_before + 1)
        self.assertEqual([e for e in self.events()
                          if e["type"] == "bypass" and e.get("emergency")
                          and not e.get("owner_held_lock")], [])


class PidHelperTests(unittest.TestCase):
    def test_pid_alive_edges(self):
        module = load_coord_module()
        self.assertIs(module.pid_alive(os.getpid()), True)
        self.assertIs(module.pid_alive(-1), False)
        self.assertIs(module.pid_alive("junk"), False)
        self.assertIs(module.pid_alive(None), False)
        self.assertIs(module.pid_alive(2 ** 63), False)
        self.assertIs(module.pid_alive(2 ** 32), False)
        self.assertIs(module.pid_alive(float("inf")), False)

    def test_redirector_shim_detection_is_narrow(self):
        module = load_coord_module()
        self.assertTrue(module.is_redirector_shim("py.exe"))
        self.assertTrue(module.is_redirector_shim("pyw.exe"))
        self.assertFalse(module.is_redirector_shim("python.exe",
                                                   "python.exe app.py"))
        self.assertFalse(module.is_redirector_shim("pythonw.exe", ""))
        self.assertFalse(module.is_redirector_shim("node.exe", "node app.js"))

    @unittest.skipUnless(os.name == "posix", "POSIX os.kill liveness")
    def test_posix_pid_alive_live_then_dead(self):
        module = load_coord_module()
        proc = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            self.assertIs(module.pid_alive(proc.pid), True)
        finally:
            proc.kill()
            proc.wait(timeout=10)
        self.assertIs(module.pid_alive(proc.pid), False)
        self.assertIs(module.pid_alive(2 ** 63), False)
        if hasattr(os, "geteuid") and os.geteuid() != 0:
            # PermissionError from os.kill(pid 1) is "unknown", never proof.
            self.assertIsNone(module.pid_alive(1))

    @unittest.skipUnless(os.name == "posix", "POSIX flock board lock")
    def test_posix_board_lock_contention_times_out_then_acquires(self):
        import fcntl

        module = load_coord_module()
        module.BOARD_LOCK_TIMEOUT_SECONDS = 0.5
        with tempfile.TemporaryDirectory(prefix="board lock ") as tmp:
            state = Path(tmp)
            state.mkdir(exist_ok=True)
            lock_path = state / "board.lock"
            lock_path.write_bytes(b"0")
            holder = open(lock_path, "a+b")
            try:
                fcntl.flock(holder.fileno(), fcntl.LOCK_EX)
                with self.assertRaises(module.CoordError):
                    with module.board_lock(state):
                        pass
            finally:
                fcntl.flock(holder.fileno(), fcntl.LOCK_UN)
                holder.close()
            with module.board_lock(state):
                pass


class RepoReferenceTests(unittest.TestCase):
    """The hooks + AGENTS.md references the protocol depends on exist."""

    def test_coordination_files_exist(self):
        for path in (
            REPO_ROOT / "scripts" / "agent_coord.py",
            REPO_ROOT / "scripts" / "install_hooks.py",
            REPO_ROOT / "scripts" / "githooks" / "pre-commit",
            REPO_ROOT / "scripts" / "githooks" / "pre-push",
            REPO_ROOT / ".opencode" / "plugins" / "agent-coord" / "index.js",
            REPO_ROOT / ".opencode" / "plugins" / "agent-coord" / "package.json",
            REPO_ROOT / "AGENTS.md",
            REPO_ROOT / "docs" / "ROADMAP.md",
            REPO_ROOT / ".gitattributes",
        ):
            self.assertTrue(path.is_file(), f"missing: {path}")
        attrs = (REPO_ROOT / ".gitattributes").read_text(encoding="utf-8")
        self.assertIn("scripts/githooks/* text eol=lf", attrs)

    def test_hooks_are_lf_and_reference_check_and_bypass(self):
        for name in ("pre-commit", "pre-push"):
            data = (HOOKS_SRC / name).read_bytes()
            self.assertNotIn(b"\r\n", data, f"{name} must be LF-only")
            text = data.decode("utf-8")
            self.assertIn("AGENT_COORD_BYPASS", text)
            self.assertIn("AGENT_COORD_BYPASS_EMERGENCY", text)
            self.assertIn("AGENT_COORD_ALLOW_BRANCH_MISMATCH", text)
            self.assertIn("agent_coord.py", text)
            self.assertIn("check --renew", text)
            self.assertIn("--session", text)
            self.assertNotIn(":-git hook bypass", text)

    def test_agents_md_describes_protocol(self):
        agents = (REPO_ROOT / "AGENTS.md").read_text(encoding="utf-8")
        for needle in ("board_status", "claim_task", "release_task",
                       "set_next", "coord_doctor", "agent_coord.py",
                       "install_hooks.py", "ROADMAP", "AGENT_COORD_BYPASS",
                       "owner_kind", "lease", "prune", "doctor",
                       "no environment opt-out", "check --renew",
                       "never renew", "branch mismatch blocks",
                       "ubuntu-latest", "UNTESTED"):
            self.assertIn(needle, agents)
        self.assertNotIn("AGENT_COORD_STRICT=0", agents)
        self.assertNotIn("warns by default", agents)

    def test_plugin_uses_documented_v2_hook_and_tools(self):
        plugin = PLUGIN_INDEX.read_text(encoding="utf-8")
        self.assertIn('ctx.tool.hook("execute.before"', plugin)
        for tool in ("claim_task", "release_task", "board_status",
                     "set_next", "coord_doctor"):
            self.assertIn(tool, plugin)
        self.assertIn("--owner-kind", plugin)
        self.assertIn("context.sessionID", plugin)
        self.assertNotIn("process.env.AGENT_SESSION =", plugin)
        self.assertNotIn("delete process.env.AGENT_SESSION", plugin)
        self.assertNotIn("AGENT_COORD_STRICT", plugin)

    def test_ci_runs_coordination_tests(self):
        ci = (REPO_ROOT / ".github" / "workflows" / "ci.yml").read_text(
            encoding="utf-8")
        self.assertIn("scripts/tests", ci)
        self.assertIn("windows-latest", ci)
        self.assertIn("ubuntu-latest", ci)
        self.assertIn("verify-coordination", ci)
        self.assertIn("python -m unittest discover -s scripts/tests", ci)
        self.assertIn("node --test scripts/tests/agent_coord_plugin.test.mjs", ci)
        self.assertIn("python scripts/install_hooks.py --doctor", ci)
        self.assertIn("git ls-files -s scripts/githooks", ci)
        self.assertIn("test -x scripts/githooks/pre-commit", ci)
        self.assertIn("test -x scripts/githooks/pre-push", ci)
        self.assertIn('python-version: "3.13"', ci)


if __name__ == "__main__":
    unittest.main()
