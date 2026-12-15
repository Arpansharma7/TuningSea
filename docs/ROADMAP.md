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
| R-001 | Agent coordination: single repo-write lease (`owner_kind` + expiry), status board, git hooks, OpenCode plugin (`scripts/agent_coord.py`, `scripts/githooks/`, `.opencode/plugins/agent-coord/`) | In progress |

Reference-existence tests pin the protocol's shape — one CLI script, one
plugin, two hooks, `AGENTS.md`, this file and CI text; no server, database
or network. The F1–F14 fixes landed in `06fb531`; closing the remaining
acceptance gaps (no strict opt-out, owner-only emergency bypass,
`check --renew` on the hook path, branch mismatch blocks, POSIX CI proof)
is in progress here and is **not** complete until the `verify-coordination`
matrix is green on both `windows-latest` and `ubuntu-latest` (owner must
land/rebase the commit first — G6 pre-push hygiene).
