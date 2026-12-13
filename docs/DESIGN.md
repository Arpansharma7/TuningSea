# TuningSea Desktop — Design (Phase 0)

> **[Repo status — updated after Slice 0 + repo cleanup]** Phase-0 sections below (notably §0
> and §7) describe the repository **as found in Phase 0** and are kept verbatim as history.
> Where they mention the old layout, the current state is:
>
> - The desktop app lives in `app/` (was `DESKTOP_APPLICATION/`); `docs/` and `.gitignore` are
>   at the repo root — commit `b040a13`.
> - **One UI source of truth: `app/ui/`** (HTML, JS, CSS). The TuningSea design shell (screens,
>   sidebar, routing) was **merged** with the Slice-0 walking skeleton; the mock `WEB/` frontend,
>   `slice0/` and the `sync-ui.cjs` build step were removed, and the unbuilt screens stay in the
>   markup but hidden per §1 — **frontend-merge commit `2598562`**. The original mock UI
>   (root web prototype, superseded by the merged shell) is **commit `eb9fd0f`**.
>   `WEB/index.html` no longer exists; there is no browser preview.
> - Python dependencies are pinned + locked in `app/pyproject.toml` + committed `app/uv.lock`
>   (LlamaFactory pinned by git commit `1dd33bae0f560f05549a9fd9a9492348ee2589a6`, never a
>   version string); venv via `uv sync --locked --python 3.13.15` → `app/.venv` — commit
>   `3bec1b2`. The interim root `.venv-lf` was verified against it, then deleted.
> - Exactly one README, at the repo root — commit `2a392d5`. The LlamaFactory checkout sits
>   outside this repo at `D:\07_development\third_party\LlamaFactory` (clean at the pinned commit).
> - The `TS_CAPTURE_PATH` screenshot instrumentation was removed from `app/main.cjs`; captures
>   come from test tooling, not app source.
> - **Slice status (§8): Slices 0–7 ✅ done; Slice 8 (installer hardening /
>   clean-machine proof) partial on `feat/restore-original-frontend`.** Slice 1
>   landed as `ce003f8` → `fa04e08` → `80e7db1` → `8a4fa77`; Slices 2–6 (data,
>   goal+model, train, compare, use & export) followed on the same line, and
>   Slice 7 (history & privacy-safe diagnostics, derived projects — no new
>   schema) landed with the 2026-12-09 audit/hardening change set (see
>   “Current status & as-built summary” below). Slice 8 has repeated installer rebuilds + packaged
>   checks on the dev machine; clean-machine/VM proof and code signing remain
>   open. Tier thresholds stay **unverified**
>   (`unverified: true` in `app/ts_backend/config/machine_sense.json`, shown as
>   "Estimates unverified" in the UI) until more measured runs confirm them (§10);
>   one measured 0.5B run is recorded in that config without flipping the flag.
> - **Next slice order (historical Phase-0 note, superseded):** the
>   **packaging/bundling spike was planned FIRST** (§7) because a packaged app
>   needing a separately installed Python is a blocker for non-technical
>   users. In the event, the spike decision below was implemented and Slices
>   2–7 proceeded on top of it; clean-machine proof is tracked under Slice 8
>   (see “Current status” Slice 8 checklist below).
> - **Screens: the original design screens (Projects, Data, Models, Runs, Evaluation,
>   Library) and their CSS are still in git**, restored on
>   `feat/restore-original-frontend` (`4c81568` original markup/CSS/fonts, then split
>   into per-feature modules). All nav items are visible; Guided is the step-by-step
>   path and also reachable from Projects. The Projects list is real derived
>   run history (Slice 7; decision (5) in “Current status” below); the old
>   sample project rows are gone (`sample-data.js` plumbing remains loaded
>   but unused — TD-05).
> - Repo organization pass: legacy pre-cleanup generations live **outside** the repo at
>   `D:\07_development\TuningSea-archive\` (every file also recoverable from git history);
>   `.gitignore` covers caches/`archive/`; Settings is wired end-to-end (preload → IPC
>   allowlist in main → `PUT /v1/system/settings`); Forge packaging ships `ts_backend/`
>   as an `extraResource` next to the asar (the clean-machine Python bundling is the
>   spike above, §7/§8).
> - **Packaging spike decision (implemented):** the installer bundles embeddable
>   CPython 3.13.15 + light locked deps (fastapi/uvicorn/psutil/openpyxl and their
>   locked transitive closure, exported from `uv.lock`) + the LlamaFactory
>   package itself (~2 MB pure Python, pinned commit in `uv.lock`); everything heavy
>   (torch trio per detected driver, bitsandbytes, transformers/peft/trl/datasets/
>   accelerate and their closure — manifest generated from `uv.lock`/indexes by
>   `app/scripts/update_runtime_manifest.py`, sha256-pinned) downloads on first use
>   into `%LOCALAPPDATA%\TuningSea\runtime`, resumable, with size consent before any
>   network use. The runtime survives app updates (marker keyed by sha256: only a
>   changed wheel re-downloads). **Offline variant (described, NOT built):** the same
>   wheels inside the setup — estimated ~3.0 GB (CUDA) / ~0.4 GB (CPU) setup size.
>   Clean-machine/VM verification is still open (no Sandbox/VM on the dev machine).

Status: **proposal for review (Phase 0 — historical; implementation proceeded
per the slice plan in §8; see “Current status” below)**. Phase 0 was
investigation + plan only; no product code had been written at that point.
Everything labelled **[verified]** was run on this machine with the command shown;
**[read]** means read from the checked-out source; **[inferred]** means reasoned, not executed.
Stop-and-wait: implementation begins only after approval of this document and answers to the
open questions in §11.

---

## Current status & as-built summary (2026-12-09)

> This section merges the former `ARCHITECTURE.md`, `CODEBASE_AUDIT.md`,
> `CONTRIBUTING.md` and `docs/adr/0001–0006` (deleted in the same change set).
> The one debt list is `docs/TECHNICAL_DEBT.md`. The frontend is the spec:
> every original screen/option stays visible until its backend exists and is
> connected; mocks stay marked **Sample**, unbuilt actions stay disabled
> **Coming soon**, and no fake success or random numbers are rendered.

### Screen status (proof = file + test)

| Screen | Real (backend-connected) | Sample (marked, not connected) | Coming soon (visible, disabled) | Proof |
|---|---|---|---|---|
| Guided: computer | Hardware verdict, technical details, runtime install panel | — | GPU usage/temperature are not on this step | `guided.js`, `machine.js`; `test_machine_sense.py`, Node slice-1 HTTP test |
| Guided: data | Import/example/template, summary, split rule | Datasets table added on Data screen (below) | — | `data.js`; `test_import_data.py` |
| Guided: goal | Recommendation, model download (consent/progress/cancel) | Goal-option cards set local state only (no backend effect yet) | — | `models.js`; `test_models.py` |
| Guided: train | Start (gated), progress/ETA, pause/resume, battery note | Pipeline step labels are inferred, not backend stages | — | `training.js`; `test_training.py` |
| Guided: try | Ask base-vs-tuned against newest completed run | — | — | `evaluation.js`; `test_evaluation.py` (Slice 5 REAL*) |
| Guided: save | Saved path/size, adapter export + status | — | GGUF/Ollama/Local API formats (Library card) | `library.js`; `test_exports.py` (Slice 6 REAL) |
| Projects | Next-step + machine cards, **real projects** (create/rename/archive/delete, detail), runs history + detail, diagnostics save | — | — | `screens.js`, `projects.js`, `history.js`; `test_projects.py`, `test_projects_binding.py`, `test_projects_migration.py`, dev e2e projects scenario |
| Data | Dropzone/path import, example, template, real summary/preview | **Datasets table** (`sampleBadge`) — saved-datasets list backend does not exist yet (TD-11) | — | `data.js`; `test_import_data.py` |
| Models | Catalog, fit estimate, quantization select (download param), download panel | — | — | `models.js`; `test_models.py` |
| Runs | Start form (model/dataset/tier/quant selects), current job, loss chart, log, pause/stop/resume | Loss caption now conditional on trend | **GPU usage, GPU temperature** rows | `training.js`; `test_training.py` |
| Evaluation | Ask both models, **Run test** (= validation scoring), validation + held-out score cards | — | — | `evaluation.js`; `test_evaluation.py` (Slice 5 REAL*) |
| Library | Saved versions, tuned-only chat, adapter + merged export, cancel | — | **GGUF, Ollama, Local API** format buttons | `library.js`; `test_exports.py` (Slice 6 REAL/REAL*) |
| Settings | Mode switch, HF token save (when a gated model exists), storage location, **storage sizes per category + open-folder + guarded deletes (model/run/export) + move-data**, keep-last-checkpoint choice, machine card | — | **Privacy toggles ×4** (local-only, telemetry, recovery points, temperature) | `settings.js`, `storage_ops.py`; `test_storage_ops.py`, Node storage HTTP test, `storage_screenshots.cjs` |

Rendered **Sample**: only the Data datasets table (badged). Rendered **Coming
soon**: GGUF/Ollama/Local API, GPU usage/temperature, privacy toggles ×4.
`Math.random`: none anywhere in `app/ui`.

**Slice 5 (Compare) — REAL\*** and **Slice 6 (Use/export) — REAL/REAL\***,
traced UI → preload → main allowlist → routes → services → subprocess/disk.
Accepted deviations (documented, not hidden): inference uses
transformers/peft subprocesses instead of LlamaFactory `ChatModel`; scoring
pass rule is token-F1 (`pass = exact-normalized or F1 ≥ 0.5`, UI-labelled
“Average similarity”) instead of the original JSON-validity rule; automated
tests fake the real-model runner and the LF merged-export subprocess, so
those two real-model paths are code-inspected + packaged-smoke-tested, not
CI-proven. No Slice 5/6 element is sample or stubbed.

**Original-frontend check (`56aaa9e`):** fonts are vendored locally (6 woff2 +
OFL texts, no external URLs; the original used Google Fonts); sidebar is the
original 7 items **plus Guided prepended** (8 visible, none hidden);
Projects home keeps the original page-head, wordmark card (“Tuning Sea”,
byte-identical markup), Next-step and machine cards (now real data); original
`styles.css` lines 1–245 are unchanged (additions only after line 245).
Original-vs-now screenshot matrix (every screen, light+dark, 1440×900 +
1366×768) is committed at `docs/screenshots/restore-original/`; fresh
packaged captures of the current build are refreshed under
`docs/screenshots/` when packaging changes.

### As-built architecture (condensed)

Renderer (sandboxed, CSP `connect-src 'none'`) → preload named helpers →
Electron main (256-bit launch token in memory only, exact route allowlist +
per-route query rules + trusted-sender check, `safeStorage` HF token,
backend lifecycle) → HTTP `127.0.0.1` + Bearer (Host/Origin validated) →
FastAPI transport → feature services → SQLite v5 + filesystem. Training,
inference and merged export run in subprocesses via `runner_env` (secrets
stripped, `trust_remote_code=False`). Persisted run/score/export state
machines use compare-and-swap transitions and boot reconciliation; resume
creates a new run row. Storage split: managed app-data (DB/models/runtime)
vs user `data_directory` (datasets/new runs/exports/diagnostics); legacy
absolute run paths remain valid under both roots. Guided and Advanced share
one backend/API/state; Simple copy lives in `ui/strings.js`. Progress is
polled, not SSE. Decisions (formerly ADRs): (1) main owns token + allowlist;
(2) CAS persisted state machines; (3) split storage roots; (4) subprocess
runners, secret-free env; (5) real projects table (schema v5, 2026-12-14 —
supersedes slice-7 derived projects; see “New project” below), validation-only
best-run; (6) installer bundles light runtime, heavy stack downloads first-use.

### Contract IDs (test traceability)

Key behaviours carry stable IDs; tests reference them by name prefix
(`test_CTL_...`). Coverage is informational only (no threshold) — baseline
2026-12-12: auth 95%, storage 92%, training jobs 62% / presets 81%, exports
69% (`npm run test:coverage`).

| ID | Contract | Primary proof |
|---|---|---|
| CTL-AUTH-01 | Backend requires the per-launch Bearer token (health exempt); empty expected token never matches | `test_CTL_AUTH_01_token_ok`, Node 401 sweep |
| CTL-AUTH-02 | Host must be exactly loopback with matching numeric port | `test_CTL_AUTH_02_host_ok` + Hypothesis |
| CTL-AUTH-03 | Origin/Referer absent or local http(s) only; look-alikes rejected | `test_CTL_AUTH_03_origin_ok` + Hypothesis |
| CTL-IPC-01 | Main allowlist + per-route query rules + trusted sender; shutdown/hf-token main-only | Node source + slice-1 HTTP tests |
| CTL-STORAGE-01 | Schema version single-sourced (health == DB); initialize idempotent | `test_CTL_STORAGE_01_initialize_*` |
| CTL-DATA-01 | Import never touches the original; cleaning accounting (kept+empty+dup+conflict = total); first answer wins | `test_CTL_DATA_01_*` (Hypothesis + import_file) |
| CTL-DATA-02 | Splits partition the cleaned rows deterministically | `test_CTL_DATA_02_*` |
| CTL-TRAIN-01 | Effective tier never exceeds the server-measured tier; measurement failure fails closed | `test_CTL_TRAIN_01_cap_tier_*` |
| CTL-TRAIN-02 | Stop callback sets should_save + should_training_stop + should_epoch_stop | `test_CTL_TRAIN_02_stop_callback_*` |
| CTL-EVAL-01 | Held-out scored exactly once per run+artifact, across metrics and restarts | `test_CTL_EVAL_01_held_out_*` |
| CTL-EVAL-02 | Structure metric: valid JSON + required fields present/correct; extras tolerated | `test_structure_check_*`, `test_score_answers_structure_metric` |
| CTL-EXP-01 | Adapter export idempotent and atomically published | `test_CTL_EXP_01_adapter_export_*` |
| CTL-HIST-01 | Best-run selection uses similarity validation only, never held-out/structure | `test_CTL_HIST_01_*`, `test_best_validation_ignores_structure_*` |
| CTL-GOAL-01 | Every Guided goal maps to a validated preset; unknown goals rejected | `test_goal_presets_*`, `test_start_job_applies_goal_*` |
| CTL-PKG-01 | Packaging fails loudly without a complete 3.13.15 runtime | Node forge-gate test |
| CTL-PROJ-01 | Project create/rename: name rules (trimmed 1–60, safe chars, NFC+casefold unique), goal must be a known Guided goal | `test_CTL_PROJ_01_*` |
| CTL-PROJ-02 | v4→v5 migration: verified pre-v5 `.bak`, one atomic transaction (forced failure leaves working v4 + backup intact), one project per stem backfilled | `test_CTL_PROJ_02_*` |
| CTL-PROJ-03 | Project delete: preview sizes, list-only vs files exactly as previewed, active/tampered refusals, partial-failure keeps unremoved rows | `test_CTL_PROJ_03_*` |
| CTL-PROJ-04 | Binding: runs/exports stamp the active (or explicit) project, resume inherits, dataset mismatch refused at start, import auto-create/conflict rules | `test_CTL_PROJ_04_*`, `test_A1_*`, `test_A2_*` |
| CTL-PROJ-05 | Archive/unarchive + `active_project_id` setting (archived/deleted active clears; archived cannot be activated) | `test_CTL_PROJ_05_*` |
| CTL-PROJ-06 | Diagnostics bundles carry project **counts only** — names/goals never appear | `test_CTL_PROJ_06_*` |
| CTL-STORAGE-02 | DB newer than SCHEMA_VERSION refuses to open and is never written | `test_CTL_STORAGE_02_*` |
| CTL-STORAGE-03 | Every `connect()` enables `PRAGMA foreign_keys` (ON DELETE SET NULL depends on it) | `test_CTL_STORAGE_03_*` |

### Slice 8 — installer & first run (status)

- **First-run wizard (Guided):** Check your computer → (if parts are
  missing) “Getting your computer ready” with download size up front, plain
  resume wording, live percent + GB downloaded/total + estimated time left,
  Cancel, offline/disk messages from the backend, then “ready” re-render.
  Downloads resume from partial files.
- **Licenses/NOTICE:** `app/NOTICE.txt` (114 locked packages with versions +
  license names) and `app/licenses/LlamaFactory-LICENSE.txt` ship inside the
  installer (asar + `extraResource`); font OFL texts ship in `ui/assets/fonts/`.
  The project’s own code is Apache-2.0 (owner-chosen; `LICENSE` at repo root).
- **Uninstall:** Squirrel `--squirrel-uninstall` stops the backend process
  tree first, then asks *Keep my models and data* (default) or *Remove…*
  (deletes, via the fixture-tested `app/uninstall_cleanup.cjs`: the default
  managed folder, the pointer-chosen data root on another drive, Electron
  user-data, and TuningSea-created subfolders of a separate custom data
  folder; unrelated user files in a custom folder always survive).
  **Updates** (`--squirrel-updated`) touch no app-data: downloaded runtime
  and models survive.
- **Storage location & sizes (2026-12-13):** the managed root is chosen on
  first launch (wizard: default `%LOCALAPPDATA%\TuningSea` or another
  folder/drive, with a free-space check) and recorded in a small
  `storage-location.json` pointer next to the default folder; Settings can
  move it later (copy → verify per-file sizes + DB integrity → switch
  pointer → remove old copy; busy/non-empty targets refused). Runtime,
  models, HF/torch caches (`HF_HOME` etc.) and subprocess temp files all
  follow the chosen root. Settings shows per-category sizes (runtime,
  models, run checkpoints/adapters, exports, caches, logs, datasets,
  database) with open-folder buttons and guarded deletes per model/run/
  export (active work and tampered paths refused server-side). Completed
  runs keep only the last checkpoint unless *Keep all checkpoints* is set,
  and a verified runtime install deletes its temp wheels. Screenshots:
  `docs/screenshots/storage-*.png` (`tests/e2e/storage_screenshots.cjs`).
- **Measurement scripts:** `app/scripts/measure_install_to_train.py`
  (fresh packaged boot → health/hardware → runtime plan sizes reported
  separately → first training-start attempt timing) and
  `app/scripts/bench_mistral_qlora.py` (DESIGN §10 protocol: caller-supplied
  counts/model, validation-best selection, held-out scored once, dry-run
  unless `--confirm`). Neither hard-codes benchmark counts/sizes — every
  number is a CLI argument. **The benchmark was not run on this 4 GB machine**
  (by instruction; Mistral-7B QLoRA does not fit here and is not claimed).
- **Code signing (needed, not faked):** obtain a code-signing certificate
  (OV at minimum; EV or Azure Trusted Signing preferred for SmartScreen
  reputation), configure Electron Forge/Squirrel signing
  (`certificateFile`/password or cloud-signing config via environment
  secrets at release time, never committed), enable RFC3161 timestamping,
  and sign `setup.exe`, the app exe and the Squirrel package. Until then,
  Windows SmartScreen will warn on the unsigned installer — say so plainly
  in release notes.

#### Clean-machine test checklist (for the owner, another Windows PC)

1. On a Windows 11 PC with **no** Python/Node/Git installed and no
   `TuningSea` folders, copy only `TuningSea-Studio-Setup.exe` across.
2. Run the installer. Expect a SmartScreen warning (unsigned build): click
   *More info → Run anyway*. Note whether shortcuts appear (Start menu/desktop).
3. Launch TuningSea. The Guided “computer” step should appear within a
   minute with a plain verdict. Check GPU/RAM lines look like this PC.
4. If it offers to download parts: note the size shown, start the download,
   confirm percent/GB/time-left move, pause by closing Wi-Fi mid-download,
   reconnect, and confirm Resume continues instead of restarting.
5. Finish setup, then add the example data, pick the recommended model,
   download it, and start a tiny training run. Confirm progress, Pause, and
   Resume all work; then Try-it answers and Save exports an adapter that
   exists at the shown path.
6. Quit and relaunch: downloads/models/settings must still be there.
7. Run `measure_install_to_train.py` from a repo checkout **only if** you
   also copy the repo; otherwise record boot-to-ready time by stopwatch.
8. Uninstall via Windows Settings: confirm the app stops, choose
   *Keep my models and data*, reinstall, and confirm nothing was lost.
9. Uninstall again, choose *Remove models and data*: confirm the app is gone
   and `%LOCALAPPDATA%\TuningSea` no longer exists (your custom Settings
   folder, if any, should still exist untouched).
10. Report back per step: works / message shown / screenshot. Anything that
    needs Python, a terminal, or administrator rights is a bug — file it.

---

---

## New project — real projects (design note for approval, 2026-12-14)

> **Status: implemented 2026-12-14 on `feat/new-project` (from `5ac7f45`,
> merged revamp tree tip), awaiting PR review — not merged to `main`.**
> Decisions D1–D4 all landed as the ★ recommendations. Owner amendments
> A1–A10 are incorporated and supersede this note where they differ:
> import-conflict ask (A1), auto-create on first Guided import (A2),
> server-side start validation + Advanced Project select (A3), newer-schema
> refusal screen (A4), `.bak` beside/counting with the DB and never
> auto-deleted (A5), no project text in diagnostics/logs (A6), explicit
> per-statement migration transactions + FK-on (A7), NFC+casefold uniqueness
> (A8), partial-delete reporting (A9), Guided Try/Save project filters with
> Advanced staying global (A10). Proof: commits in five groups (migration,
> service/API, binding, UI, e2e+docs), each gate-green; dev e2e projects
> scenario ALL PASS. This supersedes decision (5) above (“derived projects,
> no new schema”).
>
> Grounded in today’s code: “projects” are derived by grouping runs on
> `dataset_stem` (`history/service.py:projects_summary`, served at
> `GET /v1/system/history/projects`); “New project” is the disabled
> `comingSoonButton` in `ui/screens.js`. Schema is v4 today
> (`storage/db.py:SCHEMA_VERSION = 4`); there is **no datasets table** —
> datasets are files (`{stem}-train.jsonl` etc. under `data_directory/datasets/`,
> stem ruled by `validate_dataset_stem`). Read-only census of the real DB on
> 2026-12-14: schema v4, 0 runs, 0 exports — so backfill proof must come from
> fixtures and a copy (below), not from live rows.

### 1. Definition

A project is a named workspace holding **one goal, one dataset, the chosen
model(s) used for it, its runs, evaluations and exports**. It exists before
any run: creating one makes an empty, openable workspace; Guided steps run
inside the currently active project; the Projects list is the real entities,
not a grouping of run history.

### 2. Data model — schema v5, one migration, backup first, atomic

New table + nullable links (existing rows keep working unlinked if a link is
ever absent):

```sql
CREATE TABLE projects (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    name         TEXT NOT NULL,
    goal         TEXT NOT NULL DEFAULT '',        -- see decision D1
    dataset_stem TEXT,                            -- the project's one dataset
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    archived     INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);
CREATE UNIQUE INDEX idx_projects_name_nocase ON projects(name COLLATE NOCASE);
ALTER TABLE runs    ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE exports ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
CREATE INDEX idx_runs_project    ON runs(project_id);
CREATE INDEX idx_exports_project ON exports(project_id);
```

- **Backup before migration.** When an existing v4 database is about to move
  to v5, `initialize()` first checkpoints the WAL and copies the DB with
  SQLite’s backup API to `ts_backend.db.pre-v5-<timestamp>.bak` beside the DB,
  verifies the copy (`PRAGMA integrity_check` = ok, `user_version` = 4), and
  aborts (fails closed, logs) if the backup cannot be made or verified. The
  backup is kept, never auto-deleted in v1. Fresh installs (no pre-existing
  DB) need no backup.
- **Atomic.** v5 is applied as **one transaction** (`BEGIN IMMEDIATE` …
  `COMMIT`): create table/indexes, add columns, backfill, insert the
  `schema_migrations` row, set `user_version = 5`. Any failure rolls back to
  a working v4. This needs a small runner change: today each migration runs
  via `executescript` + commit per version, and `executescript` commits
  implicitly — v5 must instead execute its statements inside the transaction.
  `SCHEMA_VERSION` bumps 4 → 5 (single source; health/diagnostics follow it,
  CTL-STORAGE-01 updated).
- **Uniqueness backstop limits.** SQLite `NOCASE` folds ASCII only, so the
  case-insensitive name rule is enforced in Python (`str.casefold`) as the
  real check; the index is a backstop, not the guarantee.

### 3. Migration of existing data — one project per existing dataset stem

Inside the same v5 transaction, for each distinct `runs.dataset_stem`
(ordered by earliest run): create a project named from the stem, set
`dataset_stem` to it, `goal = ''` (unknown for migrated projects), timestamps
from the earliest run; point that stem’s runs at it; point each export at its
run’s project. Nothing is renamed, moved or deleted on disk. Stem → name is
deterministic and defensive (a stem can be >60 chars, contain spaces/
non-ASCII — both legal stems today — or, in a tampered DB, unsafe chars):
trim, replace unsafe characters with `-`, collapse whitespace, strip trailing
dots/hyphens, truncate to 60 chars; empty result becomes `Project`;
case-insensitive collisions get ` (2)`, ` (3)` … suffixes within the 60-char
limit. Re-running `initialize()` is idempotent (v5 applies once).

### 4. API, validation, and the active project

All routes under the existing `/v1/system/…` namespace; each needs its exact
entry in main’s `IPC_ROUTES` allowlist (plus a query rule where an `?id=`
GET is used) and a named preload helper — no generic request path (CTL-IPC-01):

| Route | Purpose |
|---|---|
| `GET /v1/system/projects?archived=0\|1\|all` | List (+ active id, per-project status/counts/sizes) |
| `POST /v1/system/projects` `{name, goal}` | Create |
| `GET /v1/system/projects/item?id=` | Detail: project, steps state, enriched runs, exports, delete-preview sizes |
| `POST /v1/system/projects/rename` `{id, name}` | Rename |
| `POST /v1/system/projects/archive` `{id, archived}` | Archive / unarchive (decision D3) |
| `POST /v1/system/projects/delete` `{id, mode}` | `mode`: `list_only` \| `files` (§5) |

- **Active project** is a backend setting (`active_project_id`, new key in
  `system/settings.py` `KNOWN_KEYS`, validated to exist and not be archived;
  cleared server-side when that project is archived or deleted). The renderer
  sets it when a project is opened/created and in Guided’s header switcher.
- **Binding:** a training run started while a project is active gets that
  `project_id` (an explicit payload `project_id` wins and is validated;
  resume inherits the source run’s project). An export stamps its run’s
  `project_id`. Importing a dataset while a project is active sets the
  project’s `dataset_stem` (decision D2). A run started with no active
  project keeps `project_id = NULL` and stays reachable in Runs/history.
- **Validation (name):** after trimming, 1–60 characters; no control
  characters; none of `/ \ < > : " | ? *`; not `.`/`..`; no trailing dot; not
  a Windows reserved device name (case-insensitive, also before a first dot).
  Non-ASCII letters, spaces, digits, `-`, `_`, `'`, `(`, `)` and interior `.`
  are allowed. Unique case-insensitively (decision D4 for scope). Goal
  validation follows decision D1. `id` handling mirrors history/storage:
  booleans/floats/strings rejected, unknown id → plain-language 404-style
  error envelope, never a raw code to the user.
- **Compatibility:** `GET /v1/system/history/projects` stays, but returns the
  real projects enriched with the fields today’s summary has (`run_count`,
  per-status counts, latest run, best validation, models) plus `id`, `name`,
  `goal`, `archived`, `dataset_stem`. `run_history` gains an optional
  `project_id` filter (allowlisted query key in main).

### 5. Delete semantics — exact, previewed, fail-closed

The detail endpoint computes a **delete preview** reusing `storage_ops`
accounting (contained paths only; a path outside the runs/exports roots
counts 0 and flags the row unsafe): run count, checkpoint bytes, adapter
bytes, export bytes + count, shared-folder note, active-run/export flags.
The confirm dialog shows those exact numbers per mode; the server re-checks
everything — the dialog is never trusted.

- **Never delete a project with an active run** (`starting`/`running`/
  `stopping`) **or an active export**, in either mode: refuse with a plain
  message (“Stop the run first…”). Archive is allowed with an active run.
- **Remove from list only** (default, safe choice): one transaction sets
  `runs.project_id` and `exports.project_id` to NULL for this project and
  deletes the project row (clearing `active_project_id` if needed). Files,
  run rows, scores and exports remain and stay reachable from Runs /
  Evaluation / Library, just ungrouped.
- **Delete files too:** first containment-check **every** run job dir, log
  and export dest/staging/log under the known roots — any tampered path
  refuses the whole delete and removes nothing (mirrors `delete_run`). An
  output dir shared with a run outside this project is kept (mirrors
  `delete_run`’s shared-output rule) and the dialog says so. Then files go,
  and only then one transaction deletes the project’s evaluation scores,
  artifacts, exports, runs and the project row. **Dataset files and
  downloaded models are never deleted by project delete** — the dialog says
  this explicitly.

### 6. UI — tokens/components from UI_SPEC, copy in `strings.js`

Building blocks that already exist: Phase-1 tokens + `.ts-banner` /
`.segmented-control` (`styles.css` §13), the native `<dialog>` shell in
`helpers.js` (`openModal`/`closeModal`), `h.emptyState`, `h.toast` (success
only per UI_SPEC §7). To be built/adopted for this feature: dialog focus
(initial focus, trap via native dialog, Esc closes, focus returns to the
invoker, labelled-by title); `Banner` for the Guided project header and
inline errors (what happened + what to do, no codes); segmented control for
Active/Archived and for the two delete modes; toasts for success only.

- **Projects screen:** “New project” becomes a real primary button opening
  the dialog (name + goal). List rows show name, goal label, status derived
  honestly from its runs (Not started / latest-run status / Done), dataset,
  model(s), run & export counts, size, last activity. Segmented
  Active | Archived. One empty state per situation (§6 last bullet), never
  two stacked (today’s `nothingAtAll` rule is preserved, adapted).
- **Project detail:** steps (reuse of the Next-step computation, scoped to
  this project’s runs/data/model), runs (existing history rows + run detail),
  exports (existing export rows). Actions: Open in Guided (sets active),
  Rename, Archive/Unarchive, Delete….
- **New/Rename dialog:** verb-phrase title (“Create project” / “Rename
  project”), Name field (helper text + inline field error under the field),
  goal choice (D1), Cancel left / primary right, Enter submits, Esc cancels.
- **Delete dialog:** the preview from §5 verbatim — runs, checkpoints,
  adapters, exports with sizes; segmented choice “Remove from list only”
  (default) vs “Delete files too” (danger styling, verb-labelled primary,
  e.g. “Delete project and its files”); states dataset files/models are
  kept; disabled with a reason when a run/export is active.
- **Guided header:** every Guided step shows the current project (banner:
  “Project: {name}” + Change, or “No project selected” + New/Choose). Steps
  bind to it: data import sets its dataset (D2), goal step starts from the
  project goal (D1), Train stamps new runs with it, Try it and Save use its
  newest completed run instead of the global newest. Advanced Evaluation/
  Library keep their global behaviour in v1 (rows show their project name
  when linked) — binding at creation is what makes this honest.
- **Copy:** everything new goes in `ui/strings.js` — Guided-visible lines in
  the `SIMPLE` section (so they must pass the existing jargon scan: no
  “dataset”, “checkpoint”, “epoch”, “loss”, … — say “examples” / “saved
  work”), Projects/detail/delete lines in a new `projects` section of the
  same file (Advanced wording may name checkpoints/adapters, still plain
  language, sentence case, no error codes anywhere in the UI).

### 7. Tests and rollout (after approval, on this branch)

- **Contract tests (CTL IDs, `test_CTL_PROJ_…`):** 01 create/validation/
  uniqueness/rename; 02 migration v4→v5 (hand-built old-schema fixture in
  the style of `test_upgrade_from_v3_preserves_rows`: backup created and
  verified, failure leaves a working v4, runs/exports backfilled, idempotent
  re-run); 03 delete safety (active refusal, tampered-path refusal,
  list-only leaves rows+files, files-mode removes exactly the previewed
  paths, shared dirs and datasets/models survive); 04 active binding (new
  runs/exports/resume inherit, archived/deleted active clears, unassigned
  runs still listed); 05 archive/unarchive + list filters.
- Existing suites updated where DOM-coupled, each change listed with reason
  (e.g. `backend.test.cjs`’s “Coming soon” assertion for New project, history
  project shape): `npm run check`, `test:node`, `test:python`, lint.
- **E2E (dev + packaged):** create → rename → archive → unarchive → delete
  (list-only and files modes, with confirm dialog), restart persistence
  (project + active project survive backend restart), migration of existing
  runs (fixture DB boots, every run reachable under its stem project),
  keyboard flow (Tab/Enter/Esc through dialogs, focus returns), scroll
  census at the Phase-2 width/theme matrix (one scroll container, no
  horizontal overflow, no clipped text).
- **Real-data check (last, on this machine):** copy the real DB, run the
  migration on the copy, assert run/export counts and ids are unchanged and
  reachable; then boot the app (which migrates the real DB behind its
  backup) and repeat the reachability check. Report verified vs not
  verified; note the 2026-12-14 census found 0 live runs, so the fixture
  carries the real proof.
- **Kept:** Sample/Coming-soon rules for everything still unbuilt (GGUF/
  Ollama/Local API, GPU rows, privacy toggles, Data sample table) — this
  feature removes only New project’s “Coming soon”; everything else stays
  visible exactly as today.

### 8. Decisions needed from the owner

Recommendations marked ★; implementation follows the approved picks.

- **D1 — What is a project’s goal?** ★ Store one of the four existing Guided
  goal keys (`answer`/`style`/`extract`/`summarize`, validated server-side,
  shown via their `strings.js` labels): the dialog reuses those four
  choices, Guided’s goal step preselects it, and migrated projects get
  “not set”. Alternative: free text (≤120 chars) — more personal, but then
  Guided binding/preselection is fuzzy and validation is weaker.
- **D2 — Project ↔ dataset link.** ★ Keep the nullable `dataset_stem`
  column (§2): set by migration, by importing while the project is active,
  and by its first run; later imports while active replace it (last import
  wins, runs keep their own stems). Alternative: no column — dataset always
  derived from runs (but then an empty project has no dataset at all, which
  contradicts “holds one dataset”).
- **D3 — Archive reversibility.** ★ `archive` takes `archived: true|false`
  (archive and unarchive through one route; the Archived list segment is
  where unarchive happens). Alternative: archive-only is simpler but strands
  archived projects with delete as the only exit.
- **D4 — Name uniqueness scope.** ★ Unique case-insensitively across **all**
  projects, archived included (a restore can then never collide).
  Alternative: active projects only.

## Appendix — Phase-0 history (condensed 2026-12-09)

The Phase-0 investigation (former §§0–12, ~1,000 lines) was cut to this
appendix; the full text remains in git history (commit `129b85e` and earlier).
What must not be lost:

- **Layout as found (`56aaa9e`):** `DESKTOP_APPLICATION/` (Electron shell whose
  `ui/index.html`/`styles.css` became the restored frontend) plus a `WEB/`
  mock. Today: everything in `app/` (`main.cjs`, `preload.cjs`, `ui/`,
  `ts_backend/`), docs at repo root. Legacy generations live outside the
  repo at `D:\07_development\TuningSea-archive\`.
- **Frontend restoration rules (former `restore-frontend-handoff.md`):**
  original `styles.css` preserved as an exact prefix — new rules only after
  the `ADDITIONS for the restored frontend` banner; fonts vendored locally
  (`app/ui/assets/fonts/`, OFL included, no Google Fonts); CSP in
  `index.html` meta and `main.cjs` session header kept in sync (test-pinned);
  sidebar = original 7 items + Guided, none hidden; classic scripts only
  (no ES modules under `file://`); default window 1440×900; original-vs-now
  screenshot matrix in `docs/screenshots/restore-original/`. Do not revert
  or retype the restoration; build on it.
- **Verified recipes (§0.4a/§0.4c):** CUDA tiers use fp16 mixed precision;
  medium/low tiers enable gradient checkpointing (high leaves it off,
  unsupported is the CPU path); pause/stop sets `should_save` +
  `should_training_stop` + `should_epoch_stop` on step and substep end so
  progress since the last save is kept; checkpoint selection is numeric with
  a trainer-state requirement; `overwrite_output_dir` only when not resuming.
- **Packaging (§7):** see banner decision and Current status — bundled
  embeddable CPython 3.13.15 + light locked closure + LlamaFactory package;
  heavy stack downloads first-use from the generated sha256-pinned manifest;
  offline installer variant described but not built.
- **Slices (§8):** 0 walking skeleton → 1 computer check → 2 data import →
  3 goal/model → 4 training → 5 compare → 6 use/export → 7 history/diagnostics
  → 8 installer/first-run (current). Storage-root split ratified in Slice 6
  (managed app-data vs user `data_directory`; legacy run paths stay valid).
- **Targets (§10):** Mistral-7B-Instruct-v0.3 QLoRA, 2000 train + 250 held-out,
  up to 25 runs, best on validation, held-out scored once — implemented as
  caller-parameterized scripts (no hard-coded counts), **not run** on the
  4 GB dev machine; Mistral on 4 GB is not claimed.
- **Answers received (§11):** GPU is machine-config-dependent (measure, never
  assume); Windows 11 target; no telemetry; `trust_remote_code=off`; one
  pinned bundled Python; no LlamaFactory edits; single-GPU scope; app-data
  paths with spaces/non-ASCII supported; offline supported after downloads;
  gated models via HF token.
- **Measured evidence:** one measured 0.5B training run recorded in
  `machine_sense.json` (tier thresholds still `unverified: true`); the raw
  trainer log (`docs/training-run1-trainer_log.jsonl`) was deleted in the
  same change set — recoverable from git history. Tier re-tuning waits for
  more measured runs; nothing hard-coded was inferred from a single run.
