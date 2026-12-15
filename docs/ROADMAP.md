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
or network. The F1–F14 fixes landed in `06fb531`; the remaining acceptance
gaps (no strict opt-out, owner-only emergency bypass, `check --renew` on
the hook path, branch mismatch blocks, POSIX CI proof) closed in
`6a7da4b`, integrated onto `origin/feat/new-project` and hardened during
integration verification (classifier read-only-git false positives,
heartbeat retry/membership, missing-session hook test assertion). The
`verify-coordination` matrix is green on both `windows-latest` and
`ubuntu-latest` (run 49602051515, on `de81cc3`; this docs-only row update
is the final commit). R-001 is therefore Done.
