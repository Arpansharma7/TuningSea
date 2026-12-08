# TuningSea — Architecture

> Companion documents: `CODEBASE_AUDIT.md` (2026-12-09 audit + evidence),
> `docs/TECHNICAL_DEBT.md` (prioritized register), `docs/DESIGN.md`
> (product/design source of truth and slice history), `docs/adr/` (decisions).
> This document describes the system **as built** at the Slice 7 change set.

## 1. System context

TuningSea Studio is a Windows desktop app for local fine-tuning: prepare a
dataset, pick an allowlisted base model, configure by measured computer tier,
train with LlamaFactory in a subprocess, compare base-vs-tuned answers, score
validation/held-out splits, chat with/export saved adapters, and browse run
history with privacy-safe diagnostics. Everything runs on the user’s machine;
the only network use is consented downloads (models, first-run runtime).

```
┌──────────────────────────── Electron app ────────────────────────────┐
│  Renderer (sandboxed, CSP)          ui/*.js  window.TS.* namespaces │
│        │  named helpers only (no token, no fetch)                    │
│  Preload bridge                     preload.cjs (contextBridge)       │
│        │  ipcRenderer.invoke('ts:request' | 'ts:saveToken' | …)        │
│  Main process                       main.cjs                           │
│    • per-launch 256-bit token (memory only)                           │
│    • route allowlist + per-route query validation + sender check      │
│    • safeStorage HF token; backend spawn/restart/shutdown             │
│    • powerSaveBlocker while training                                  │
└──────────────┬───────────────────────────────────────────────────────┘
               │ HTTP 127.0.0.1:<random port> + Bearer token
               │ Host/Origin validated; binds localhost only
┌──────────────▼───────────────────────────────────────────────────────┐
│  FastAPI backend                      ts_backend/app.py (transport)   │
│    security middleware → thin handlers → feature services             │
│    datasets/  models/  training/  evaluation/  exports/  history/     │
│    system/ (hardware, settings, runtime)  storage/db.py (SQLite v4)   │
└──┬───────────────┬──────────────────┬────────────────────────────────┘
   │ subprocess    │ subprocess       │ subprocess (all via runner_env:
   │ training      │ inference        │ secret-free env, trust_remote_code
   │ (run_exp)     │ (transformers)   │ =False everywhere)
   ▼               ▼                  ▼ merged export (LlamaFactory)
  LlamaFactory pinned by git commit 1dd33bae… (never modified)
```

## 2. Trust boundaries

1. **Renderer → preload:** named helpers only; no generic `request()`, no
   `ipcRenderer`, no token, no Node APIs. Ids are URL-encoded in preload;
   main re-validates.
2. **Preload → main:** every handler first asserts the trusted main-frame
   sender (`main.cjs:assertTrustedSender`). Main enforces an exact
   method+path allowlist (`IPC_ROUTES`), per-route query rules (Section 4),
   body shape/size caps, per-route timeouts, and a 5 MB response cap.
   Shutdown and the HF-token push endpoint are **main-only** direct fetches,
   deliberately absent from the allowlist and preload.
3. **Main → backend:** Bearer launch token + `Host: 127.0.0.1:<port>` +
   Origin/Referer checks in FastAPI middleware. Docs/OpenAPI disabled.
4. **Backend → subprocess runners:** `system/subprocess_env.runner_env`
   strips every `PYTHON*` and `TS_*` variable (including both tokens) and
   sets only `PYTHONUTF8`, `PYTHONPATH`, `TS_RUNNER_PATHS`. Runners write
   JSON payload files; `trust_remote_code=False` everywhere.
5. **DB → filesystem:** stored paths are untrusted input. Anything that
   reads/writes runner-chosen paths checks containment under the two runs
   roots (`artifacts.contained_run_path` and equivalents in resume/eval/
   exports) or the dataset stem rule (`datasets.import_data.validate_dataset_stem`).

## 3. Backend modules

| Module | Responsibility | Notes |
|---|---|---|
| `app.py` | Boot sequence, security middleware, ~40 thin routes, error envelope | Boot order is load-bearing: initialize → runtime path → reconcile jobs/scores/exports → export worker |
| `storage/db.py` | SQLite schema v4, forward migrations, per-call connections (WAL, FK on) | No ORM; services own their SQL |
| `system/` | `hardware` measure+persist, `machine_sense` classify (JSON thresholds, unverified), `settings` validated KV, `runtime_setup` first-run downloads + manifest, `subprocess_env`, `health` | `runtime_setup.PACKAGES` loads the generated manifest at import |
| `models/` | `catalog` allowlist (lazy), `download` threaded resumable downloader with sha256 verification + live HF-token override | Gated models need the token; in-memory only |
| `datasets/import_data.py` | Streaming CSV/JSON/JSONL/Excel import, cleaning, deterministic splits, fingerprints, the shared stem rule | Original file untouched; zip-bomb guards |
| `training/jobs.py` | Run state machine + DB, preflight, tier cap (server-measured), `run_exp` subprocess, stop-file callback (`should_save`), pause/resume with containment, reconcile + orphan termination | Hub module; imported by evaluation/exports (no cycles) |
| `evaluation/compare.py` | Base-vs-tuned subprocess inference, token-F1 scoring, held-out scored exactly once via atomic DB claim | GPU single-tenancy via inference lock |
| `exports/service.py` | Single worker queue, adapter copy / merged subprocess, staging→rename publish, fingerprint re-assertion | Busy-arbitration reads evaluation state (lazy import) |
| `history/` | **Slice 7, read-only:** `service.py` derived projects/history/detail/best-validation; `diagnostics.py` redacted zip bundle | No new schema; mirrors (not imports) training progress math to keep torch out of the read path |
| `artifacts.py` | Adapter allowlist/digests, runs-roots containment | Shared by training/eval/exports/history |

## 4. IPC route & query contract

Main’s allowlist is the enforcement point; preload exposes matching named
helpers; `ui/api.js` is the only renderer bridge talker. Query strings are
validated **per route** in main:

- `GET /v1/system/history/runs` — optional `limit` (≤200), `offset`, `status`,
  `tier`, `repo_id`, `dataset_stem`, `query`; each key once; values limited to
  URL-encoded-safe characters; total ≤1024 chars.
- Id routes (`training/job`, `evaluation/scores`, `exports/item`,
  `history/runs/item`, `exports?run_id=`) — exactly one numeric id pair.
- Every other route — no query string at all.

Adding a route requires, in order: backend handler → `IPC_ROUTES` entry →
preload helper → `api.js` method → Node/Pytest coverage. See `CONTRIBUTING.md`.

## 5. Persisted state machines

All lifecycle state is persisted and transitions are compare-and-swap
(`BEGIN IMMEDIATE` where check-then-insert matters):

- **Runs:** `starting → running → stopping → paused/stopped/completed/
  failed/interrupted`. Resume never mutates a row — it creates a new row
  linked by `resume_of`, keeping history append-only. Boot reconcile marks
  leftovers `interrupted` and terminates verified orphan runners (exact
  `/runs/<id>/runner.py` argv match before any signal).
- **Evaluation scores:** `running` claim → `succeeded/failed`; held-out is
  claimed at most once across crashes/retries (stale claims reconcile to
  `failed` and may retry without burning the held-out split).
- **Exports:** queued → validating → running → verifying → completed/failed/
  cancelled, published by staging-dir rename with fingerprint re-assertion.

## 6. Storage roots (ratified split)

- **Managed** (`storage.db.resolve_data_dir()`, `%LOCALAPPDATA%\TuningSea` or
  `TS_DATA_DIR` in tests): SQLite DB, settings, hardware snapshots, downloaded
  models, first-run runtime.
- **User artifacts** (settings `data_directory`): datasets, new run outputs,
  exports, diagnostics bundles.
- Legacy absolute run paths under the managed root remain valid everywhere
  (containment accepts both roots; paths are never rewritten).

## 7. Packaging & first-run runtime

- The installer (Electron Forge/Squirrel) ships the asar plus
  `extraResource`: `ts_backend/`, `runtime/` (embeddable CPython 3.13.15 +
  light locked deps + bundled LlamaFactory package), `pyproject.toml`,
  `uv.lock`. `forge.config.cjs` hooks gate packaging on a **complete**
  runtime and the exact interpreter version.
- Packaged main spawns the bundled interpreter isolated (`-I`, `_pth` paths);
  dev uses `.venv` with explicit `PYTHONPATH`. Heavy deps (torch trio,
  bitsandbytes, transformers/peft/trl/datasets/accelerate closure) download
  on first use per `ts_backend/config/runtime_manifest.json` — generated
  from `uv.lock`/indexes by `scripts/update_runtime_manifest.py`, sha256
  pinned, marker-filtered to cp313.15/win_amd64, with size consent before
  any network use. The runtime survives updates via a sha256-keyed marker.
- Build installer: `uv sync --locked --python 3.13.15` →
  `scripts\build_runtime.ps1` → `npm run make` (see `CONTRIBUTING.md`).

## 8. Explicitly do not refactor (without new evidence)

1. Do not flip runner `sys.path` precedence (the insert-loop reversal vs
   `PYTHONPATH` order) without a packaged embeddable-interpreter proof;
   extract `runner_paths()` verbatim first (TD-02).
2. Do not import `training.jobs` (or its transformers chain) from the
   read-only history view; the mirror is protective (TD-12).
3. Do not split `app.py` into routers as cosmetics; extract the JSON-body
   helper and error-blockers plumbing instead (TD-01).
4. Do not restart the backend on HF-token save, and do not add shutdown or
   hf-token endpoints to `IPC_ROUTES` — main-only direct fetch is the pattern.
5. Do not convert the renderer to ES modules/a bundler, and do not replace
   module singletons with DI — fix races locally with sequence/epoch guards.
6. Do not perform migration surgery (atomicity, TD-07) bundled with feature
   work; land it test-first.

## 9. Frontend architecture

Classic scripts under `window.TS.*`, load order in `index.html` is the module
system (`strings.js` → `sample-data.js` → `api.js` → `helpers.js` → feature
modules → `screens.js` → `app.js`). Guided/Simple and Advanced share the same
backend/API/state; Simple-mode wording lives only in `ui/strings.js`.
Async screens use generation guards (`helpers.bumpGeneration/isStale`);
long operations use busy flags + poll epochs. All backend-derived strings are
escaped via `h.esc()`; toasts/statuses use `textContent`. Progress is polled
(training 2 s, downloads/runtime 1–1.5 s), not SSE. `localStorage` holds the
theme only.
