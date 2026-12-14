# Roadmap

Durable, PR-reviewed record of roadmap items and their state. Live
ownership is *not* here — run `board_status` (plugin tool) or
`python scripts/agent_coord.py status` to see who currently holds
the repo-write lock and which ROADMAP ids are claimed right now.

How to use this file (see `AGENTS.md`):

- Claim work with its id: `claim_task(task="R-001", ...)`.
- Update your item's **Status** in the PR that lands the work
  (`Planned` → `In progress` → `Done`), then release the lock.
- Add new items as the next `R-<n>` row; keep ids stable.

| ID | Item | Status |
| --- | --- | --- |
| R-001 | Agent coordination: single repo-write lease (`owner_kind` + expiry), status board, git hooks, OpenCode plugin (`scripts/agent_coord.py`, `scripts/githooks/`, `.opencode/plugins/agent-coord/`) | Done |

Reference-existence tests pin the protocol's shape — one CLI script, one
plugin, two hooks, `AGENTS.md`, this file and CI text; no server, database
or network. The F1–F14 failure-point fixes (session leases, explicit
identity, owner-gated bypass, board invariants, doctor/prune, strict
guard, POSIX CI) landed with this row.
