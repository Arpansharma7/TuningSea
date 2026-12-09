# TuningSea — System Architecture Audit (handoff for the next agent)

> **Superseded 2026-12-09** by `docs/DESIGN.md` (“Current status & as-built
> summary”), which reconciles every finding below against the Slice 6/7 tree
> — most P0/P1 items were already fixed by `ddc0973`; the remainder lives in
> `docs/TECHNICAL_DEBT.md`. Kept as the historical record.

> Snapshot audited: branch `feat/restore-original-frontend`, HEAD `d4fb063`
> ("docs(screenshots): slice 5 try-it…"), 2026-12-08. `main` is 50 commits
> behind; only `main` exists on origin (this branch is unpushed — see
> `docs/restore-frontend-handoff.md`: owner approval before merge, no push).
>
> ⚠️ **Concurrent-session warning:** during this audit another session was
> actively editing the working tree (`app/ts_backend/training/jobs.py`,
> `training/presets.py`, later also `storage/db.py`, plus new untracked
> `ts_backend/artifacts.py` and `ts_backend/system/subprocess_env.py`).
> Line references below are to **HEAD `d4fb063`**, not the dirty tree.
> **First action: `git status` / `git diff` and reconcile with that work —
> do not overwrite it.** Lint was failing on that WIP (`jobs.py` unused
> imports, line-too-long) at audit time; re-run `npm run lint:python`
> before trusting it.

This audit supersedes the status claims in `README.md` and the header of
`docs/DESIGN.md`, both of which are stale (they say only Status+Settings are
wired and Slices 2–8 are unstarted — false at HEAD; see §4).

---

## 1. What the system is

Local-first Windows desktop app for fine-tuning LLMs with LlamaFactory,
targeting non-technical users. Three processes:

```
Renderer (app/ui/*.js, no token, no network, CSP connect-src 'none')
    │  IPC only: window.tuningSea (preload.cjs, named helpers only)
    ▼
Electron main (app/main.cjs) — holds per-launch 256-bit token, proxies every
    call to 127.0.0.1 with Authorization: Bearer <token>, route allowlist
    │  HTTP 127.0.0.1:<ephemeral>
    ▼
ts_backend (app/ts_backend/, FastAPI/uvicorn, control plane only)
    │  spawns one subprocess per job (training run_exp / eval inference /
    │  spike training), shell=False, arg lists
    ▼
Job subprocess — the only place LlamaFactory / transformers+peft run
```

Design source of truth: `docs/DESIGN.md` (§0.4 LlamaFactory findings,
§2 process model, §3 API, §6 security, §7 packaging, §8 slices). Where the
code deviates from DESIGN.md it is listed in §6 — DESIGN.md was written
Phase-0 (proposal) and several implementation choices diverged silently.

## 2. Measured baseline (run during this audit, HEAD + WIP above)

| Command | Result |
|---|---|
| `npm run check` (syntax, all UI/Electron JS) | ✅ pass |
| `uv run pytest -q` | ✅ 126 passed |
| `npm run test:node` (boots real backend over HTTP) | ✅ 4 passed |
| `npm run lint:python` (ruff) | ❌ 5 errors — **on the concurrent WIP**, not HEAD; re-run |
| Installer already built | `app/out/make/…/TuningSea-Studio-Setup.exe` ≈ 146 MB |

Caveat: no test in the suite runs a *real* LlamaFactory training or eval
inference — `test_training.py` covers presets/preflight/callback-class/
reconcile/arg-building with mocks only; eval tests mock the runner. The one
real measured run is recorded in `ts_backend/config/machine_sense.json`
(`measured_runs`: Qwen2.5-0.5B, 4 GB RTX 2050, 240 rows, resume verified).

## 3. Architecture map (actual)

### 3.1 Electron main — `app/main.cjs`, `app/preload.cjs`

- Spawns backend via `pythonPath()`: packaged → bundled embeddable CPython
  (`resources/runtime/python/python.exe`, `-I` isolated); dev → `app/.venv`
  first, bundled `app/runtime` as fallback; `TS_PYTHON` override. Backend
  readiness is parsed from stdout (`TS_READY <port>`).
- `launchToken = crypto.randomBytes(32)` — only in main, never in renderer/
  preload/logs. `IPC_ROUTES` is an explicit method+path allowlist; query
  strings must match `^id=\d+$`; response bodies capped at 5 MB; per-route
  timeouts (30 s default, 120 s datasets, 1800 s evaluation/spike).
- Backend lifecycle: bounded auto-restart (3×, budget reset only after
  60 s healthy), `ts:restartBackend` IPC, graceful shutdown via
  `POST /v1/system/shutdown` then `taskkill /T /F` fallback.
- HF token: `safeStorage`-encrypted to `userData/hf-token.bin`, decrypted
  into main's `process.env.TS_HF_TOKEN` at startup. **Does not propagate to
  an already-running backend** (child env is fixed at spawn) — latent bug,
  currently moot because every catalog model is ungated (§5.3).
- CSP set via `session.webRequest.onHeadersReceived` *and* duplicated as a
  `<meta>` tag in `ui/index.html` — the two must be kept in sync manually
  (see handoff doc). `style-src 'unsafe-inline'` is the only relaxation.
- Window: `contextIsolation`, `sandbox`, `nodeIntegration:false`,
  `devTools: !app.isPackaged`, `backgroundThrottling:false`, navigation and
  window-open locked down. Sleep prevention + battery via IPC during
  training (`ts:setPowerSave`, `ts:battery`).

### 3.2 Backend — `app/ts_backend/`

`app.py` is a monolith: `create_app()` registers middleware (Host check →
Origin/Referer check → Bearer token, health exempt) and **all** routes, with
hand-rolled JSON validation per handler (no Pydantic models). `__main__.py`
requires `TS_TOKEN`, binds `127.0.0.1` ephemeral port (bind-close-rebind
race accepted), prints `TS_READY`.

Actual routes (all under `/v1/system/*` — **not** DESIGN §3's
`/v1/datasets`, `/v1/training/runs`, …):

| Group | Endpoints |
|---|---|
| system | `GET health` (unauthenticated), `GET hardware`, `GET preflight`, `GET/PUT settings`, `POST shutdown` |
| runtime | `GET runtime`, `POST runtime/install`, `POST runtime/cancel`, `POST runtime/spike-training` |
| datasets | `POST datasets/import`, `POST datasets/example`, `GET datasets/template` |
| models | `GET models`, `POST models/recommend`, `POST models/download`, `GET models/download`, `POST models/download/cancel` |
| training | `POST training/start`, `GET training/jobs`, `GET training/job?id=`, `POST training/stop`, `POST training/resume` |
| evaluation | `POST evaluation/ask`, `POST evaluation/score`, `GET evaluation/scores?id=` |

Adding an endpoint means touching **four** mirrored lists: `app.py`,
`main.cjs:IPC_ROUTES`, `preload.cjs`, `ui/api.js` (+ `package.json:check`).

Feature modules:

- `system/hardware.py` — measured detection: psutil RAM/CPU/disk, GPU via
  `nvidia-smi` CSV (torch-independent) with torch fallback, `collect_torch`
  `@lru_cache`d, internet = TCP probe to `huggingface.co:443` (60 s cache),
  OS via `platform` + winreg. Every `GET hardware/preflight` **appends a
  `hardware_snapshot` row** (side-effecting GET, unbounded growth).
- `system/machine_sense.py` + `config/machine_sense.json` — pure tier
  classifier over measured VRAM only (GPU name never used), thresholds in
  one config, `unverified: true` enforced by validation, verdict copy
  downgraded to "Estimated to fit" while unverified. Preflight = hardware
  checks only at this layer.
- `system/runtime_setup.py` — first-run heavy downloads. Wheels come from
  `config/runtime_manifest.json` (generated by
  `scripts/update_runtime_manifest.py` from `uv.lock` + PyPI/PyTorch
  indexes; drift-tested against a committed snapshot fixture). Resumable
  Range downloads, sha256-verified, extracted to
  `<app-data>/runtime/site-packages`, marker file keyed by sha256 so an app
  update re-downloads only changed wheels. Torch variant chosen from
  detected driver (cu128 ≥570, cu126 ≥560, else CPU/blocked — never silently
  downgrades a GPU machine to CPU). Also contains `run_spike_training()`,
  a packaging-spike proof that *ships in the product API surface* (§6 P2-9).
- `datasets/import_data.py` — streaming CSV/JSONL, whole-file JSON, Excel
  via openpyxl `read_only` with zip-bomb guards (entry count/size/expansion
  ratio, 50k-row cap), 100 MB / 200k-row caps. Column detection
  question/instruction/prompt × answer/output/response. Clean = trim, drop
  empties, dedupe exact pairs, conflicting-answer rule (first wins, counted
  + one example reported). Reproducible split (seed 42; <10 all-train,
  10–49 → 70/15/15, 50+ → 80/10/10) written as `{stem}.jsonl`,
  `{stem}-train/-validation/-held-out.jsonl` + `dataset_info.json`
  registration (train split and `{stem}_validation` only). **Datasets are
  files only — no DB table, no list endpoint** (§6 P1-6).
- `models/catalog.py` + `catalog.json` — 5-model allowlist generated by
  `scripts/build_model_catalog.py` (repo id + template verified against
  LlamaFactory `SUPPORTED_MODELS` at the pinned commit; per-file sizes +
  revision sha from the HF API; drift-tested). `recommend()` = largest
  model whose `est_4bit_gb` (weights×0.35 + 2 GB) ≤ measured VRAM.
- `models/download.py` — resumable HF downloads on a daemon thread, global
  singleton state, size-equality completion check (no hashes — §6 P1-7),
  gated-models-need-token handling. The `quantization` argument is accepted
  but **does not change what is downloaded** (always full-precision files;
  quantization applies at training load — the UI does say this).
- `training/jobs.py` + `training/presets.py` — see §5.1 (most findings).
- `evaluation/compare.py` — see §5.2. Pure token-F1/pass-rule scoring
  (`pass = exact-normalized or F1 ≥ 0.5`), max 50 rows.
- `security/auth.py` — Host ∈ {127.0.0.1, localhost} with matching port,
  Origin/Referer must be absent or a local http(s) URL (exact hostname via
  `urlparse` — look-alike hosts rejected), constant-time token compare.
- `observability/logging.py` — structured JSON to stdout, key-based
  redaction. No log file, no diagnostics bundle yet (DESIGN slice 7).
- `storage/db.py` — SQLite WAL, `PRAGMA user_version` + `schema_migrations`
  audit table, forward-only migrations, schema v3:
  v1 `app`/`settings`/`hardware_snapshot`, v2 `runs`, v3
  `evaluation_scores` (unique per run+split). Connections are opened per
  call. `initialize()` failure aborts boot (deliberate).

### 3.3 Storage layout — split-brain (important)

Two independent roots:

- `resolve_data_dir()` = `%LOCALAPPDATA%\TuningSea` (or `TS_DATA_DIR`):
  the DB, `models/`, `runs/` (training outputs/logs), `runtime/`
  (downloaded wheels), `evaluation/`, spike-training staging.
- settings `data_directory` (default = same dir): **`datasets/` only**.

The Settings UI promises "Folder for datasets, training outputs and
recovery points" (`ui/settings.js:36`) — only datasets actually move.
Training preflight disk checks measure `data_directory` while runs/models/
runtime consume space on the other root. See finding P1-3.

### 3.4 UI — `app/ui/` (classic scripts, `window.TS.*` namespaces, no bundler)

Load order in `index.html`: `strings.js` (all Simple-mode copy),
`sample-data.js`, `api.js` (only bridge talker), `helpers.js` (esc/meter/
chart/toast/modal, generation guard against stale async renders), then
per-feature modules, `app.js` = shell/routing/global `data-action` handler.
Routes: `projects` (default landing, real next-step state + badged sample
project list), `guided` (computer→data→goal→train→try→save), `data`,
`models`, `runs`, `evaluation`, `library` (sample-only, badged),
`settings`. All API data is escaped via `h.esc()` before `innerHTML`.
Progress is **polled** (training 2 s, downloads/runtime 1 s), not SSE.
`localStorage` holds theme only; everything else is in-memory module state,
so a renderer reload forgets the imported dataset (§6 P1-6).

Original-design rules that still bind (handoff doc): `styles.css` original
content is an exact prefix from `56aaa9e` — additions only below the
`ADDITIONS` banner; sample content only in `sample-data.js`, visibly badged
and disabled; screenshots matrix before merge; no push without owner OK.

### 3.5 Packaging

Electron Forge + Squirrel (`npm run make`, ~146 MB setup). `forge.config.cjs`
ships `ts_backend/`, `pyproject.toml`, `uv.lock` as `extraResource`, and
`app/runtime/` (embeddable CPython 3.13.15 + light deps + the pure-Python
`llamafactory` package copied from `.venv`) **only if it exists at packaging
time** — it is git-ignored and built manually by
`scripts/build_runtime.ps1`. Heavy torch/bitsandbytes/training closure
(~2.9 GB CUDA) downloads on first use into app data (§3.2 runtime_setup).
No code signing. Clean-machine verification is still open (DESIGN §7).

### 3.6 Dependency pins

- Python: exactly CPython **3.13.15** via `uv sync --locked --python
  3.13.15`; `requires-python >=3.11` floor. `app/uv.lock` committed.
- LlamaFactory pinned **by git commit**
  `1dd33bae0f560f05549a9fd9a9492348ee2589a6`, never edited, shipped as a
  copied package in `runtime/` for packaged builds.
- `torch==2.11.0+cu128` explicitly indexed (plain pip on Windows silently
  resolves CPU torch — documented in `pyproject.toml`).
- Electron `^38.1.2`, Forge `^7.8.1`.

## 4. Slice status vs DESIGN §8 (actual at HEAD)

| Slice | Status | Evidence |
|---|---|---|
| 0 Walking skeleton | ✅ done | token/IPC proxy/CSP, node test boots real backend |
| 1 Computer check | ✅ done | hardware/preflight/settings, Machine Sense, simulated-profile tests |
| — Packaging spike | ✅ implemented, ⚠️ clean-machine unverified | embeddable CPython + first-run runtime + spike endpoint |
| 2 Import data | ✅ done | streaming import, split rule, conflict rule, limits (§3.2) |
| 3 Goal + model | ✅ done | allowlist catalog, recommend, resumable downloads, HF token store |
| 4 Train | ✅ done (with P0s below) | subprocess `run_exp`, stop-file callback, preflight, resume, reconcile |
| 5 Compare | ✅ done | base-vs-tuned subprocess, F1 scoring, held-out-once (modulo race, P1-8) |
| 6 Export/use | ❌ not started | Library screen is badged sample data; no export endpoints; eval reuses output dir as adapter dir implicitly |
| 7 History/diagnostics | ◐ partial | runs persisted + Runs screen; no diagnostics bundle, no Projects entity |
| 8 Installer/first-run | ◐ partial | builds and runs here; manual `build_runtime.ps1` prerequisite, unsigned, no clean-VM proof |

UI mode: persisted `mode: simple|advanced` setting exists, but per the
frontend-restore plan it no longer hides nav or changes the landing page
(Projects is landing; sidebar always fully visible; Guided is one item).

## 5. Subsystem notes

### 5.1 Training (`training/jobs.py`, HEAD)

Flow: `start_job` validates (catalog model, stem sanitized against
`/\..`) → tier preset + allowlisted overrides only (epochs 1–3, LR ∈
{2e-5…2e-4}, cutoff ∈ {128…2048}, quant ∈ {4/8/none}) → `preflight`
(model downloaded, dataset rows > 0, disk ≥ size+2 GB, free VRAM ≥ 0.7×est,
free RAM ≥ 1 GB, no other running job) → insert `runs` row (`starting`) →
spawn `sys.executable runner.py job.json` where the runner is a **string
template written to the job dir at runtime**, importing
`llamafactory.train.tuner.run_exp` + our `StopFileCallback`. A daemon
watcher thread records exit status; failure text is classified by log
substring (OOM / ENOSPC / crashed). Progress = parse `trainer_log.jsonl`
(last 50 loss lines), steps/ETA computed from row count × preset.
`reconcile()` at boot marks `running/starting` → `interrupted`.
Resume inserts a **new** `runs` row (`resume_of`, same output/log paths)
and re-spawns with explicit `resume_from_checkpoint`.

`build_train_args` (HEAD): SFT LoRA (LF default), `logging_steps=1`,
`save_strategy=steps`, `report_to=[]`, `overwrite_output_dir: True` always,
`resume_from_checkpoint` when resuming. **No** `gradient_checkpointing`,
bf16/fp16, eval dataset, `finetuning_type`, `lora_rank` (LF defaults apply),
no `CUDA_VISIBLE_DEVICES` pinning, no `LLAMABOARD_*`/`WANDB_DISABLED` env
in the job (inherits backend env minus `PYTHON*`). `StopFileCallback`
subclasses `TrainerCallback` (required — transformers v5 calls every
`on_*`), sets only `should_training_stop` in `on_step_end`.

### 5.2 Evaluation (`evaluation/compare.py`, HEAD)

`ask_question` / `score_split` spawn a generated runner subprocess that
loads base model (4/8-bit via bitsandbytes when the run used it and CUDA is
available, `trust_remote_code=False` everywhere), generates base answer,
wraps `PeftModel` with the adapter from `run.output_dir`, generates tuned
answer. This **bypasses LlamaFactory `ChatModel` entirely** (transformers +
peft direct — pragmatic, but a DESIGN deviation, §6 P1-2). Held-out-once:
stored score returned if present; else runner runs and upserts. Validation
re-scores overwrite. No mutual exclusion with training (GPU contention
possible), stage dir = `evaluation/run-<int(time.time())>` (same-second
collision), `subprocess.run(timeout=1800)` in a threadpool thread.

### 5.3 Models

Catalog (all ungated, revision-pinned): Qwen2.5-0.5B/1.5B/3B/7B-Instruct,
Mistral-7B-Instruct-v0.3. Mistral entry is inflated: HF serves both
`consolidated.safetensors` **and** sharded `model-*.safetensors`, and
`build_model_catalog.py` sums all siblings → 29.0 GB download and
`est_4bit_gb = 11.45` (double-counted). Fix the generator to exclude the
consolidated copy (or the shards), regenerate + snapshot.

## 6. Findings (prioritized, HEAD `d4fb063`)

### P0 — fix before building more on top

1. **Orphaned job subprocesses on graceful quit.** `_current_proc` is
   assigned but never terminated anywhere (`grep` confirms). Backend
   shutdown (`/v1/system/shutdown` → uvicorn exit) does not stop/watch-kill
   the training child; main's `shutdownBackend()` only `taskkill /T`s if
   the backend fails to exit within 2 s — i.e. precisely *not* in the
   graceful case. Result: quitting the app mid-training leaves a Python
   training process holding the GPU, while `reconcile()` on next boot marks
   the run `interrupted`. Eval subprocesses (`subprocess.run` in threadpool)
   have the same problem. **Fix:** backend shutdown path must terminate job
   trees (psutil/`taskkill /T`), or main must always tree-kill the backend
   pid after graceful exit; ideally both. Add a test that spawns a dummy
   job, shuts down, asserts no child survives.
2. **Pause/stop may silently lose unsaved progress.** `StopFileCallback`
   sets only `should_training_stop`; DESIGN §0.4c's verified recipe also
   sets `should_save=True` (and epoch-stop) so a checkpoint is written at
   the stop step. Committed code dropped it: progress since the last
   `save_steps` boundary (10–20 steps) is lost, and if no checkpoint
   exists at all, `resume_job` re-spawns with `resume_from_checkpoint=None`
   + `overwrite_output_dir=True` — a silent restart-from-zero presented to
   the user as "continue where it left off". **Fix:** set `should_save`
   in the callback; in resume, if no checkpoint exists, say so plainly
   (or create the first checkpoint differently). Note `test_stop_callback`
   only asserts `should_training_stop`.
3. **`_latest_checkpoint` sorts lexicographically.** `sorted(glob,
   key=p.name)[-1]` returns `checkpoint-9` over `checkpoint-10` once ≥10
   checkpoints exist. Fix: sort by integer suffix. Untested today.

### P1 — architectural debt / correctness

4. **No engine adapter.** DESIGN §1.1 mandates one module
   (`engine/llamafactory_adapter.py`) as the only LlamaFactory importer.
   Reality: `run_exp` imported inside a *string template* in `jobs.py`,
   `llamafactory.cli.main` bootstrapped via `-c` string in
   `runtime_setup.py`, and evaluation bypasses LF entirely. The
   sys.path/env construction for subprocesses is copy-pasted in three
   places (`jobs._spawn`, `compare._run_runner`,
   `runtime_setup.run_spike_training`) — already a drift hazard.
   **Fix:** one `subprocess_env`/runner helper (the concurrent WIP appears
   to be starting exactly this — `system/subprocess_env.py`).
5. **Preflight trusts client-supplied tier/VRAM.** `start_job` takes
   `tier` from the request (Advanced UI exposes a free select, defaulting
   to whatever the last hardware read said); backend never re-measures or
   cross-checks `classify()`. A client can request the `high` preset on a
   4 GB card; only the 0.7×VRAM free-memory blocker catches the worst
   cases. Same for `models/recommend` (client-sent `vram_gb`).
   **Fix:** measure server-side in `start_job` preflight; treat client
   tier as a hint capped by measured tier.
6. **No dataset registry; UI state is session-memory.** Datasets exist
   only as files keyed by *stem* (re-import of same-stem file silently
   overwrites). There is no list/detail endpoint, so after an app restart
   the renderer forgets the dataset (`data.state.result` is in-memory;
   Guided falls back to "add data"), and Advanced Runs requires typing
   the stem by hand. `models.installedRepo()` similarly picks the
   *first* downloaded model. **Fix (slice 6/7 territory):** `datasets`
   table (stem, original path, counts, split sizes, created) + list
   endpoint; UI rehydration from it. Until then this is the biggest
   "survives restart" gap after training itself.
7. **Model download integrity is size-only.** Completion = file exists
   with catalog size; no sha256 (catalog generator records only sizes).
   A corrupt-but-right-size file passes and fails later inside the
   trainer. Runtime wheels already do this properly — mirror it: record
   sha256 per file in the catalog (HF API exposes it via `blobs=true`?
   verify), check after download, same for the size-skip path.
8. **Held-out-once is racy; eval has no GPU mutual exclusion.**
   `score_split` check-then-run-then-upsert without a lock: two concurrent
   held-out scorings both see "not scored", both run inference, second
   upsert overwrites — the split was effectively scored twice. Eval can
   also start while training is running. **Fix:** per-run lock (or a
   claim-row transaction) around scoring; refuse eval while a job is
   running (plain-language error).
9. **OOM → lower-preset offer is unimplemented.** `presets.lower_preset()`
   exists but is never called; `classify_failure` returns `None` as the
   offer in all branches (its docstring promises otherwise); UI resume
   reuses the same preset. DESIGN §3.1/§5 requires offering the next-lower
   preset **and asking first**. Wire: classify → persist offer on the run
   → UI prompt → resume with lowered preset as a new row.
10. **Packaging is not reproducible from a clean checkout.** `npm run
    make` without first running `scripts/build_runtime.ps1` silently
    ships an installer with **no bundled Python** (`forge.config.cjs`
    only adds `runtime/` extraResource `if exists`). `main.pythonPath()`
    then falls back to searching `.venv`/system `python` — on a clean
    machine the packaged app starts no backend. The stale comment in
    `forge.config.cjs:20-24` ("does not bundle a Python interpreter")
    hides this. **Fix:** build script step in `package`/`make`
    (prepackage hook that fails loudly if `runtime/python/python.exe`
    is missing), fix the comment, and do the clean-VM verification
    DESIGN §7 demands. Note `build_runtime.ps1` also pins light-dep
    versions by hand (`fastapi==0.165.0 …`) — drift risk vs `uv.lock`.
11. **Training args diverge from the verified recipe in quiet ways.**
    (a) `overwrite_output_dir: True` always — disables LF's auto-resume
    (`get_train_args` only auto-detects when overwrite is false), so
    resume correctness hangs entirely on the explicit
    `resume_from_checkpoint` arg (verified in LF source: explicit arg is
    kept for SFT). DESIGN §0.4c's verified path used *no* overwrite.
    (b) No `gradient_checkpointing`/`bf16` despite tier docs promising
    them — 4-bit training currently runs with LF/HF defaults (fp32 compute
    path for nf4 unless specified), which is slower and heavier than the
    Machine Sense estimates assume. (c) The validation split is never
    used *during* training (no `eval_dataset`), despite slice 2
    registering `{stem}_validation` "for later evaluation" — evaluation
    instead re-infers from files in `compare.py`. Decide deliberately;
    document either way.
12. **Split-brain storage roots** (§3.3). Pick one root: make
    `data_directory` the single app-data root (DB included, with a
    migration/move story) or rename/re-scope the setting to datasets
    only and fix UI copy + preflight disk accounting. Also
    `resolve_data_dir()` ignores `data_directory` even for disk-free
    reporting (`hardware.collect_disk` reports both — fine — but
    `jobs._free_disk_bytes` and model-download disk checks measure
    different roots than where their bytes land).

### P2 — cleanup / drift / hardening

13. **Stale docs.** `README.md` ("Status+Settings wired, rest hidden")
    and DESIGN.md header (Slices 2–8 unstarted) are wrong at HEAD;
    `forge.config.cjs` limitation comment likewise. Update README slice
    status + this audit's §4 as the interim truth. Root `WEB/assets/`
    is an untracked empty leftover; `docs/training-run1-trainer_log.jsonl`
    is a stray artifact in docs.
14. **Drop or gate the spike endpoint** for release builds
    (`POST /v1/system/runtime/spike-training` + its IPC route): it
    `rmtree`s a staging dir and runs a full training subprocess. Useful
    dev proof, wrong product surface.
15. **UI caches not invalidated on backend restart.** `app.js` handles
    `backend_exit` by invalidating machine/settings state, but
    `models.state.catalog/recommendation` and `training.state.job` caches
    survive (catalog is cached forever per session — fine until a catalog
    regeneration or download-state change).
16. **Pollers lack generation guards** (training/models/runtime timers
    check DOM presence but keep firing across route changes; they stop
    on terminal states or backend-restart exceptions). Acceptable now,
    but an SSE/push design (DESIGN §2/§3) was never built — update
    DESIGN or build it; don't leave both half-true.
17. **Handler validation quirks:** `isinstance(True, int)` passes the
    `job_id`/`run_id` checks in stop/resume/eval handlers; error envelope
    is `{code,message}` except training errors which add `blockers`;
    no `Idempotency-Key` anywhere (DESIGN §3). Minor, but tighten when
    next touching `app.py` — ideally split `app.py` per feature as
    DESIGN §1.1 intended instead of growing the monolith.
18. **Backend imports bitsandbytes in-process** (`bitsandbytes_state`
    actually imports the module on every hardware collection, cached by
    `sys.modules`). It works, but it couples backend startup/memory to a
    heavy native lib before first-run install — the pre-install path is
    handled (import failure → honest state). Prefer `find_spec` +
    subprocess probe if VRAM pressure ever bites at detection time.
19. **`settings` path validation is permissive:** any absolute path with an
    existing anchor passes (e.g. `C:\Windows\…`, UNC-ish anchors) — no
    symlink/reserved-name/confinement checks DESIGN §6 asks for. Threat
    model is local-only behind the token, so severity is low; tighten
    when the storage-root decision (P1-12) is made.
20. **HF token lifetime:** token is set in main's env and inherited by
    *all* backend/job subprocesses (training, eval children included).
    Scope it: pass only to the model-download path.
21. **Unbounded `hardware_snapshot` growth** and GET-with-side-effects
    (§3.2): sample-and-thin (e.g. keep last row per tier/verdict, or
    prune to N) or move snapshotting to preflight/start events only.

### Deliberate deviations to ratify or revert in DESIGN.md

- API prefix `/v1/system/*` for everything vs DESIGN §3 groups (§3.2).
- Polling vs SSE (§6 P2-16).
- Evaluation via transformers/peft vs LF `ChatModel` (§5.2).
- Simple/Advanced mode no longer hides navigation (frontend-restore plan).
- Training `overwrite_output_dir=True` + explicit resume vs DESIGN §0.4c
  recipe (P1-11a — needs a measured re-verification, not just a doc edit).

## 7. What is genuinely good — don't break

- Token never reaches renderer; IPC allowlist is real enforcement in main;
  CSP doubled (meta + header); sandbox/contextIsolation on.
- Forward-only migrations with audit table; boot aborts if storage is bad;
  `runs` reconcile on boot is honest (`interrupted`, never fake-resumed).
- Runtime manifest: machine-generated, sha256-pinned, drift-tested,
  resumable, driver-aware, consent-before-network in UI.
- Model catalog: allowlist-only downloads, revision-pinned, generated
  from LF `SUPPORTED_MODELS` + HF API with drift tests.
- Dataset import: streaming, zip-bomb guards, conflict rule, dedupe
  *before* split (no leakage), original file untouched.
- Machine Sense: thresholds single-sourced, unverified enforced in code,
  tiering provably independent of GPU name (test exists).
- UI: sample data badged/disabled and test-guarded; real screens use real
  data only; stderr/log tails escaped before `innerHTML`.
- Subprocess discipline: `shell=False`, arg arrays, `stop file → callback`
  (concept correct — P0-2 is about the missing `should_save`).

## 8. Recommended next order for the receiving agent

1. `git status` — reconcile the concurrent WIP (jobs/presets/db +
   `artifacts.py`/`subprocess_env.py`); get `lint:python` green again.
2. P0-1 orphan-process fix + test (unblocks trusting quit-during-training).
3. P0-2 `should_save` + honest no-checkpoint resume; P0-3 checkpoint sort.
   Re-verify pause→resume on the RTX 2050 rig (command + output, per
   DESIGN §10 house rules) before claiming it.
4. P1-4 subprocess-env/runner consolidation (finish what the WIP started);
   P1-5 server-side tier measurement in `start_job` preflight.
5. P1-9 OOM lower-preset offer (backend field + Guided prompt).
6. P1-10 packaging reproducibility (fail-loud prepackage) + clean-VM run.
7. Slice 6 (export adapter→merged preflight, Library from real runs) —
   storage decision P1-12 and dataset registry P1-6 should land with or
   just before it, since Library/Export need the registry.
8. Docs pass: README + DESIGN.md status banners, CSP-sync note, and
   ratify/revert the §6 deviation list.
9. P1-7 catalog sha256 + Mistral double-count fix (one generator change,
   regenerate both artifacts, let drift tests prove it).

## 9. Runbook (verified commands)

```powershell
cd app
uv sync --locked --python 3.13.15     # backend venv (app\.venv)
npm ci
npm start                              # dev app (uses .venv; runtime/ optional)
npm test                               # node integration + pytest
npm run test:node                      # boots real backend over HTTP
npm run test:python                    # 126 tests
npm run lint:python                    # ruff ts_backend + tests/python
npm run check                          # node --check on Electron/UI sources
scripts\build_runtime.ps1              # REQUIRED before packaging: app\runtime\
npm run make                           # installer → app\out\make\
```

Ad-hoc backend: `python -m ts_backend` needs `TS_TOKEN` env (and honors
`TS_PORT`, `TS_DATA_DIR`, `TS_PYTHON`, `TS_HF_TOKEN`). Packaged builds run
the bundled interpreter with `-I`; dev runs get `PYTHONPATH=app/`.

House rules carried from DESIGN §1.1 / handoff (still in force): claim only
what was run (show command + output); no fake data outside badged
`sample-data.js`; ask before pushing, deleting, or adding heavy deps;
small commits; unbuilt features stay visible-but-badged per the restore
plan, not re-hidden.
