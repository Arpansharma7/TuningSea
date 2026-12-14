# TuningSea Studio — read this first

You are in the TuningSea Studio repo. This file is the entry point for any
agent or human opening the repo cold; `docs/ROADMAP.md` is the task list and
`docs/ARCHITECTURE.md` is the as-built reference.

## What TuningSea Studio is

TuningSea Studio is a local-first Windows desktop app that lets
non-technical users fine-tune LLMs with LoRA/QLoRA on their own machine.
It offers a step-by-step Guided path and an Advanced path over one shared
backend, with machine-aware presets chosen from measured hardware. Nothing
leaves the computer except model/runtime downloads the user consents to.

## Architecture map

```text
Renderer            app/ui/ classic scripts, CSP connect-src 'none', no token, no fetch
  -> preload        app/preload.cjs named helpers only (no generic request path)
  -> Electron main  app/main.cjs: route allowlist + per-route query rules + trusted
                    sender; per-launch token in memory only; safeStorage HF token
  -> FastAPI        app/ts_backend/app.py routes under /v1/system/ on 127.0.0.1
  -> services       feature packages -> SQLite (schema v5) + user/app files
Heavy work          training, inference, merged export run in subprocess runners
                    (secret-free env, trust_remote_code=False)
Engine              LlamaFactory pinned by git commit (app/pyproject.toml, app/uv.lock),
                    checked out outside this repo, never edited
```

| Folder | What lives there | What must not go there |
|---|---|---|
| `app/ui/` | Renderer: `app/ui/index.html`, classic scripts, `app/ui/styles.css`, vendored fonts in `app/ui/assets/fonts/`, all copy in `app/ui/strings.js` | ES modules, tokens/secrets, remote fonts, CSS at or above the additions banner |
| `app/ts_backend/` | FastAPI transport (`app/ts_backend/app.py`) + services (`system`, `datasets`, `models`, `training`, `evaluation`, `exports`, `history`, `projects`, `storage`, `security`, `observability`); tier numbers only in `app/ts_backend/config/machine_sense.json` | UI copy, hard-coded tier/benchmark numbers, dataset text in DB or logs, heavy imports on the request path |
| `app/main.cjs`, `app/preload.cjs`, `app/forge.config.cjs` | Electron main (allowlist, token, lifecycle), named preload helpers, packaging (fails loudly without `app/runtime/`) | Token or generic request helpers exposed to the renderer |
| `app/tests/` | Node (`app/tests/backend.test.cjs`), Python (`app/tests/python/`), Electron e2e (`app/tests/e2e/`) | Real user data (temp dirs only); generated output belongs in ignored `app/out/` |
| `app/scripts/` | Build/measure/bench/guard scripts with CLI-arg numbers only | Hard-coded benchmark counts or machine-specific paths |
| `docs/` | One home per fact (map below); screenshots under `docs/screenshots/` | Duplicated truth, second task lists, stale handoff notes |
| `.github/` | CI workflows (`.github/workflows/ci.yml`, `.github/workflows/nightly.yml`, `.github/workflows/roadmap-guard.yml`) + `.github/pull_request_template.md` | Secrets |
| repo root | `AGENTS.md`, `CLAUDE.md`, `README.md`, `LICENSE`, `app/`, `docs/` | Application source outside `app/`; generated `app/.venv/`, `app/node_modules/`, `app/runtime/`, `app/out/` (all git-ignored) |

Docs map — one source of truth per fact: this file (rules/commands),
`docs/ARCHITECTURE.md` (as built), `docs/DESIGN.md` (decisions/history),
`docs/ROADMAP.md` (tasks + current state), `docs/TECHNICAL_DEBT.md` (debt
register TD-xx), `docs/UI_SPEC.md` (frontend spec), `docs/UI_AUDIT.md`
(Phase-0 audit). If a fact changes, edit its home only.

## Product rules (never change)

- The frontend is the spec: backend adapts to the screens, never the reverse.
- Unbuilt stays visible and honest: sample data marked **Sample** (via
  `h.sampleBadge()` in `app/ui/helpers.js`), unbuilt actions disabled and
  labelled **Coming soon**. No fake data, no fake success, no random numbers.
- No error codes, exception names, or internal IDs are ever shown to users.
- The launch token and HF token never reach the renderer or preload.
- CSP in `app/ui/index.html` and the `app/main.cjs` session header stay in
  sync and test-equal; `connect-src 'none'` stands.
- Every backend-derived string rendered to the DOM goes through `h.esc()`.
- No dataset text in logs, diagnostics bundles, or the DB beyond the one
  documented pre-v5 backup inheritance (TD-19): metadata and redacted
  progress only.
- Guided never hides navigation; no nav item is ever hidden.
- No Start button on a red computer verdict.

## Engineering rules

- Classic scripts only in `app/ui/` (no ES modules, no bundler; load order is
  `app/ui/index.html`). Communication only via `app/ui/api.js` -> preload.
- `app/ui/styles.css` lines 1-245 are frozen (the original 56aaa9e prefix).
  New CSS is append-only in numbered sections after the additions banner.
- Every new route needs, in one change: handler + service, an allowlist entry
  and query rule in `app/main.cjs`, a named preload helper in
  `app/preload.cjs`, an `app/ui/api.js` function, and Python + Node tests.
  Main-only endpoints (shutdown, HF-token push) stay out of the allowlist and
  follow the existing direct-fetch pattern in `app/main.cjs`.
- One source of truth per fact (schema version in
  `app/ts_backend/storage/db.py`; tier thresholds in
  `app/ts_backend/config/machine_sense.json`; copy in `app/ui/strings.js`).
- Failing test first for behaviour changes; reference expressible contracts
  by stable `CTL-*` IDs in test names (`test_CTL_...`).
- User-visible copy lives in `app/ui/strings.js` only; the Simple section is
  jargon-scanned by tests (say "examples", not "dataset").
- LlamaFactory is pinned by git commit in `app/pyproject.toml`/`app/uv.lock`
  and shipped unmodified; never edit the pinned checkout, never vendor it in.
- Pin the heavy runtime from `app/ts_backend/config/runtime_manifest.json`
  (sha256-pinned, generated by `app/scripts/update_runtime_manifest.py`);
  `transformers` stays at 5.15.1 (see `docs/DESIGN.md` decisions).

## Commands (verified 2026-12-14 on `main` at 0a6d24c plus this branch)

Setup once, from `app/` (Node 22+, `uv`; verified interpreter CPython 3.13.15):

```powershell
cd app
uv sync --locked --python 3.13.15
npm ci
npm start
```

Gates — run all of them before committing; paste real output in the PR:

```powershell
npm run check          # node --check on Electron + every app/ui/*.js (hand-listed in app/package.json; keep the list complete)
npm run lint:python    # ruff over ts_backend + tests/python
npm run test:python    # pytest non-slow (includes the AGENTS.md guardrail test)
npm run test:node      # real backend over HTTP; cold dev import can take ~30 s
npm run e2e:dev        # clickable flows in dev Electron, temp app-data only
npm run e2e:packaged   # same against the packaged build; build the installer first
```

Build the installer (needed before `npm run e2e:packaged`):

```powershell
powershell -ExecutionPolicy Bypass -File scripts/build_runtime.ps1
npm run make
```

`npm run e2e:packaged:slow` (real 2-step training) is nightly-only
(`.github/workflows/nightly.yml`), never a PR gate. Dev run for humans is
`npm start`; `npm run e2e:dev` exercises the same dev Electron.

## Working agreement

- ONE writer per repo at a time. Parallel work uses separate git worktrees
  on separate branches; check `git status` and `git worktree list` first —
  concurrent sessions happen and uncommitted work is someone's.
- Never force-push, never `reset --hard`, never delete branches or
  worktrees without the owner. Never merge to `main` — the owner merges.
- Small logical commits; keep refactors separate from behaviour changes.
- Report "verified" vs "not verified" with the actual command output.
  Never invent numbers: benchmarks and resume claims stay unverified until
  measured on the stated machine (see `app/scripts/bench_mistral_qlora.py`,
  which takes every count from CLI args).

## Session protocol

- Start: read this file, then `docs/ROADMAP.md` (Current state block first),
  then `git status` in your worktree. Confirm which branch is the truth.
- End: update `docs/ROADMAP.md` (item statuses + Current state block) and
  commit it in the same session. A PR that changes `app/` must touch
  `docs/ROADMAP.md` or declare "no roadmap change" (enforced by
  `.github/workflows/roadmap-guard.yml` via
  `app/scripts/check_pr_roadmap.py`).
