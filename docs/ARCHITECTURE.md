# TuningSea Studio — Architecture (as built)

Current-state reference. Decisions and history live in `docs/DESIGN.md`;
tasks in `docs/ROADMAP.md`; rules in `AGENTS.md`. Schema version is
single-sourced in `app/ts_backend/storage/db.py` (`SCHEMA_VERSION = 6`);
health reports the same value (CTL-STORAGE-01).

## Flow

```text
Renderer (app/ui/, classic scripts in index.html load order, CSP connect-src 'none')
  -> app/ui/api.js (only bridge talker) -> preload named helpers (app/preload.cjs)
  -> Electron main (app/main.cjs): exact IPC_ROUTES allowlist + per-route query
     rules + trusted-sender check; 256-bit launch token in memory only;
     HF token via safeStorage; backend lifecycle; power blocker
  -> HTTP 127.0.0.1 + Bearer (Host/Origin validated; health exempt from token)
  -> FastAPI transport (app/ts_backend/app.py, routes under /v1/system/)
  -> feature services -> SQLite + filesystem
Subprocesses        training, inference, merged export via runner_env
                    (secrets stripped, trust_remote_code=False)
Engine              LlamaFactory pinned by git commit (app/pyproject.toml,
                    app/uv.lock), shipped unmodified; heavy stack downloads
                    on first use from the sha256-pinned runtime manifest
```

Renderer modules hang off `window.TS.<feature>.state`; async screens use
generation guards, loaders use sequence counters, poll loops use poll epochs
(progress is polled, not SSE). Guided and Advanced share one backend, API
and state; Guided/Simple copy lives in `app/ui/strings.js` (jargon-scanned).
Every backend-derived string goes through `h.esc()` (`app/ui/helpers.js`).
Theme is the only `localStorage` item. Exactly one scrollable element
(the content pane) per screen.

## Backend services

| Package (`app/ts_backend/`) | Owns |
|---|---|
| `app.py` | FastAPI transport, auth/Host/Origin checks, error envelopes |
| `system/` | hardware + Machine Sense tiers, settings, runtime install, storage ops/move, subprocess env |
| `datasets/` | import (original untouched), cleaning accounting, deterministic splits, saved-dataset registry + measured insights |
| `models/` | catalog (`catalog.json`), recommendation, HF download with consent/progress/cancel |
| `training/` | presets (goal->preset validated), jobs state machine, estimate, tiny-stage runners |
| `evaluation/` | ask base-vs-tuned (transformers/peft subprocess), similarity + structure scoring, held-out scored exactly once |
| `exports/` | adapter export (idempotent, atomic publish), merged export subprocess, cancel |
| `history/` | run/project history, best-run (validation similarity only), privacy-safe diagnostics |
| `projects/` | real projects (schema v5): create/rename/archive/delete, active-project binding |
| `storage/` | SQLite connection, migrations, verified pre-v5 backup, too-new refusal |
| `security/`, `observability/` | token/Host/Origin validation; structured logs with dataset text redacted |

Persisted run/score/export state machines use compare-and-swap transitions
with boot reconciliation; resume creates a new run row inheriting the
source run's project. Effective training tier is capped by the
server-measured tier (measurement failure fails closed).

Storage split: managed app-data root (DB, models, downloaded runtime,
caches) vs user `data_directory` (datasets, runs, exports, diagnostics);
legacy absolute run paths remain valid under both roots. The data root is
chosen on first launch (`storage-location.json` pointer) and movable via
Settings (copy -> verify sizes + DB integrity -> switch -> remove old).

Packaging: the installer bundles embeddable CPython 3.13.15 + light locked
deps + the LlamaFactory package; torch/torchvision/torchaudio (cu128),
bitsandbytes, transformers 5.15.1, peft/trl/datasets/accelerate download on
first use into the app-data runtime folder (resumable, size consent first,
marker keyed by wheel sha256). Forge packaging fails loudly without a
complete `app/runtime/` (CTL-PKG-01). `app/NOTICE.txt` and
`app/licenses/LlamaFactory-LICENSE.txt` ship in the installer.

## Screen status (proof = file + test)

| Screen | Real (backend-connected) | Sample / Coming soon | Proof |
|---|---|---|---|
| Guided: computer | Hardware verdict, technical details, runtime install panel | — | `machine.js`, `runtime.js`; `test_machine_sense.py` |
| Guided: data | Import/template, summary, split rule | — | `data.js`; `test_import_data.py` |
| Guided: goal | Recommendation, model download (consent/progress/cancel); goal cards apply validated presets | — | `models.js`; `test_models.py` |
| Guided: train | Start (gated on verdict), progress/ETA, pause/resume, battery note | Pipeline labels inferred, not backend stages | `training.js`; `test_training.py` |
| Guided: try | Ask base-vs-tuned vs newest completed run in active project | — | `evaluation.js`; `test_evaluation.py` |
| Guided: save | Saved path/size, adapter export + status | GGUF/Ollama/Local API (Library) | `library.js`; `test_exports.py` |
| Projects | Real projects (create/rename/archive/delete, detail), runs history + detail, diagnostics save | — | `projects.js`, `history.js`; `test_projects.py`, `test_projects_binding.py`, `test_projects_migration.py` |
| Data | Dropzone/path import (inline on first run, otherwise behind one **Upload new set** action), saved-dataset registry + measured insights (length spread, vocabulary, quality score, previews) | — | `data.js`; `test_import_data.py`, `test_dataset_analysis.py` |
| Models | Catalog, fit estimate, quantization select, download panel | — | `models.js`; `test_models.py` |
| Runs | Start form, current job, loss chart, log, pause/stop/resume, one-click lighter preset after OOM | **GPU usage, GPU temperature** (TD-18) | `training.js` (OOM offer); `test_training.py` |
| Evaluation | Ask both models the same question (side-by-side answers), automatic validation + held-out score cards | — | `evaluation.js`; `test_evaluation.py` |
| Library | Saved versions, tuned-only chat, adapter + merged export, cancel | **GGUF, Ollama, Local API** | `library.js`; `test_exports.py` |
| Settings | Mode switch, HF token save, storage location/sizes/open/delete/move, keep-last-checkpoint, machine card | **Privacy toggles x4** (TD-17) | `settings.js`; `test_storage_ops.py`, Node storage HTTP test, storage e2e screenshots |

Rendered Coming soon:
GGUF/Ollama/Local API, GPU usage/temperature, privacy toggles x4.
`Math.random` appears nowhere in `app/ui`. Accepted deviations (documented,
not hidden): inference uses transformers/peft subprocesses instead of
LlamaFactory `ChatModel`; the similarity pass rule is token-F1 (exact or
F1 >= 0.5, UI-labelled "Average similarity"); automated tests fake the
real-model runner and the LF merged-export subprocess, so those two
real-model paths are code-inspected + packaged-smoke-tested, not CI-proven.

## Contract IDs (test traceability)

Stable IDs referenced by test-name prefix (`test_CTL_...`). Coverage is
informational only (no threshold).

| ID | Contract | Primary proof |
|---|---|---|
| CTL-AUTH-01 | Backend requires per-launch Bearer token (health exempt); empty expected token never matches | `test_CTL_AUTH_01_token_ok`, Node 401 sweep |
| CTL-AUTH-02 | Host exactly loopback with matching numeric port | `test_CTL_AUTH_02_host_ok` + Hypothesis |
| CTL-AUTH-03 | Origin/Referer absent or local http(s) only; look-alikes rejected | `test_CTL_AUTH_03_origin_ok` + Hypothesis |
| CTL-IPC-01 | Main allowlist + per-route query rules + trusted sender; shutdown/hf-token main-only | Node source + slice-1 HTTP tests |
| CTL-STORAGE-01 | Schema version single-sourced (health == DB); initialize idempotent | `test_CTL_STORAGE_01_initialize_*` |
| CTL-STORAGE-02 | DB newer than `SCHEMA_VERSION` refuses to open, never written | `test_CTL_STORAGE_02_*` |
| CTL-STORAGE-03 | Every `connect()` enables `PRAGMA foreign_keys` | `test_CTL_STORAGE_03_*` |
| CTL-DATA-01 | Import never touches original; kept+empty+dup+conflict = total; first answer wins | `test_CTL_DATA_01_*` |
| CTL-DATA-02 | Splits partition cleaned rows deterministically | `test_CTL_DATA_02_*` |
| CTL-TRAIN-01 | Effective tier never exceeds server-measured tier; failure fails closed | `test_CTL_TRAIN_01_cap_tier_*` |
| CTL-TRAIN-02 | Stop callback sets should_save + should_training_stop + should_epoch_stop | `test_CTL_TRAIN_02_stop_callback_*` |
| CTL-EVAL-01 | Held-out scored exactly once per run+artifact, across metrics/restarts | `test_CTL_EVAL_01_held_out_*` |
| CTL-EVAL-02 | Structure metric: valid JSON + required fields; extras tolerated | `test_structure_check_*` |
| CTL-EXP-01 | Adapter export idempotent and atomically published | `test_CTL_EXP_01_adapter_export_*` |
| CTL-HIST-01 | Best-run selection uses similarity validation only | `test_CTL_HIST_01_*` |
| CTL-GOAL-01 | Every Guided goal maps to a validated preset; unknown goals rejected | `test_goal_presets_*` |
| CTL-PKG-01 | Packaging fails loudly without a complete 3.13.15 runtime | Node forge-gate test |
| CTL-PROJ-01 | Project create/rename: name rules, NFC+casefold unique, known goal | `test_CTL_PROJ_01_*` |
| CTL-PROJ-02 | v4->v5 migration: verified `.bak`, one transaction, stem backfill | `test_CTL_PROJ_02_*` |
| CTL-PROJ-03 | Project delete: previewed sizes, exact modes, active/tampered refusals | `test_CTL_PROJ_03_*` |
| CTL-PROJ-04 | Binding: runs/exports stamp active project; import conflict rules | `test_CTL_PROJ_04_*` |
| CTL-PROJ-05 | Archive/unarchive + `active_project_id` lifecycle | `test_CTL_PROJ_05_*` |
| CTL-PROJ-06 | Diagnostics carry project counts only — never names/goals | `test_CTL_PROJ_06_*` |
