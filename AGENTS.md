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
   and on writes). In a terminal run
   `python scripts/agent_coord.py heartbeat`.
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
`lease_expires` (15 minutes past the last heartbeat; `heartbeat`/`next`
renew it). A lock is stale exactly when the **lease has expired** —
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
(hooks pass `--session "${AGENT_SESSION}"` and `--reason`, and propagate
the CLI decision — fail closed). The CLI allows it **only** if that
session holds the lease; a non-owner is refused and logged as
`bypass-denied`. The documented repo-owner emergency override is
`AGENT_COORD_BYPASS=1 AGENT_COORD_BYPASS_EMERGENCY=1` **with** a
non-empty `AGENT_COORD_BYPASS_REASON`; always logged (`emergency=true`).
Agent sessions must never use either form to write. The plugin guard
does not honour these variables. Env vars are auditable policy, not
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
- `check` (hooks/plugin) treats branch/worktree as advisory identity
  context: a **worktree** mismatch always blocks, a **branch** mismatch
  warns by default and blocks with `--strict`; the task id never gates.
- The plugin guard parses bash by shell segments: known mutating git
  commands, redirections, file commands and package managers are gated,
  and an `agent_coord.py` substring never downgrades a compound chain —
  only a single pure coordination invocation is allowed pre-claim. In
  strict mode (default; opt out with `AGENT_COORD_STRICT=0` for trusted
  automation) arbitrary script runners (`python foo.py`, `npm run ...`)
  and unrecognized tools require the lock. Residual: shell is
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
  must keep their executable bit and LF endings via `.gitattributes`).
  The plugin's V1 `server()` fallback is **UNTESTED** — V2 is the
  supported, tested path.

## Rules in one breath

Board first, claim before writing, announce next steps, update
`docs/ROADMAP.md` in your PR, release when done. Read-only needs
no lock. Never use the bypass or `steal` to jump a live queue.
