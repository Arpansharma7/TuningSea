# AGENTS.md — working in this repo with multiple agent sessions

Several OpenCode sessions may be open on this clone at once. To keep
them from writing over each other there is **one repo-wide write
lock**, a status board, and an append-only event log:

- Lock tool: `scripts/agent_coord.py` (stdlib-only Python 3.11+)
- Git hooks: `scripts/githooks/pre-commit`, `scripts/githooks/pre-push`
- OpenCode plugin: `.opencode/plugins/agent-coord/` (tools
  `claim_task`, `release_task`, `board_status`, `set_next`,
  `coord_doctor` plus a guard hook on mutating tools)
- Durable task list: `docs/ROADMAP.md` (live claims are on the board)

Product rules still live in `README.md` (the "For developers"
section) and `docs/DESIGN.md` / `docs/TECHNICAL_DEBT.md` — read them.
Nothing here overrides them: frontend is the spec, run the four
gates before committing, never expose tokens to the renderer.

## One-time setup (per clone)

```powershell
python scripts/install_hooks.py   # from the repo root
```

This sets `core.hooksPath` (local scope) to the **absolute** path
`<repo>/scripts/githooks` for this clone only, so re-run it after moving
or renaming the checkout. Verify any time with
`python scripts/install_hooks.py --doctor` (`--check` only verifies
hooksPath). The OpenCode plugin loads automatically from
`.opencode/plugins/agent-coord/` (current OpenCode V2 location; the
V1 hook name `tool.execute.before` is `ctx.tool.hook("execute.before")`
in V2 — see the plugin header). Python 3 must be runnable as
`python`/`python3` (or set `AGENT_COORD_PYTHON`).

## Session protocol

1. **Start.** Call `board_status` (plugin tool) or
   `python scripts/agent_coord.py status`. If you intend to write,
   call `claim_task(task="R-0xx", branch="<your branch>",
   note="what I will do next")` (CLI equivalent:
   `claim --session <id> --owner-kind cli|plugin --task R-0xx --branch
   <branch> --note "..." [--pid <long-lived-pid>]`). If it refuses, it
   names the current owner — do read-only work, or coordinate; do not
   work around it.
2. **Read-only work needs no lock**: reading, searching, `git status`/
   `log`/`diff`, design discussion, questions. The plugin and hooks
   only gate writes and git commit/push.
3. **Write only while holding the lock.** You are the only session
   editing files, staging, committing, or pushing. The plugin
   blocks mutating tools (`edit`/`write`/`patch`, mutating `bash`
   such as `git commit`/`push`/`merge`/`rebase`/`reset`) for
   non-holders, and the git hooks refuse commit/push for anyone
   else — including from a plain terminal without the lock.
4. **Before big steps**, call `set_next(note="...")` (CLI: `next
   --note "..."`) so other sessions can see what is coming.
5. **Heartbeat** keeps your claim fresh. The plugin heartbeats
   automatically while your session is active (throttled to ~1/min,
   and on writes). Git hooks renew on each successful owner commit/push
   via `check --renew`. In a terminal run
   `python scripts/agent_coord.py heartbeat` for long non-committing work.
6. **End.** Update your task's row in `docs/ROADMAP.md` **via the
   PR** (that update is part of the change you are landing), then
   `release_task` (CLI: `release`). Close the session only after
   releasing — see "Stale locks" for why.

Subagents: delegate **read-only** exploration to them. A subagent
runs under a different session id, so it does not inherit your lock
and its writes will be blocked on purpose. Do writing in the
claiming session itself.

## Terminal / CLI equivalents

Session identity is explicit and shared by every layer: `--session <id>`
or `$AGENT_SESSION` (PowerShell: `$env:AGENT_SESSION="id"`). The plugin
uses OpenCode's per-event `context.sessionID` and passes it explicitly;
it never mutates a server-global env var. `claim` **refuses** without an
explicit session instead of generating an id no other layer could use.
Record `--owner-kind cli|plugin` with every claim; `--pid` is advisory
diagnostic evidence only.

| Plugin tool | CLI |
| --- | --- |
| `board_status` | `python scripts/agent_coord.py status` |
| `claim_task` | `python scripts/agent_coord.py claim --session <id> --owner-kind cli\|plugin --task R-0xx --branch <b> --note "..."` |
| `set_next` | `python scripts/agent_coord.py next --session <id> --note "..."` |
| `release_task` | `python scripts/agent_coord.py release --session <id>` |
| `coord_doctor` | `python scripts/agent_coord.py doctor` |
| (automatic) | `python scripts/agent_coord.py heartbeat --session <id>` |
| — | `python scripts/agent_coord.py log` (recent events) |
| — | `python scripts/agent_coord.py prune [--older-than DAYS] [--keep-events N] [--apply]` (alias `gc`; dry-run by default) |

## Leases, stale locks and `steal`

`lock/owner.json` is a **session-scoped lease**, not a process handle. It
records `session`, `owner_kind` (`cli`/`plugin`), an advisory `pid`, and
`lease_expires` (15 minutes past the last heartbeat; `heartbeat`/`next`,
a successful hook `check --renew`, and an owner bypass renew it). Plain
`check` and `status` never renew the lease (status may persist board
repair only, never lease/heartbeat). A lock is stale exactly when the
**lease has expired** —
legacy owners without `lease_expires` fall back to heartbeat age. Then
the next `claim` takes over automatically (logged as `stale-takeover`),
or the new owner may run `steal --reason "..."` explicitly (always
logged with the reason and previous owner). While the lease is live,
`steal`/takeover are refused.

The `pid` is diagnostic evidence only, never the source of truth: a
plugin claim records the shared OpenCode server pid, so "server alive"
must not keep a dead session's lease alive, and an access-denied pid
check is reported as `unknown`, not proof of life. Ownership is decided
by session id + lease expiry. Release before closing a session when you
can; otherwise the lease expiry is the fallback.

## Escape hatch (owner-gated, audited)

`AGENT_COORD_BYPASS=1` makes the **git hooks** ask `agent_coord.py bypass`
(hooks pass `--session "${AGENT_SESSION}"` and `--reason
"${AGENT_COORD_BYPASS_REASON:-}"` — no default reason — and propagate the
CLI decision, fail closed). The CLI allows it **only** if that session
holds the lease; every denial (non-owner, missing session logged as
`(missing)`, or emergency without a reason) is logged as `bypass-denied`.
`--emergency` (`AGENT_COORD_BYPASS_EMERGENCY=1`) is an owner
acknowledgement that still requires holding the lease **and** a non-empty
reason; it grants a non-owner nothing. An owner bypass renews the lease.
Agent sessions must never use either form to write around the lock. The
plugin guard does not honour these variables and classifies invoking
`bypass` from bash as mutating. Env vars are auditable policy, not
cryptographic access control — review `bypass` events in `events.jsonl`.

## How it works / limits

- State: `<git common dir>/agent-coord/` — shared by all worktrees
  of this clone, invisible to `git status`. Holding the lock is a
  `mkdir` (atomic); `owner.json` is the commit point, `board.json` is a
  derived cache reconciled from owner truth on every path (exactly the
  current owner has `holds_lock=true`; `claimed_task_ids` derive from
  the lease owner only), and `events.jsonl` is the audit log. A corrupt
  or partially updated `board.json` is repaired from `owner.json`; a
  lock directory left by a crash mid-claim is taken over as abandoned.
- `check` (hooks/plugin) treats branch/worktree as identity context: a
  worktree mismatch always blocks; a branch mismatch blocks by default
  (`--strict` is a deprecated no-op). The owner-only override is
  `--allow-branch-mismatch` (hooks: `AGENT_COORD_ALLOW_BRANCH_MISMATCH=1`
  for that one invocation only) — it warns, is audited in the renewal
  event, and never overrides a worktree mismatch; the plugin has no env
  override. The task id never gates. Plain `check`/`status` never renew;
  hooks use `check --renew` so only a fully successful owner check renews.
- The plugin guard parses bash by shell segments: known mutating git
  commands, redirections, file commands and package managers are gated,
  and an `agent_coord.py` substring never downgrades a compound chain —
  only a single pure read-only/self coordination invocation is allowed
  pre-claim (privileged ops such as `steal`/`bypass`/`prune` and
  `check --renew` are mutating). Strict classification is always on —
  there is no environment opt-out — so arbitrary script runners
  (`python foo.py`, `npm run ...`) and unrecognized tools require the
  lock. Read-only git commands that merely name paths like `foo.py` /
  `scripts/agent_coord.py` (`git diff -- foo.py`) or use `git merge-base`
  are not classified mutating (pinned by plugin tests; `git merge-file`
  and `git merge-tree` stay gated). Residual: shell is
  Turing-complete (`eval`, `$()`, native binaries, network side
  effects), so this is defence-in-depth, not proof — the git hooks
  remain the backstop for commit/push.
- No auto-release on session end: live testing showed
  end-of-session-style events firing spuriously (fresh claims by
  three different sessions were instantly released), so release
  is explicit and lease expiry is the fallback.
- State stays bounded: `prune`/`gc` (dry-run default, `--apply` to
  delete; never touches a live `lock/`) removes old sessions/asides and
  can truncate events. No daemon or server is used — run it manually.
  `doctor` (CLI) and `coord_doctor` (plugin) report health read-only:
  `core.hooksPath`, hook files/LF/exec bit, resolved Python ≥3.11,
  plugin location/capabilities, and lock/state readability.
- Coordination tests:
  `python -m unittest discover -s scripts/tests -v` and
  `node --test scripts/tests/agent_coord_plugin.test.mjs`
  (both run in CI on `windows-latest` and `ubuntu-latest`; POSIX hooks
  keep LF endings via `.gitattributes` and their executable bit via the
  committed tree mode `100755`, which CI checks with `git ls-files -s`
  before running the installer).
  The plugin's V1 `server()` fallback is **UNTESTED** — V2 is the
  supported, tested path.

## Rules in one breath

Board first, claim before writing, announce next steps, update
`docs/ROADMAP.md` in your PR, release when done. Read-only needs
no lock. Never use the bypass or `steal` to jump a live queue.
