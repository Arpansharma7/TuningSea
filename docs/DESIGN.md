# TuningSea Studio — Design decisions and history

> As-built truth lives in `docs/ARCHITECTURE.md`; tasks in
> `docs/ROADMAP.md`; debt in `docs/TECHNICAL_DEBT.md`. This file keeps only
> decisions and history. The full Phase-0 investigation text (~1,000 lines)
> remains in git history (`129b85e` and earlier).

## Current status (short)

- The desktop app lives in `app/` (was `DESKTOP_APPLICATION/`); `docs/` and
  `.gitignore` are at the repo root — commit `b040a13`. One UI source of
  truth: `app/ui/` (commit `2598562`: design shell merged with the Slice-0
  skeleton; the mock `WEB/` frontend and the `sync-ui` build step were
  removed; no browser preview exists).
- Python deps are pinned + locked in `app/pyproject.toml` + `app/uv.lock`
  (commit `3bec1b2`); venv via `uv sync --locked --python 3.13.15`.
  LlamaFactory is pinned by git commit
  `1dd33bae0f560f05549a9fd9a9492348ee2589a6`, checked out outside this repo,
  and never modified. Exactly one README, at the repo root (`2a392d5`).
  The `TS_CAPTURE_PATH` screenshot hook was removed from `app/main.cjs`;
  captures come from test tooling.
- Slices 0-7 are done; Slice 8 (installer hardening / clean-machine proof)
  is partial: repeated installer rebuilds + packaged checks on the dev
  machine are done, clean-machine proof and code signing remain open
  (tracked in `docs/ROADMAP.md`). Tier thresholds stay **unverified**:
  `unverified: true` in `app/ts_backend/config/machine_sense.json`, shown
  as "Estimates unverified" in the UI, until more measured runs confirm
  them; one measured 0.5B run is recorded in that config without flipping
  the flag.
- Legacy pre-cleanup generations live outside the repo at
  `D:\07_development\TuningSea-archive\` (recoverable from git history).
  The original mock UI is commit `eb9fd0f`.

## Decisions

1. **Main owns the token and the allowlist.** Electron main holds the
   per-launch token in memory, proxies every renderer request over IPC
   against an exact route allowlist with per-route query rules and a
   trusted-sender check, and stores the HF token via `safeStorage`. The
   renderer never sees either token; there is no generic request path.
2. **Persisted state machines are compare-and-swap.** Run/score/export
   states transition by CAS with boot reconciliation; resume creates a new
   run row (inheriting the source run's project) instead of reviving the
   old row.
3. **Split storage roots.** Managed app-data (DB, models, downloaded
   runtime) vs user `data_directory` (datasets, new runs, exports,
   diagnostics), chosen on first launch and movable as a unit; legacy
   absolute run paths stay valid under both roots (ratified in Slice 6).
4. **Subprocess runners, secret-free env.** Training, inference and merged
   export run in subprocesses via `runner_env` with secrets stripped and
   `trust_remote_code=False`, so heavy imports never sit on the request
   path.
5. **Real projects table (schema v5, 2026-12-14, PR #9).** Supersedes
   Slice 7's derived "projects grouped by dataset stem" (no new schema).
   A project is a named workspace with one goal, one dataset, its runs,
   evaluations and exports; it exists before any run, and the backend
   `active_project_id` setting binds Guided work to it. Best-run selection
   uses validation similarity only; held-out is scored exactly once.
6. **Installer bundles light, heavy stack downloads first use.** See the
   packaging decision below (implemented from the Phase-0 spike).

### Real projects — decisions D1-D4 and owner amendments A1-A10

Landed as the recommended options; amendments supersede the original note
(full text in git history):

- **D1 Goal:** one of the four Guided goal keys
  (`answer`/`style`/`extract`/`summarize`), validated server-side; the
  dialog reuses those choices. Migrated projects get "not set".
- **D2 Dataset link:** nullable `dataset_stem`; set by migration, by
  importing while active, and by the first run; last import while active
  wins (runs keep their own stems).
- **D3 Archive:** one route toggles `archived` both ways.
- **D4 Uniqueness:** case-insensitive across all projects including
  archived, enforced in Python (NFC + `casefold`); the SQLite `NOCASE`
  index is only a backstop. Names: trimmed 1-60 chars, no control chars or
  `/ \ < > : " | ? *`, no trailing dot, no Windows reserved device names.
- **A1** import-conflict ask; **A2** auto-create on first Guided import;
  **A3** server-side start validation + Advanced Project select;
  **A4** newer-schema refusal; **A5** pre-v5 `.bak` kept beside the DB,
  never auto-deleted; **A6** no project name/goal text in diagnostics or
  logs (counts only, CTL-PROJ-06); **A7** per-statement migration in one
  transaction with foreign keys on; **A8** NFC+casefold uniqueness;
  **A9** partial-delete reporting; **A10** Guided Try/Save filtered to the
  active project while Advanced stays global.
- **Delete semantics:** never a project with an active run or export.
  *Remove from list only* nulls the links and keeps rows/files reachable;
  *Delete files too* first re-checks every path server-side (tampered or
  shared paths refuse or are kept exactly as previewed), then deletes
  files, then rows in one transaction. Dataset files and downloaded
  models are never deleted by project delete. Migration v4->v5 is
  backup-first and atomic: a forced failure leaves a working v4 plus its
  verified backup (CTL-PROJ-02).
- **Backup retention (manual only; refines A5, 2026-12-14, PR #16).**
  Settings → Storage shows a “Database backups” line (count, total size,
  newest/oldest dates) with a plain note that a backup can contain saved
  test answers from evaluations. “Delete old backups” (confirm dialog
  listing each file with its exact size) removes every eligible
  `ts_backend.db.pre-v*.bak` beside the live DB except the newest; it is
  refused while a migration is running and containment-checks every file
  server-side. Nothing is ever deleted automatically (A5 stands).
  Backups count in the database category sizes and move with the data
  folder like any other file beside the DB.

### Frontend restoration rules (original `56aaa9e` design)

- Original `styles.css` lines 1-245 are a frozen exact prefix; every
  addition goes in numbered sections after the additions banner.
- Fonts are vendored locally (`app/ui/assets/fonts/`, OFL texts included,
  no Google Fonts links) under a `'self'` CSP; the `index.html` meta CSP
  and the `app/main.cjs` session-header CSP are test-pinned in sync.
- Sidebar = original 7 items + Guided prepended (8 visible, none hidden);
  classic scripts only (no ES modules under `file://`); default window
  1440x900; the original-vs-now screenshot matrix was committed under
  `docs/screenshots/restore-original/` (cleanup pending, see ROADMAP).
  Do not revert or retype the restoration; build on it.

### Verified training recipes (from the Phase-0 investigation)

- CUDA tiers use fp16 mixed precision; medium/low tiers enable gradient
  checkpointing, high leaves it off; `unsupported` is the CPU path.
- Pause/stop sets `should_save` + `should_training_stop` +
  `should_epoch_stop` on step and substep end so progress since the last
  save is kept.
- Checkpoint selection is numeric with a trainer-state requirement;
  `overwrite_output_dir` only when not resuming.

### Packaging spike decision (implemented)

The installer bundles embeddable CPython 3.13.15 + light locked deps
(fastapi/uvicorn/psutil/openpyxl and their `uv.lock` closure, exported at
build time with the heavy stack and transformers pruned) + the
LlamaFactory package itself (~2 MB pure Python, pinned commit above).
Everything heavy (torch trio per detected driver, bitsandbytes,
transformers/peft/trl/datasets/accelerate and closure) downloads on first
use from the sha256-pinned `runtime_manifest.json` (generated by
`app/scripts/update_runtime_manifest.py`), resumable, with size consent
before any network use; the runtime survives app updates (marker keyed by
sha256: only a changed wheel re-downloads). The offline installer variant
(same wheels inside the setup, roughly 3.0 GB CUDA / 0.4 GB CPU) is
described but **not built**. Packaging fails loudly until
`scripts/build_runtime.ps1` has assembled a complete `app/runtime/`.

- **Transformers pin:** `transformers==5.15.1` is a direct pin because
  LlamaFactory at the pinned commit monkey-patches
  `gradient_checkpointing_enable` with a two-argument signature, and
  transformers 5.16+ passes `every_n_layers`/`offload` to it (TypeError at
  step 0 on the Guided gradient-checkpointing path). 5.15.1 is the last
  release in LlamaFactory's declared range whose Trainer call still
  matches. Full incident report: `docs/RUNTIME_GRADIENT_CHECKPOINTING_FIX.md`.

### Machine Sense policy

Thresholds live only in `app/ts_backend/config/machine_sense.json`; code
never hard-codes them and GPU model names are never used for tiering.
Every number there is a memory estimate, not a measured run: tiers stay
`unverified: true` until real trainer-log VRAM measurements confirm them.
One measured run on one machine is recorded without flipping the flag;
tier re-tuning waits for more measured runs.

### Slice 8 status

- **First-run wizard (Guided):** computer check -> "Getting your computer
  ready" with download size up front, plain resume wording, live percent +
  GB downloaded/total + estimated time left, Cancel, offline/disk messages
  from the backend, then a ready re-render. Downloads resume from partial
  files and a verified install deletes its temp wheels.
- **Licenses:** `app/NOTICE.txt` (locked packages with versions + license
  names) and `app/licenses/LlamaFactory-LICENSE.txt` ship inside the
  installer; font OFL texts ship in `ui/assets/fonts/`. Project code is
  Apache-2.0 (owner-chosen; `LICENSE` at repo root).
- **Uninstall/updates:** Squirrel `--squirrel-uninstall` stops the backend
  process tree first, then asks *Keep my models and data* (default) or
  *Remove...* (deletes the default managed folder, the pointer-chosen data
  root on another drive, and TuningSea-created subfolders of a custom data
  folder; unrelated user files always survive). Updates touch no app-data:
  downloaded runtime and models survive.
- **Storage location (2026-12-13):** chosen on first launch with a
  free-space check, recorded in `storage-location.json` beside the default
  folder; runtime, models, HF/torch caches and subprocess temp files all
  follow it. Settings shows per-category sizes with open-folder buttons
  and guarded deletes; move = copy -> verify per-file sizes + DB integrity
  -> switch pointer -> remove old copy.
- **Measurement scripts:** `app/scripts/measure_install_to_train.py` and
  `app/scripts/bench_mistral_qlora.py` take every count/size/timeout from
  CLI arguments; neither hard-codes benchmark numbers.
- **Code signing (needed, not faked):** obtain a certificate (OV minimum;
  EV or Azure Trusted Signing preferred for SmartScreen reputation),
  configure Forge/Squirrel signing via environment secrets (never
  committed) with RFC3161 timestamping, and sign the setup, the app exe
  and the Squirrel package. Until then SmartScreen will warn — say so
  plainly in release notes. Owner decision tracked in `docs/ROADMAP.md`.
- **Clean-machine proof:** still open (no Sandbox/VM on the dev machine).
  Owner checklist: single Setup.exe on a Windows 11 PC with no
  Python/Node/Git; SmartScreen *More info -> Run anyway*; Guided verdict
  within a minute; download consent + resume after going offline
  mid-download; example data -> recommended model -> tiny training run
  (progress/pause/resume, Try-it, Save path exists); relaunch persistence;
  uninstall Keep vs Remove outcomes. Anything needing Python, a terminal,
  or admin rights is a bug.

## History (condensed)

- **Layout as found (`56aaa9e`):** `DESKTOP_APPLICATION/` (whose
  `ui/index.html`/`styles.css` became the restored frontend) plus a `WEB/`
  mock. Today: everything in `app/`, docs at repo root.
- **Slices:** 0 walking skeleton -> 1 computer check -> 2 data import ->
  3 goal/model -> 4 training -> 5 compare -> 6 use/export -> 7
  history/diagnostics -> 8 installer/first-run (current). The packaging
  spike was planned first because a packaged app needing a separately
  installed Python is a blocker for non-technical users; in the event it
  was implemented and Slices 2-7 proceeded on top of it.
- **Targets (§10):** Mistral-7B-Instruct-v0.3 QLoRA, 2000 train + 250
  held-out, up to 25 runs, best on validation, held-out scored once —
  implemented as caller-parameterized scripts, **not run** on the 4 GB dev
  machine; Mistral on 4 GB is not claimed. Any benchmark numbers quoted
  elsewhere stay unverified until measured (see ROADMAP).
- **Answers received (§11):** GPU is machine-config-dependent (measure,
  never assume); Windows 11 target; no telemetry; `trust_remote_code=off`;
  one pinned bundled Python; no LlamaFactory edits; single-GPU scope;
  app-data paths with spaces/non-ASCII supported; offline supported after
  downloads; gated models via HF token.
- **Measured evidence:** one measured 0.5B training run recorded in
  `machine_sense.json` (tier thresholds still `unverified: true`); the raw
  trainer log was deleted in the 2026-12-09 change set — recoverable from
  git history. Nothing hard-coded was inferred from a single run.
