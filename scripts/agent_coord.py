#!/usr/bin/env python3
"""Repo-wide coordination for multiple concurrent agent sessions.

One repo-write lock, a small status board, and an append-only event log.
Python standard library only; works on Windows and Linux.

State lives in ``<git common dir>/agent-coord/`` (shared by all worktrees
of this clone, invisible to ``git status``):

- ``lock/owner.json`` -- present iff some session holds the write lock.
  The lock directory itself is created with ``mkdir``, which is atomic,
  so exactly one competing ``claim`` can win.
- ``board.json`` -- sessions, doing/next notes, claimed ROADMAP ids.
  Updated atomically (temp file + rename) under a file lock.
- ``events.jsonl`` -- append-only log of claim/release/heartbeat/...
- ``board.lock`` -- the file-lock file guarding board updates.

Session identity is explicit: ``--session`` argument or the ``AGENT_SESSION``
environment variable. ``claim`` refuses to run without one -- it never
invents an id that the plugin guard / git hooks cannot use. Pass the same
id everywhere (the plugin uses OpenCode's ``context.sessionID``).

The lock is a **session-scoped lease**, not a process handle. ``owner.json``
records ``owner_kind`` (``cli``/``plugin``), the session, an advisory ``pid``,
and ``lease_expires``. Staleness is decided by lease expiry alone (15 min
past the last heartbeat); ``pid`` is diagnostic evidence only, never the
source of truth. ``heartbeat`` / ``next`` renew the lease. This makes a
dead plugin session stealable even while its shared OpenCode server pid
is alive. ``board.json`` is a derived cache: ``owner.json`` is the commit
point and the board is reconciled from it on every read/write path.

Commands: status, claim, heartbeat, release, next, steal, check, bypass,
log, prune (alias gc), doctor. Run with ``-h`` for details. See AGENTS.md
for the session protocol.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

STALE_SECONDS = 15 * 60
LEASE_SECONDS = STALE_SECONDS
STARTUP_GRACE_SECONDS = 30
BOARD_LOCK_TIMEOUT_SECONDS = 15
OWNER_KINDS = ("cli", "plugin")
TASK_RE = re.compile(r"R-[A-Za-z0-9][A-Za-z0-9-]*")


class CoordError(Exception):
    """User-facing error; printed without a traceback."""


# --------------------------------------------------------------------------
# Small helpers
# --------------------------------------------------------------------------

def now_dt() -> datetime:
    return datetime.now(timezone.utc)


def now_iso() -> str:
    return now_dt().isoformat(timespec="seconds")


def parse_iso(value):
    if not value or not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def age_seconds(iso_value, when=None):
    dt = parse_iso(iso_value)
    if dt is None:
        return None
    return ((when or now_dt()) - dt).total_seconds()


def human_age(seconds) -> str:
    if seconds is None:
        return "unknown age"
    seconds = int(seconds)
    if seconds < 60:
        return f"{seconds}s ago"
    if seconds < 3600:
        return f"{seconds // 60}m ago"
    return f"{seconds // 3600}h{(seconds % 3600) // 60:02d}m ago"


def pid_alive(pid) -> bool | None:
    """Diagnostic-only process liveness: True / False / None.

    ``None`` means "cannot determine" (e.g. access denied, a reused pid we
    cannot verify). It is explicitly NOT proof of life. Lease expiry -- not
    this value -- decides whether a lock is stealable (F1/F8).
    """
    try:
        pid = int(pid)
    except (TypeError, ValueError, OverflowError):
        return False
    if pid <= 0 or pid > 0xFFFFFFFF:
        return False
    if pid == os.getpid():
        return True
    if sys.platform.startswith("win"):
        return _pid_alive_windows(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OverflowError:
        return False  # beyond pid_t range: no such process can exist
    except (PermissionError, OSError):
        return None
    return True


def pid_label(pid) -> str:
    alive = pid_alive(pid)
    return "unknown" if alive is None else ("alive" if alive else "dead")


def is_redirector_shim(exe_name, cmdline="") -> bool:
    """True only for an interpreter *launcher* shim, not any Python.

    ``python.exe`` is a real interpreter and must never be skipped; only
    ``py.exe`` / ``pyw.exe`` (or a python exe explicitly launched by py)
    is a redirector shim. At most one shim level is skipped by the caller.
    """
    name = (exe_name or "").lower()
    if name in ("py.exe", "pyw.exe"):
        return True
    if name in ("python.exe", "pythonw.exe"):
        tokens = (cmdline or "").strip().strip('"').split()
        first = Path(tokens[0]).name.lower() if tokens else ""
        return first in ("py", "py.exe", "pyw", "pyw.exe")
    return False


def immediate_parent_pid() -> int | None:
    """Best-effort pid of the long-lived invoker, for diagnostics only.

    On Windows, ``os.getppid()`` proved unreliable, so ask the OS process
    snapshot. We skip **at most one** redirector shim (``py.exe``), never
    every Python ancestor: a long-lived Python owner is a real process and
    must not be walked past. Result is advisory -- ownership uses the lease
    and ``--pid`` is preferred. POSIX keeps ``getppid()``.
    """
    if sys.platform.startswith("win"):
        try:
            import ctypes
            from ctypes import wintypes

            class PROCESSENTRY32W(ctypes.Structure):
                _fields_ = [
                    ("dwSize", wintypes.DWORD),
                    ("cntUsage", wintypes.DWORD),
                    ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
                    ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD),
                    ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long),
                    ("dwFlags", wintypes.DWORD),
                    ("szExeFile", wintypes.WCHAR * 260),
                ]

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.CreateToolhelp32Snapshot.restype = ctypes.c_void_p
            snapshot = kernel32.CreateToolhelp32Snapshot(0x00000002, 0)
            if snapshot and snapshot != ctypes.c_void_p(-1).value:
                parents: dict[int, tuple[int, str]] = {}
                try:
                    entry = PROCESSENTRY32W()
                    entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
                    if kernel32.Process32FirstW(snapshot, ctypes.byref(entry)):
                        while True:
                            parents[int(entry.th32ProcessID)] = (
                                int(entry.th32ParentProcessID),
                                (entry.szExeFile or "").lower(),
                            )
                            if not kernel32.Process32NextW(
                                    snapshot, ctypes.byref(entry)):
                                break
                finally:
                    kernel32.CloseHandle(snapshot)
                candidate = parents.get(os.getpid(), (0, ""))[0]
                seen = set()
                shim_hops = 0
                while candidate and candidate not in seen:
                    seen.add(candidate)
                    parent, exe = parents.get(candidate, (0, ""))
                    if shim_hops < 1 and is_redirector_shim(exe) and parent:
                        shim_hops += 1
                        candidate = parent
                        continue
                    break
                if candidate:
                    return int(candidate)
        except Exception:
            pass
    return os.getppid()


def _pid_alive_windows(pid: int) -> bool | None:
    """Tri-state: ERROR_ACCESS_DENIED is 'unknown', not proof of life."""
    import ctypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.OpenProcess.argtypes = [ctypes.c_ulong, ctypes.c_bool,
                                     ctypes.c_ulong]
    kernel32.GetExitCodeProcess.argtypes = [
        ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    process_query_limited_information = 0x1000
    still_active = 259
    error_access_denied = 5
    error_invalid_parameter = 87
    handle = kernel32.OpenProcess(
        process_query_limited_information, False, pid
    )
    if not handle:
        err = ctypes.get_last_error()
        if err == error_invalid_parameter:
            return False
        if err == error_access_denied:
            return None  # exists OR restricted: unknown; never authoritative
        return None
    try:
        code = ctypes.c_ulong(0)
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return None
        return code.value == still_active
    finally:
        kernel32.CloseHandle(handle)


def git_out(args, cwd) -> str:
    try:
        result = subprocess.run(
            ["git", *args], cwd=str(cwd), capture_output=True, text=True,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise CoordError(f"could not run git {' '.join(args)}: {exc}") from exc
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip()
        raise CoordError(f"git {' '.join(args)} failed: {detail or 'unknown error'}")
    return result.stdout.strip()


class RepoInfo:
    def __init__(self, top: Path, common_dir: Path, branch: str):
        self.top = top
        self.common_dir = common_dir
        self.branch = branch


def repo_info(cwd=None) -> RepoInfo:
    cwd = Path(cwd or os.getcwd())
    top = Path(git_out(["rev-parse", "--show-toplevel"], cwd)).resolve()
    common_dir = None
    try:
        common = git_out(
            ["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd
        )
        if common and not common.startswith("-"):
            common_dir = Path(common).resolve()
    except CoordError:
        common_dir = None
    if common_dir is None:
        common_rel = Path(git_out(["rev-parse", "--git-common-dir"], cwd))
        if not common_rel.is_absolute():
            common_rel = (cwd / common_rel).resolve()
        common_dir = common_rel
    branch = git_out(["branch", "--show-current"], cwd) or "(detached HEAD)"
    return RepoInfo(top=top, common_dir=common_dir, branch=branch)


def state_dir_for(info: RepoInfo) -> Path:
    override = os.environ.get("AGENT_COORD_DIR", "").strip()
    if override:
        return Path(override).expanduser().absolute()
    return info.common_dir / "agent-coord"


def resolve_session(args, *, for_claim: bool) -> str:
    """Resolve the one explicit identity shared by CLI, plugin and hooks.

    Never generate a session id: an ephemeral shell would create an id the
    plugin guard (context.sessionID) and the git hooks cannot use (F6).
    """
    session = (getattr(args, "session", None) or "").strip()
    if not session:
        session = os.environ.get("AGENT_SESSION", "").strip()
    if session:
        return session
    if for_claim:
        raise CoordError(
            "claim requires an explicit session id: pass --session <id> or "
            "set AGENT_SESSION to the same id your plugin tools and git "
            "hooks use (OpenCode context.sessionID). Refusing to generate "
            "an id that no other layer can use."
        )
    raise CoordError(
        "no session id: pass --session <id> or set AGENT_SESSION to the "
        "same id used when the lock was claimed"
    )


# --------------------------------------------------------------------------
# Board file lock (re-entrant within this process)
# --------------------------------------------------------------------------

_LOCK_REFS: dict[str, int] = {}
_LOCK_FDS: dict[str, object] = {}


@contextmanager
def board_lock(state: Path):
    state.mkdir(parents=True, exist_ok=True)
    lock_path = (state / "board.lock").resolve()
    key = str(lock_path)
    if _LOCK_REFS.get(key, 0) > 0:
        _LOCK_REFS[key] += 1
        try:
            yield
        finally:
            _LOCK_REFS[key] -= 1
        return
    fd = open(lock_path, "a+b")
    try:
        if fd.seek(0, os.SEEK_END) == 0:
            fd.write(b"0")
            fd.flush()
        fd.seek(0)
        deadline = time.monotonic() + BOARD_LOCK_TIMEOUT_SECONDS
        while True:
            try:
                if sys.platform.startswith("win"):
                    import msvcrt

                    msvcrt.locking(fd.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise CoordError(
                        f"timed out waiting for the coordination board lock "
                        f"({lock_path}); another process may have crashed "
                        f"while holding it -- check `status`"
                    )
                time.sleep(0.05)
        _LOCK_REFS[key] = 1
        _LOCK_FDS[key] = fd
        try:
            yield
        finally:
            _LOCK_REFS[key] = 0
            _LOCK_FDS.pop(key, None)
            try:
                if sys.platform.startswith("win"):
                    import msvcrt

                    fd.seek(0)
                    msvcrt.locking(fd.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(fd.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
    finally:
        fd.close()


# --------------------------------------------------------------------------
# Atomic JSON + events + board
# --------------------------------------------------------------------------

def atomic_write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(data, fh, indent=2, sort_keys=True, ensure_ascii=False)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def append_event(state: Path, event_type: str, **fields) -> None:
    record = {"ts": now_iso(), "type": event_type}
    for key, value in fields.items():
        if value is not None:
            record[key] = value
    line = json.dumps(record, ensure_ascii=False, sort_keys=True)
    with board_lock(state):
        with open(state / "events.jsonl", "a", encoding="utf-8", newline="\n") as fh:
            fh.write(line + "\n")
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass


def load_board(state: Path):
    """Return (board, corrupt). A corrupt board rebuilds empty; the lock
    owner (truth) is merged back in by callers."""
    path = state / "board.json"
    if not path.exists():
        return {"version": 1, "sessions": {}}, False
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"version": 1, "sessions": {}}, True
    if not isinstance(data, dict) or not isinstance(data.get("sessions"), dict):
        return {"version": 1, "sessions": {}}, True
    data.setdefault("version", 1)
    cleaned = {sid: entry for sid, entry in data["sessions"].items()
               if isinstance(entry, dict)}
    if len(cleaned) != len(data["sessions"]):
        # Non-dict entries would crash every repair path; drop + mark corrupt
        # so the repair persists a clean board.
        data["sessions"] = cleaned
        return data, True
    return data, False


def save_board(state: Path, board: dict) -> None:
    board["version"] = 1
    board["updated"] = now_iso()
    atomic_write_json(state / "board.json", board)


def upsert_session(board: dict, owner: dict, **updates) -> dict:
    sessions = board.setdefault("sessions", {})
    existing = sessions.get(owner["session"])
    entry = dict(existing) if isinstance(existing, dict) else {}
    entry.update({
        "session": owner["session"],
        "task": owner.get("task"),
        "branch": owner.get("branch"),
        "worktree": owner.get("worktree"),
        "pid": owner.get("pid"),
        "started": owner.get("started"),
    })
    if "doing" in owner:
        entry["doing"] = owner.get("doing") or ""
    if "next" in owner:
        entry["next"] = owner.get("next") or ""
    entry["heartbeat"] = owner.get("heartbeat")
    entry["last_seen"] = owner.get("heartbeat")
    entry["holds_lock"] = True
    entry.pop("released_at", None)
    entry.pop("invalidated_at", None)
    entry.update(updates)
    sessions[owner["session"]] = entry
    return entry


def reconcile_board(board: dict, owner: dict | None, stamp: str | None = None):
    """Enforce: exactly the current lease owner may have holds_lock=true.

    Returns True if any flag changed. Derives every holder flag from
    owner.json truth, never from historical board state (F5/F9).
    """
    stamp = stamp or now_iso()
    sessions = board.setdefault("sessions", {})
    holder = owner.get("session") if owner else None
    changed = False
    for sid, entry in list(sessions.items()):
        want = sid == holder
        if bool(entry.get("holds_lock")) != want:
            entry["holds_lock"] = want
            changed = True
            if not want:
                entry["released_at"] = entry.get("released_at") or stamp
                entry["invalidated_at"] = stamp
    if owner:
        before = sessions.get(holder)
        snapshot = (json.loads(json.dumps(before)) if before is not None
                    else None)
        upsert_session(board, owner)
        if sessions.get(holder) != snapshot:
            changed = True
    return changed


def repair_state(state: Path, *, persist: bool = True):
    """Reconcile board.json from owner.json, the single commit point.

    Returns (owner, board, corrupt, abandoned, starting). Safe to call from
    read paths: writes are serialized by board.lock and idempotent (F9).
    """
    owner, abandoned, starting = (None, False, False)
    if state.is_dir():
        owner, abandoned, starting = read_owner(state, retry_starting=True)
    board, corrupt = load_board(state) if state.is_dir() else (
        {"version": 1, "sessions": {}}, False)
    changed = reconcile_board(board, owner)
    if (changed or corrupt) and persist and state.is_dir():
        with board_lock(state):
            # Re-read under the lock so a concurrent claim is not clobbered.
            owner, abandoned, starting = read_owner(state, retry_starting=True)
            board, corrupt = load_board(state)
            if reconcile_board(board, owner) or corrupt:
                save_board(state, board)
    return owner, board, corrupt, abandoned, starting


# --------------------------------------------------------------------------
# Lock ownership
# --------------------------------------------------------------------------

def lock_dir_of(state: Path) -> Path:
    return state / "lock"


def read_owner(state: Path, *, retry_starting: bool = False):
    """Return (owner_or_None, abandoned, starting).

    ``starting`` means the lock directory exists but owner.json is not
    readable yet (a claim is between mkdir and writing the owner file).
    ``abandoned`` means it has been that way past the startup grace
    period (a crash mid-claim) and may be taken over.
    """
    lock_dir = lock_dir_of(state)
    if not lock_dir.is_dir():
        return None, False, False
    deadline = time.monotonic() + (2.0 if retry_starting else 0.0)
    while True:
        owner_file = lock_dir / "owner.json"
        try:
            data = json.loads(owner_file.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("session"):
                return data, False, False
        except (OSError, ValueError):
            pass
        try:
            age = time.time() - lock_dir.stat().st_mtime
        except OSError:
            return None, False, False
        if age >= STARTUP_GRACE_SECONDS:
            return None, True, False
        if time.monotonic() >= deadline:
            return None, False, True
        time.sleep(0.1)


def renew_lease(owner: dict) -> None:
    """Extend the lease from now. Called on claim/heartbeat/next."""
    owner["lease_expires"] = (
        now_dt() + timedelta(seconds=LEASE_SECONDS)
    ).isoformat(timespec="seconds")
    owner["lease_duration_seconds"] = LEASE_SECONDS


def _persist_renewal(state, owner: dict) -> dict:
    """Renew heartbeat+lease and persist owner/board. Caller holds board_lock."""
    owner["heartbeat"] = now_iso()
    renew_lease(owner)
    atomic_write_json(lock_dir_of(state) / "owner.json", owner)
    board, _corrupt = load_board(state)
    reconcile_board(board, owner)
    save_board(state, board)
    return owner


def lease_expired(owner: dict) -> bool:
    """Staleness = lease expiry alone; pid is diagnostic, never truth (F1).

    Legacy owners without ``lease_expires`` fall back to heartbeat age so
    an old lock cannot become immortal after an upgrade.
    """
    exp = parse_iso(owner.get("lease_expires"))
    if exp is not None:
        return now_dt() >= exp
    age = age_seconds(owner.get("heartbeat") or owner.get("started"))
    if age is None:
        return True  # corrupt/stripped record: never immortal
    return age > LEASE_SECONDS


def make_owner(session: str, info: RepoInfo, args) -> dict:
    stamp = now_iso()
    explicit_pid = getattr(args, "pid", None)
    if explicit_pid is not None:
        pid, pid_source = int(explicit_pid), "explicit"
    else:
        pid, pid_source = immediate_parent_pid(), "parent"
        if not pid:
            pid, pid_source = None, "unknown"
    kind = getattr(args, "owner_kind", None) or "cli"
    if kind not in OWNER_KINDS:
        raise CoordError(
            f"owner_kind '{kind}' is invalid (expected one of "
            f"{', '.join(OWNER_KINDS)})"
        )
    owner = {
        "session": session,
        "owner_kind": kind,
        "pid": pid,
        "pid_source": pid_source,
        "branch": (getattr(args, "branch", None) or info.branch),
        "worktree": str(info.top),
        "task": getattr(args, "task", None) or None,
        "doing": (getattr(args, "note", None) or ""),
        "next": "",
        "started": stamp,
        "heartbeat": stamp,
    }
    renew_lease(owner)
    return owner


def describe_owner(owner: dict) -> str:
    age = human_age(age_seconds(owner.get("heartbeat") or owner.get("started")))
    exp = parse_iso(owner.get("lease_expires"))
    state = ("lease expired" if lease_expired(owner) else
             f"lease live until {exp.isoformat(timespec='seconds')}"
             if exp else "legacy lease")
    parts = [
        f"session '{owner.get('session', '?')}'",
        f"kind {owner.get('owner_kind', 'cli')}",
        f"task {owner.get('task') or '(none)'}",
        f"branch '{owner.get('branch') or '?'}'",
        f"worktree '{owner.get('worktree') or '?'}'",
        f"pid {owner.get('pid')} ({pid_label(owner.get('pid'))}, diagnostic)",
        f"heartbeat {age}",
        state,
    ]
    return ", ".join(parts)


def fix_lines(info: RepoInfo) -> list[str]:
    branch = info.branch
    return [
        "Fix (pick one):",
        f'  opencode: call the claim_task tool, e.g. '
        f'claim_task(task="R-001", branch="{branch}", '
        f'note="what I will do next")',
        f'  PowerShell: $env:AGENT_SESSION="<your-session-id>"; '
        f'python scripts/agent_coord.py claim --session "<your-session-id>" '
        f'--task R-001 --branch "{branch}" --note "what I will do next" '
        f'[--owner-kind cli|plugin] [--pid <long-lived-pid>]',
        f'  POSIX shell: AGENT_SESSION=<your-session-id> '
        f'python scripts/agent_coord.py claim --session <your-session-id> '
        f'--task R-001 --branch "{branch}" --note "what I will do next" '
        f'[--owner-kind cli|plugin] [--pid <long-lived-pid>]',
        "Use the SAME session id in the plugin guard and git hooks "
        "(OpenCode context.sessionID). Read-only work needs no lock. "
        "When you finish writing, release: release_task tool, or "
        "`python scripts/agent_coord.py release --session <id>`.",
    ]


def rename_lock_aside(state: Path, prefix: str) -> Path:
    aside = state / f"lock.{prefix}-{now_dt().strftime('%Y%m%dT%H%M%S')}-{uuid.uuid4().hex[:6]}"
    os.replace(lock_dir_of(state), aside)
    return aside


def discard_dir(path: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)


def install_lock(state: Path, owner: dict, previous: dict | None,
                 event_type: str, **event_fields) -> None:
    """Write owner.json into the (freshly created) lock dir and update
    the board. Caller must already hold the board lock, except for the
    plain-claim fast path which takes it here."""
    lock_dir = lock_dir_of(state)
    # owner.json is the commit point; board.json is a derived cache.
    atomic_write_json(lock_dir / "owner.json", owner)
    board, corrupt = load_board(state)
    reconcile_board(board, owner)
    save_board(state, board)
    fields = {
        "session": owner["session"], "task": owner.get("task"),
        "branch": owner.get("branch"), "pid": owner.get("pid"),
    }
    fields.update(event_fields)
    if corrupt:
        fields["board_recovered"] = True
    append_event(state, event_type, **fields)


# --------------------------------------------------------------------------
# Commands
# --------------------------------------------------------------------------

def cmd_status(args) -> int:
    info = repo_info()
    state = state_dir_for(info)
    owner, board, corrupt, abandoned, starting = repair_state(
        state, persist=True)
    sessions = dict(board.get("sessions") or {})
    # claimed ids come from the lease owner ONLY, never historical flags.
    claimed = [(owner["task"], owner["session"])] if (
        owner and owner.get("task")) else []

    if getattr(args, "json", False):
        payload = {
            "repo": str(info.top), "state_dir": str(state),
            "board_corrupt": corrupt, "lock_abandoned": abandoned,
            "lock_starting": starting, "lock": owner,
            "sessions": sorted(sessions.values(), key=lambda e: e.get("session") or ""),
            "claimed_task_ids": [t for t, _ in claimed],
            "lease_expired": lease_expired(owner) if owner else False,
        }
        print(json.dumps(payload, indent=2, sort_keys=True))
        return 0

    print("Agent coordination board")
    print(f"Repo:  {info.top}")
    print(f"State: {state}")
    if corrupt:
        print("Note: board.json was unreadable; rebuilt from the lock owner "
              "and repaired on disk (owner.json is the truth).")
    print()
    if owner:
        print(f"Lock:  HELD by {describe_owner(owner)}")
        if lease_expired(owner):
            print("       ^ LEASE EXPIRED: the next claim takes over, or "
                  "use `steal --reason ...` (pid is diagnostic only)")
    elif abandoned:
        print("Lock:  ABANDONED (lock directory without an owner file, "
              "older than the startup grace period; the next claim "
              "takes over)")
    elif starting:
        print("Lock:  STARTING (a claim is in progress in another process)")
    else:
        print("Lock:  FREE (nobody holds the repo-write lock)")
    print()
    print("Sessions:")
    if not sessions:
        print("  (none recorded yet)")
    for entry in sorted(sessions.values(), key=lambda e: e.get("session") or ""):
        holder = " [LOCK]" if entry.get("holds_lock") else ""
        pid = entry.get("pid")
        print(f"  {entry.get('session')}{holder}"
              f"  task={entry.get('task') or '(none)'}"
              f"  branch={entry.get('branch') or '?'}"
              f"  pid={pid} ({pid_label(pid)})"
              f"  heartbeat={human_age(age_seconds(entry.get('heartbeat')))}")
        print(f"    worktree: {entry.get('worktree') or '?'}")
        print(f"    doing: {entry.get('doing') or '(nothing recorded)'}")
        print(f"    next:  {entry.get('next') or '(nothing recorded)'}")
    print()
    if claimed:
        print("Claimed ROADMAP ids: " + ", ".join(
            f"{task} (session {sess})" for task, sess in claimed))
    else:
        print("Claimed ROADMAP ids: (none)")
    return 0


def _validate_task(task) -> None:
    if task and not TASK_RE.fullmatch(task):
        raise CoordError(
            f"task id '{task}' does not look like a ROADMAP id "
            f"(expected e.g. R-001)"
        )


def cmd_claim(args) -> int:
    _validate_task(getattr(args, "task", None))
    info = repo_info()
    state = state_dir_for(info)
    state.mkdir(parents=True, exist_ok=True)
    session = resolve_session(args, for_claim=True)
    owner = make_owner(session, info, args)

    for _attempt in range(6):
        try:
            lock_dir_of(state).mkdir()
        except FileExistsError:
            existing, abandoned, starting = read_owner(state, retry_starting=True)
            if starting:
                print("REFUSED: another session is claiming the repo-write "
                      "lock right now; try `status` again in a moment.",
                      file=sys.stderr)
                return 1
            if abandoned or (existing and lease_expired(existing)):
                reason = ("abandoned lock directory (crash mid-claim)"
                          if abandoned else
                          f"expired lease: {describe_owner(existing)}")
                # Recheck, take over and install atomically under one lock.
                with board_lock(state):
                    current, cur_abandoned, cur_starting = read_owner(state)
                    if cur_starting:
                        print("REFUSED: another session is claiming the "
                              "repo-write lock right now.", file=sys.stderr)
                        return 1
                    if not (cur_abandoned or
                            (current and lease_expired(current))):
                        if current:
                            print(f"REFUSED: repo-write lock held by "
                                  f"{describe_owner(current)}.",
                                  file=sys.stderr)
                        else:
                            print("REFUSED: repo-write lock is held by "
                                  "another session.", file=sys.stderr)
                        return 1
                    previous = current
                    rename_lock_aside(state, "stale")
                    lock_dir_of(state).mkdir(exist_ok=True)
                    install_lock(state, owner, previous, "stale-takeover",
                                 previous_session=(previous or {}).get("session"),
                                 previous_task=(previous or {}).get("task"),
                                 takeover_reason=reason)
                print(f"Took over the expired repo-write lease "
                      f"({reason}; previous: "
                      f"{describe_owner(previous) if previous else 'abandoned'}).")
                print(f"Lock now held by session '{session}'"
                      f"{f' (task {owner['task']})' if owner['task'] else ''}"
                      f" on branch '{owner['branch']}'.")
                return 0
            print(f"REFUSED: the repo-write lock is already held by "
                  f"{describe_owner(existing)}.", file=sys.stderr)
            print("Only one session may write to this repo at a time.",
                  file=sys.stderr)
            for line in fix_lines(info):
                print(line, file=sys.stderr)
            print("If that session is gone, `steal` is allowed only after "
                  "its lease has expired (15 minutes past its last "
                  "heartbeat); the pid is diagnostic only.",
                  file=sys.stderr)
            return 1
        # We won the mkdir race.
        with board_lock(state):
            install_lock(state, owner, None, "claim")
        print(f"Lock claimed by session '{session}'"
              f"{f' (task {owner['task']})' if owner['task'] else ''}"
              f" on branch '{owner['branch']}'"
              f" ({owner['owner_kind']} lease, pid {owner['pid']}).")
        return 0
    print("REFUSED: could not acquire the repo-write lock after several "
          "attempts; run `status` to see who holds it.", file=sys.stderr)
    return 1


def _require_owner(state: Path, info: RepoInfo, session: str,
                   action: str) -> dict:
    owner, abandoned, starting = read_owner(state, retry_starting=True)
    if owner is None:
        if abandoned:
            raise CoordError(
                f"cannot {action}: the lock directory was abandoned "
                f"(crash mid-claim) and nobody holds the lock; run "
                f"`claim` to take over"
            )
        if starting:
            raise CoordError(
                f"cannot {action}: another session is claiming the lock "
                f"right now; try again in a moment"
            )
        raise CoordError(
            f"cannot {action}: nobody holds the repo-write lock; "
            f"claim it first"
        )
    if owner["session"] != session:
        raise CoordError(
            f"cannot {action}: the repo-write lock is held by "
            f"{describe_owner(owner)}, not by session '{session}'"
        )
    return owner


def cmd_heartbeat(args) -> int:
    info = repo_info()
    state = state_dir_for(info)
    session = resolve_session(args, for_claim=False)
    with board_lock(state):
        owner = _require_owner(state, info, session, "heartbeat")
        owner["heartbeat"] = now_iso()
        renew_lease(owner)
        atomic_write_json(lock_dir_of(state) / "owner.json", owner)
        board, _corrupt = load_board(state)
        reconcile_board(board, owner)
        save_board(state, board)
        append_event(state, "heartbeat", session=session,
                     task=owner.get("task"))
    print(f"Heartbeat recorded for session '{session}'.")
    return 0


def cmd_next(args) -> int:
    note = (args.note or "").strip()
    if not note:
        raise CoordError("next requires a non-empty --note")
    info = repo_info()
    state = state_dir_for(info)
    session = resolve_session(args, for_claim=False)
    with board_lock(state):
        owner = _require_owner(state, info, session, "set next")
        owner["next"] = note
        owner["heartbeat"] = now_iso()
        renew_lease(owner)
        atomic_write_json(lock_dir_of(state) / "owner.json", owner)
        board, _corrupt = load_board(state)
        reconcile_board(board, owner)
        save_board(state, board)
        append_event(state, "next", session=session, note=note,
                     task=owner.get("task"))
    print(f"Next step recorded for session '{session}': {note}")
    return 0


def cmd_release(args) -> int:
    info = repo_info()
    state = state_dir_for(info)
    session = resolve_session(args, for_claim=False)
    with board_lock(state):
        owner, abandoned, starting = read_owner(state, retry_starting=True)
        if owner is None and not abandoned and not starting:
            print("No repo-write lock is held; nothing to release.")
            return 0
        if owner is None:
            raise CoordError(
                "cannot release: the lock is abandoned/starting, not held "
                "by anyone; run `status`, then `claim` to take over"
            )
        if owner["session"] != session:
            raise CoordError(
                f"cannot release: the repo-write lock is held by "
                f"{describe_owner(owner)}, not by session '{session}' "
                f"(only the owner can release it)"
            )
        # Crash-safe order: board + event first; the rename is the commit
        # point for FREE. A crash before it leaves owner truth intact and
        # status/claim repairs the board (F9).
        board, _corrupt = load_board(state)
        reconcile_board(board, None)
        save_board(state, board)
        append_event(state, "release", session=session,
                     task=owner.get("task"), branch=owner.get("branch"))
        aside = rename_lock_aside(state, "released")
    discard_dir(aside)
    print(f"Repo-write lock released by session '{session}'.")
    return 0


def cmd_steal(args) -> int:
    reason = (args.reason or "").strip()
    if not reason:
        raise CoordError("steal requires a non-empty --reason")
    _validate_task(getattr(args, "task", None))
    info = repo_info()
    state = state_dir_for(info)
    state.mkdir(parents=True, exist_ok=True)
    session = resolve_session(args, for_claim=False)
    with board_lock(state):
        owner, abandoned, starting = read_owner(state, retry_starting=True)
        if owner is None and not abandoned and not starting:
            raise CoordError(
                "no repo-write lock is held, so there is nothing to steal; "
                "use `claim` instead"
            )
        if starting:
            raise CoordError(
                "cannot steal: another session is claiming the lock "
                "right now; try again in a moment"
            )
        if owner is not None and owner["session"] == session:
            raise CoordError("cannot steal: session "
                             f"'{session}' already holds the lock")
        if owner is not None and not lease_expired(owner):
            raise CoordError(
                f"REFUSED to steal: the lock is held by "
                f"{describe_owner(owner)}. Steal is allowed only after the "
                f"lease has expired (15 minutes past the last heartbeat); "
                f"the pid is diagnostic only. If the owner is really gone, "
                f"wait for the lease to expire, or ask it to release."
            )
        previous = owner
        aside = None
        if lock_dir_of(state).is_dir():
            aside = rename_lock_aside(state, "stolen")
        lock_dir_of(state).mkdir(exist_ok=True)
        new_owner = make_owner(session, info, args)
        new_owner["doing"] = getattr(args, "note", None) or ""
        install_lock(state, new_owner, previous, "steal",
                     previous_session=(previous or {}).get("session"),
                     previous_task=(previous or {}).get("task"),
                     steal_reason=reason,
                     abandoned=abandoned or None)
        if aside:
            discard_dir(aside)
    print(f"Stole the repo-write lock from "
          f"{describe_owner(previous) if previous else 'an abandoned lock'}"
          f" (reason: {reason}).")
    print(f"Lock now held by session '{session}'"
          f"{f' (task {new_owner['task']})' if new_owner['task'] else ''}.")
    return 0


def cmd_check(args) -> int:
    info = repo_info()
    state = state_dir_for(info)
    session = resolve_session(args, for_claim=False)
    owner, abandoned, starting = (None, False, False)
    if state.is_dir():
        owner, abandoned, starting = read_owner(state, retry_starting=True)
    if owner is not None and owner["session"] == session:
        # Plain check never renews. A worktree mismatch always blocks
        # (state is shared across worktrees); a branch mismatch blocks by
        # default (--allow-branch-mismatch is the owner-only override;
        # --strict is a deprecated alias). Task never gates. (G2/G4)
        if owner.get("worktree") and str(info.top) != owner["worktree"]:
            print(f"BLOCKED: this session holds the lock, but it was "
                  f"claimed in worktree '{owner['worktree']}' and this is "
                  f"'{info.top}'. Work in the claiming worktree or release "
                  f"and re-claim here.", file=sys.stderr)
            return 1
        branch_bad = bool(owner.get("branch") and info.branch != owner["branch"])
        allow_branch = bool(getattr(args, "allow_branch_mismatch", False))
        if branch_bad and not allow_branch:
            print(f"BLOCKED: this session holds the lock, but the claim "
                  f"branch '{owner['branch']}' differs from current branch "
                  f"'{info.branch}'. Switch to '{owner['branch']}', release "
                  f"and re-claim on '{info.branch}', or pass "
                  f"--allow-branch-mismatch (hooks: "
                  f"AGENT_COORD_ALLOW_BRANCH_MISMATCH=1, owner only).",
                  file=sys.stderr)
            return 1
        if branch_bad and not getattr(args, "quiet", False):
            print(f"WARNING: lock claimed on branch '{owner['branch']}', "
                  f"current branch is '{info.branch}' "
                  f"(--allow-branch-mismatch in effect).", file=sys.stderr)
        if getattr(args, "renew", False):
            with board_lock(state):
                current, _ab, _st = read_owner(state, retry_starting=True)
                if current is None or current["session"] != session:
                    print("BLOCKED: the lock was lost while renewing; "
                          "re-claim before writing.", file=sys.stderr)
                    return 1
                # Re-validate branch/worktree against the under-lock owner:
                # a same-session reclaim during lock contention must not
                # inherit this invocation's earlier validation (A2).
                if current.get("worktree") and str(info.top) != current["worktree"]:
                    print(f"BLOCKED: this session holds the lock, but it was "
                          f"claimed in worktree '{current['worktree']}' and "
                          f"this is '{info.top}'. Work in the claiming "
                          f"worktree or release and re-claim here.",
                          file=sys.stderr)
                    return 1
                branch_bad = bool(current.get("branch") and
                                  info.branch != current["branch"])
                if branch_bad and not allow_branch:
                    print(f"BLOCKED: this session holds the lock, but the "
                          f"claim branch '{current['branch']}' differs from "
                          f"current branch '{info.branch}'. Switch to "
                          f"'{current['branch']}', release and re-claim on "
                          f"'{info.branch}', or pass --allow-branch-mismatch "
                          f"(hooks: AGENT_COORD_ALLOW_BRANCH_MISMATCH=1, "
                          f"owner only).", file=sys.stderr)
                    return 1
                current = _persist_renewal(state, current)
                append_event(state, "check-renew", session=session,
                             task=current.get("task"),
                             branch_mismatch_allowed=(
                                 True if branch_bad else None))
        if not getattr(args, "quiet", False):
            print(f"OK: session '{session}' holds the repo-write lock.")
        return 0
    if owner is not None:
        print(f"BLOCKED: this session ('{session}') does not hold the "
              f"repo-write lock; it is held by {describe_owner(owner)}.",
              file=sys.stderr)
    elif abandoned:
        print("BLOCKED: nobody holds the repo-write lock (an abandoned "
              "lock directory from a crashed claim is present).",
              file=sys.stderr)
    elif starting:
        print("BLOCKED: another session is claiming the repo-write lock "
              "right now.", file=sys.stderr)
    else:
        print("BLOCKED: the repo-write lock is FREE (nobody holds it), so "
              "writes and git commit/push are refused. Claim it first.",
              file=sys.stderr)
    for line in fix_lines(info):
        print(line, file=sys.stderr)
    return 1


def _deny_bypass(state, info, session_label, reason, emergency=False,
                 why=None) -> int:
    append_event(state, "bypass-denied", session=session_label,
                 reason=reason or "(no reason given)",
                 emergency=(True if emergency else None))
    if why is None:
        why = (f"session '{session_label}' does not hold the repo-write "
               "lock. Bypass (including --emergency) is owner-only and "
               "requires a non-empty reason when emergency; claim the "
               "lock first.")
    print(f"BLOCKED: bypass refused: {why}", file=sys.stderr)
    for line in fix_lines(info):
        print(line, file=sys.stderr)
    return 1


def cmd_bypass(args) -> int:
    """Owner-only, audited bypass. No non-owner path exists (G3)."""
    info = repo_info()
    state = state_dir_for(info)
    state.mkdir(parents=True, exist_ok=True)
    session = (getattr(args, "session", None) or
               os.environ.get("AGENT_SESSION", "").strip())
    reason = (getattr(args, "reason", None) or "").strip()
    emergency = bool(getattr(args, "emergency", False))
    if not session:
        return _deny_bypass(state, info, "(missing)", reason, emergency)
    owner, _abandoned, _starting = read_owner(state, retry_starting=True)
    if owner is None or owner["session"] != session:
        return _deny_bypass(state, info, session, reason, emergency)
    if emergency and not reason:
        return _deny_bypass(
            state, info, session, reason, emergency=True,
            why=(f"session '{session}' holds the repo-write lock, but an "
                 "--emergency bypass requires a non-empty reason; retry "
                 "with --reason \"...\" (the attempt has been logged)."))
    with board_lock(state):
        current, _ab, _st = read_owner(state, retry_starting=True)
        if current is None or current["session"] != session:
            return _deny_bypass(state, info, session, reason, emergency)
        _persist_renewal(state, current)
        append_event(state, "bypass", session=session,
                     reason=reason or "(no reason given)",
                     emergency=(True if emergency else None),
                     owner_held_lock=True)
    kind = "EMERGENCY bypass" if emergency else "bypass"
    print(f"agent-coord: {kind} logged (session '{session}', "
          f"reason: {reason or '(no reason given)'}; lease renewed).")
    return 0


def cmd_prune(args) -> int:
    """Manual, bounded cleanup. Dry-run by default; never touches a live lock."""
    info = repo_info()
    state = state_dir_for(info)
    if not state.is_dir():
        print("No coordination state to prune.")
        return 0
    days = max(0, int(getattr(args, "older_than", 30)))
    cutoff = now_dt() - timedelta(days=days)
    keep_events = getattr(args, "keep_events", None)
    if keep_events is not None and keep_events < 0:
        raise CoordError("prune --keep-events must be >= 0")
    apply = bool(getattr(args, "apply", False))
    with board_lock(state):
        owner, _abandoned, _starting = read_owner(state, retry_starting=True)
        board, _corrupt = load_board(state)
        changed = reconcile_board(board, owner)
        holder = owner.get("session") if owner else None
        asides = []
        for path in state.iterdir():
            if (path.name == "lock" or not path.name.startswith("lock.")
                    or not path.is_dir()):
                continue
            try:
                mtime = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
            except OSError:
                continue
            if mtime < cutoff:
                asides.append(path)
        old_sessions = []
        for sid, entry in list(board.get("sessions", {}).items()):
            if sid == holder or entry.get("holds_lock"):
                continue
            when = parse_iso(entry.get("released_at") or entry.get("heartbeat"))
            if when is not None and when < cutoff:
                old_sessions.append(sid)
        events_path = state / "events.jsonl"
        kept_lines, trimmed = [], 0
        if events_path.exists() and keep_events is not None:
            good = [ln for ln in events_path.read_text(
                encoding="utf-8", errors="replace").splitlines() if ln.strip()]
            if keep_events == 0:
                kept_lines, trimmed = [], len(good)
            elif len(good) > keep_events:
                kept_lines = good[-keep_events:]
                trimmed = len(good) - keep_events
            else:
                kept_lines, trimmed = list(good), 0
        print(f"prune: {'APPLY' if apply else 'DRY RUN'}; "
              f"older-than={days}d, keep-events="
              f"{keep_events if keep_events is not None else 'all'}")
        print(f"prune: old lock asides: {len(asides)}")
        print(f"prune: old sessions: {len(old_sessions)}")
        print(f"prune: events to trim: {trimmed}")
        if apply:
            for path in asides:
                discard_dir(path)
            for sid in old_sessions:
                board["sessions"].pop(sid, None)
            if changed or old_sessions or _corrupt:
                save_board(state, board)
            if events_path.exists() and keep_events is not None and trimmed:
                tmp = events_path.parent / (
                    f".events.jsonl.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
                with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
                    fh.write("\n".join(kept_lines) + ("\n" if kept_lines else ""))
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, events_path)
            append_event(state, "prune", asides=len(asides),
                         sessions=len(old_sessions), events_trimmed=trimmed)
    if not apply:
        print("prune: dry run only; pass --apply to perform. No daemon is used.")
    return 0


def cmd_doctor(args) -> int:
    """Read-only health report. Never writes repo or coordination state."""
    info = repo_info()
    top = info.top
    results = []

    def check(label, ok, detail=""):
        ok = bool(ok)
        results.append(ok)
        print(f"doctor: {'OK  ' if ok else 'FAIL'}: {label}"
              + (f" -- {detail}" if detail else ""))

    print(f"doctor: repo: {top}")
    hooks_dir = top / "scripts" / "githooks"
    expected = str(hooks_dir.resolve())
    probe = subprocess.run(
        ["git", "config", "--local", "--get", "core.hooksPath"],
        cwd=str(top), capture_output=True, text=True, timeout=30)
    local = probe.stdout.strip() if probe.returncode == 0 else ""
    check("core.hooksPath (local) is the absolute clone path",
          local == expected, f"local={local or '(unset)'}, expected={expected}")
    if local != expected:
        print("doctor: hint: re-run `python scripts/install_hooks.py` "
              "(core.hooksPath is absolute and per-clone; it goes stale "
              "after a move/rename).")

    for name in ("pre-commit", "pre-push"):
        hook = hooks_dir / name
        ok = hook.is_file()
        check(f"hook {name} exists", ok, str(hook))
        if ok:
            data = hook.read_bytes()
            check(f"hook {name} is LF-only", b"\r\n" not in data)
            text = data.decode("utf-8", "replace")
            check(f"hook {name} has /bin/sh shebang",
                  text.startswith("#!/bin/sh"))
            check(f"hook {name} references the coordination CLI",
                  all(m in text for m in
                      ("agent_coord.py", "check", "AGENT_COORD_BYPASS")))
            if os.name == "posix":
                check(f"hook {name} is executable", os.access(hook, os.X_OK),
                      "run install_hooks.py to chmod")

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
    check("Python >=3.11 interpreter resolves", chosen is not None,
          f"{' '.join(chosen[0])} -> {chosen[1]}" if chosen else
          "set AGENT_COORD_PYTHON or install Python 3.11+")

    plugin_dir = top / ".opencode" / "plugins" / "agent-coord"
    index, package = plugin_dir / "index.js", plugin_dir / "package.json"
    check("V2 plugin index.js present", index.is_file(), str(index))
    check("V2 plugin package.json present", package.is_file(), str(package))
    if index.is_file():
        text = index.read_text(encoding="utf-8", errors="replace")
        check('plugin uses ctx.tool.hook("execute.before")',
              'ctx.tool.hook("execute.before"' in text)
        check("plugin resolves context.sessionID",
              "sessionID" in text and "sessionIdOf" in text)
        for tool in ("claim_task", "release_task", "board_status", "set_next",
                     "coord_doctor"):
            check(f"plugin registers {tool}", f'"{tool}"' in text)
    if (top / ".opencode" / "plugin").exists():
        print("doctor: note: V1 plugin dir present; the V1 fallback is "
              "UNTESTED (see AGENTS.md). V2 is the supported path.")

    state = state_dir_for(info)
    check("state dir readable (missing = FREE, not created yet)",
          (not state.exists()) or state.is_dir(), str(state))
    board_path = state / "board.json"
    if board_path.exists():
        try:
            json.loads(board_path.read_text(encoding="utf-8"))
            check("board.json parses", True)
        except (OSError, ValueError) as exc:
            check("board.json parses", False, str(exc))
    events_path = state / "events.jsonl"
    check("events.jsonl readable",
          not events_path.exists() or os.access(events_path, os.R_OK))
    owner, abandoned, starting = (read_owner(state, retry_starting=True)
                                  if state.is_dir() else (None, False, False))
    print(f"doctor: lock: {describe_owner(owner) if owner else 'FREE'}")
    if owner and lease_expired(owner):
        print("doctor: WARNING: the owner lease has expired "
              "(stale takeover / steal are allowed).")
    bad = results.count(False)
    print(f"doctor: {len(results) - bad}/{len(results)} checks passed")
    return 1 if bad else 0


def cmd_log(args) -> int:
    info = repo_info()
    state = state_dir_for(info)
    path = state / "events.jsonl"
    if not path.exists():
        print("No coordination events yet.")
        return 0
    tail = max(0, args.tail)
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    lines = lines[-tail:] if tail else []
    if not lines:
        print("No coordination events yet.")
        return 0
    for line in lines:
        try:
            rec = json.loads(line)
        except ValueError:
            print(line)
            continue
        extras = ", ".join(
            f"{k}={v}" for k, v in rec.items()
            if k not in ("ts", "type")
        )
        print(f"{rec.get('ts', '?')}  {rec.get('type', '?'):<16} {extras}")
    return 0


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="agent_coord.py",
        description="Repo-write lock + status board for concurrent "
                    "agent sessions. See AGENTS.md.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_session(p, *, default_generated_hint=False):
        p.add_argument(
            "--session",
            help="explicit session id (default: $AGENT_SESSION); claim "
                 "refuses without one -- use the same id as the plugin "
                 "guard and git hooks",
        )

    def add_owner_kind(p):
        p.add_argument(
            "--owner-kind", choices=OWNER_KINDS, default="cli",
            help="who owns this lease: 'plugin' (OpenCode context.sessionID) "
                 "or 'cli' (default)",
        )

    p = sub.add_parser("status", help="print the coordination board")
    p.add_argument("--json", action="store_true",
                   help="machine-readable board")
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("claim", help="acquire the repo-write lock")
    p.add_argument("--task", help="ROADMAP id, e.g. R-001")
    p.add_argument("--branch", help="branch you will work on "
                                    "(default: current branch)")
    p.add_argument("--note", default="",
                   help="what you will do now (shown as 'doing')")
    p.add_argument("--pid", type=int,
                   help="advisory long-lived owner pid (default: parent "
                        "process; pid is diagnostic, not liveness truth)")
    add_owner_kind(p)
    add_session(p, default_generated_hint=True)
    p.set_defaults(func=cmd_claim)

    p = sub.add_parser("heartbeat", help="refresh your lock heartbeat")
    add_session(p)
    p.set_defaults(func=cmd_heartbeat)

    p = sub.add_parser("release", help="release the repo-write lock")
    add_session(p)
    p.set_defaults(func=cmd_release)

    p = sub.add_parser("next", help="announce your next step on the board")
    p.add_argument("--note", required=True,
                   help="what you will do next, before a big step")
    add_session(p)
    p.set_defaults(func=cmd_next)

    p = sub.add_parser("steal",
                       help="take over an expired lease (15m past heartbeat); "
                            "pid is diagnostic only; always logged")
    p.add_argument("--reason", required=True,
                   help="why the previous owner is considered gone")
    p.add_argument("--task", help="ROADMAP id for the new claim")
    p.add_argument("--branch", help="branch you will work on")
    p.add_argument("--note", default="", help="what you will do now")
    p.add_argument("--pid", type=int,
                   help="advisory long-lived owner pid (diagnostic)")
    add_owner_kind(p)
    add_session(p)
    p.set_defaults(func=cmd_steal)

    p = sub.add_parser("check",
                       help="exit 0 iff this session holds the lock "
                            "(used by git hooks and the opencode plugin)")
    p.add_argument("--quiet", action="store_true",
                   help="print nothing on success")
    p.add_argument("--strict", action="store_true",
                   help="deprecated no-op: a branch mismatch already blocks "
                        "by default; use --allow-branch-mismatch (owner only) "
                        "to pass with a warning")
    p.add_argument("--renew", action="store_true",
                   help="on a fully successful owner check, renew the lease "
                        "(used by git hooks; plain check never renews)")
    p.add_argument("--allow-branch-mismatch", action="store_true",
                   help="owner-only override: warn instead of blocking on a "
                        "branch mismatch (worktree still blocks); audited on "
                        "renewal")
    add_session(p)
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("bypass",
                       help="audited, owner-gated bypass used by git hooks "
                            "when AGENT_COORD_BYPASS is set")
    p.add_argument("--reason", default="",
                   help="why you are bypassing (recorded in events.jsonl)")
    p.add_argument("--emergency", action="store_true",
                   help="owner-only emergency acknowledgement: still requires "
                        "holding the lease, plus a non-empty --reason; "
                        "always logged (no non-owner path exists)")
    add_session(p)
    p.set_defaults(func=cmd_bypass)

    p = sub.add_parser("log", help="print recent coordination events")
    p.add_argument("--tail", type=int, default=20,
                   help="number of events to show (default 20; 0 = none)")
    p.set_defaults(func=cmd_log)

    for name in ("prune", "gc"):
        p = sub.add_parser(name, help="prune old state (dry-run by default)")
        p.add_argument("--older-than", type=int, default=30,
                       help="age in days for old sessions/asides (default 30)")
        p.add_argument("--keep-events", type=int, default=None,
                       help="truncate events.jsonl to the last N records")
        p.add_argument("--apply", action="store_true",
                       help="actually delete (default is a dry run)")
        p.set_defaults(func=cmd_prune)

    p = sub.add_parser("doctor",
                       help="read-only health check of hooks, interpreter, "
                            "plugin and coordination state")
    p.set_defaults(func=cmd_doctor)
    return parser


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except CoordError as exc:
        print(f"agent-coord: error: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"agent-coord: error: {exc}", file=sys.stderr)
        return 1
    except Exception:
        if os.environ.get("AGENT_COORD_DEBUG"):
            raise
        import traceback

        traceback.print_exc()
        print("agent-coord: unexpected internal error (rerun with "
              "AGENT_COORD_DEBUG=1 for a traceback)", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
