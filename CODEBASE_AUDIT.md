# TuningSea — Codebase Audit (2026-12-09)

> Snapshot: branch `feat/restore-original-frontend`, HEAD `ddc0973` plus the
> uncommitted Slice 7 + hardening change set described below (this audit was
> written against that working tree, then the tree was committed in logical
> commits — see `git log`). Five independent read-only specialist audits were
> run (architecture, Python maintainability, Electron/frontend security,
> testing/quality infrastructure, packaging/dependencies/documentation) and
> every finding was re-verified against the live tree before action.
> Prior audits (`docs/system-arch-audit.md`, `docs/handoff-to-active-session.md`,
> snapshot `d4fb063`) are superseded by section 6 of this document.

## 1. Executive summary

TuningSea is a local-first Electron + FastAPI desktop app in good structural
health: a sandboxed renderer talks only through a named preload bridge to
Electron main, main proxies an explicit route allowlist to a token-guarded
`127.0.0.1` backend, and all heavy work (training, inference, export) runs in
separate subprocesses with a secret-free environment. Persisted state machines
(runs, evaluation scores, exports) use compare-and-swap transitions and are
reconciled honestly at boot.

Slice 7 (history & diagnostics) is complete in this change set. The audit
found **no remotely exploitable issue** and no defect that would block Slice 8.
It did find one certain functional regression (HF token never reaching the
running backend), several defense-in-depth gaps in Electron main, a handful of
proven one-line Python defects, and packaging reproducibility drift. All
high/medium items are fixed in this change set; the remainder is recorded in
`docs/TECHNICAL_DEBT.md` with owners-by-area and smallest next steps.

**Verified evidence (this machine, Windows 11 Home, RTX 2050 4 GB — not a
clean machine):**

| Check | Command | Result |
|---|---|---|
| Syntax (18 files incl. `forge.config.cjs`, `ui/history.js`) | `npm run check` | pass |
| Python lint | `npm run lint:python` | pass (ruff, all checks) |
| Python suite | `uv run pytest -q` | **220 passed**, 14 pre-existing torch warnings |
| Node integration suite | `npm run test:node` | **6 passed** (real backend over HTTP, ~54 s; cold dev-venv import ≈30 s of it) |
| Runtime build | `scripts/build_runtime.ps1` | pass; locked light deps installed, smoke import ok |
| Installer | `npm run make` | pass; `TuningSea-Studio-Setup.exe` 153,180,672 bytes |
| Packaged Slice 7 | CDP harness vs packaged exe, fresh app-data | **ALL PASS** (empty history, seeded project/filter/detail, log redaction, best-validation, diagnostics zip, schema 4) |
| Screenshots | `docs/screenshots/packaged-projects-history-{empty,detail}-1366x768-dark.png` | captured from the packaged app |

Not verified here (unchanged from prior slices): clean-machine/VM install,
code signing, a fresh real GPU training run in this session (Slice 4's
measured run stands), and macOS/Linux (Windows-only packaging).

## 2. Fixed in this change set

### Security / correctness

- **HF token reached only the next backend spawn** (`main.cjs` set its own
  `process.env`; the running backend kept its spawn-time env). Fixed with a
  main-only authenticated `POST /v1/system/hf-token` endpoint (deliberately
  not in `IPC_ROUTES`, no preload helper) storing the token in backend memory
  (`models/download.py:set_hf_token`), which subprocess runners already
  cannot inherit (`system/subprocess_env.py` strips `TS_*`).
- **No IPC sender validation.** All six `ipcMain.handle` handlers now require
  `event.sender === mainWindow.webContents` and a main-frame URL equal to the
  app `index.html` (`assertTrustedSender`, hoisted `indexUrl`).
- **History query loosening was not route-scoped.** Main now validates queries
  per route (history filter keys only on `GET /v1/system/history/runs`, each
  key once, total ≤1024 chars, `limit ≤ 200`; id routes keep the exact
  single-`id`/`run_id` digit form; all other routes reject queries), rejects
  bodies on GET, and caps serialized request bodies at 1 MB.
- **`powerSaveBlocker` leaked** when the backend died mid-training. Main now
  stops the blocker in `onBackendGone` (main owns it, main clears it).
- **Stored presets were parsed permissively by history/diagnostics.** Both now
  use the one strict `parse_stored_preset` (full key set + value allowlists);
  invalid rows report `preset: null, preset_valid: false`.
- **History/diagnostics read arbitrary DB paths.** `artifacts.contained_run_path`
  (shared with the existing eval/exports/resume pattern) now gates loss logs,
  adapter checks, checkpoints, log tails and diagnostics log sections to the
  two legitimate runs roots; out-of-tree rows degrade to empty, never read.
- **Dataset-stem rules disagreed** (import allowed spaces/non-ASCII; evaluation
  rejected them). One `validate_dataset_stem` now serves import, training,
  evaluation, history row-counts and fingerprints; `split_path` fails closed.
- **Resume containment** (already in WIP) re-verified: output/log/checkpoint
  paths must stay under a runs root.
- **Renderer race guards:** sequence counters in `history.js` loaders,
  `(seq, runId)` guards in Evaluation ask/score/loadScores and Library chat,
  so a late response can no longer render under a newly selected run/project.
- **Poll loops:** epoch tokens in training/models/runtime/library polls stop
  duplicate chains when a tick is in flight; transient backend restarts retry
  instead of silently killing the chain; terminal re-renders only happen on
  the owning route (no more clobbering unsaved Settings input).
- **Reentrancy guards:** training start (guided + advanced), dataset import,
  model download, runtime install, HF-token save (with empty-token pre-check),
  Evaluation/Library ask; mode persistence now checks the response and rolls
  back with a toast on failure.
- **Escaping uniformity:** remaining numeric interpolations escaped; preload
  id interpolations now `encodeURIComponent`-ed (main’s digit check remains
  the enforcement point).
- **CSP drift:** a Node test now asserts the `index.html` meta CSP and the
  main session CSP are identical modulo `frame-ancestors` (ignored in meta).

### Python defects (proven by execution)

- Orphan-PID identity check matched `runs/1` inside `runs/123/...` — now
  requires the exact `/runs/<id>/runner.py` argv suffix (regression test).
- `_query_id` 500’d on Unicode digits (`"²".isdigit()` is true) — now ASCII-only
  (HTTP regression checks in the Node suite).
- Model-download sha-mismatch cleanup could surface a raw Windows
  `WinError 32` when a status poll briefly held the file open — unlink now
  retries briefly and preserves the sha-mismatch error.
- Dead code removed: `read_rows`, `_score_lock`, `RUN_TERMINAL`,
  `_update_if_status`, history route aliases, `_PRESET_KEYS` alias; the
  `_parse_preset` wrappers collapsed into `parse_stored_preset`;
  `MERGED_REQUIRED_ANY` is now actually used. `conn` parameters in the history
  modules are typed `sqlite3.Connection`.
- `__main__` imports `create_app` inside its try block, so import-time
  failures (e.g. a corrupt runtime manifest) emit `TS_FATAL` instead of a
  traceback restart loop.

### Packaging / reproducibility

- Forge gate now requires a **complete** runtime (python.exe, `python313._pth`,
  bundled LlamaFactory, fastapi/uvicorn/psutil/openpyxl in site-packages) and
  executes the bundled interpreter to assert version **3.13.15**; the guard is
  exported with an injectable root and unit-tested.
- `build_runtime.ps1`: embeddable zip is SHA-256-pinned
  (`D1F04D99…A2CF`, verified by download) and downloaded with `curl -f`;
  missing LlamaFactory in `.venv` is now a hard error; light deps are no
  longer five hand-derived pins res​olved live — the script exports the full
  light closure from `uv.lock` (heavy stack pruned) and installs exactly
  those pins, checking `$LASTEXITCODE` after every step; smoke import now
  includes `openpyxl`.
- Runtime-manifest generator filtered lock packages by resolution markers for
  CPython 3.13.15/win_amd64 before picking wheels. This corrected three
  shipped pins: numpy 2.4.6→**2.5.5**, contourpy 1.3.3→**1.4.0**,
  networkx 3.6.1→**3.7** (snapshot + manifest regenerated). The one legitimate
  PyPI fallback (MarkupSafe, whose locked 2.1.5 has no cp313 wheel) is now
  explicitly allowlisted with provenance preserved in the manifest
  (`source: pypi-cp313-fallback`). Drift tests now cross-check every training
  entry against the lock, assert seeds ⊆ lock, and pin bitsandbytes to
  `pyproject.toml`.
- `npm run check` covers `forge.config.cjs` and the previously missed
  `ui/history.js` (the Slice 6 `library.js` omission recurred and is now
  also covered by Node-suite module lists).
- The Node harness `TS_READY` wait is 120 s: in the dev venv the backend
  legitimately takes ~30 s to import (transformers/torch chain via
  `training/jobs.py`); packaged builds use the light runtime and are
  unaffected. See TD-13.

## 3. Architecture assessment (summary)

Full detail in `ARCHITECTURE.md`. Dependency direction is healthy:
renderer → preload (named helpers) → main (allowlist + token) → FastAPI
transport → feature services → SQLite/filesystem; subprocess runners are the
only execution path for training/inference/export. `training.jobs` is a hub
imported by evaluation/exports without cycles. Deliberate non-refactors are
recorded in `ARCHITECTURE.md` §8 (do-not-refactor list) — notably: do not
flip runner `sys.path` precedence without a packaged proof, do not import
`training.jobs` from the read-only history view, do not split `app.py`
routers as a cosmetic exercise.

## 4. Testing assessment (summary)

191 → 220 Python tests, 4 → 6 Node tests, plus the packaged CDP harness.
Real-integration balance is good (real HTTP backend, real DB/filesystem/
worker for exports, real local HTTP servers for downloads). Remaining gaps
are prioritized in `docs/TECHNICAL_DEBT.md` (TD-07…TD-09): v1/v2 migration
chain tests, deeper reconcile/concurrency coverage, bundled-python (`-I`)
suite coverage, a type checker/coverage floor/CI gate.

## 5. Documentation corrections

- `README.md`: Projects is real derived history (no longer sample-badged);
  Library/exports/chat and history/diagnostics described; test descriptions
  corrected; `build_runtime.ps1` is now step 1 of the installer build;
  installer size re-measured (~146 MiB).
- `docs/DESIGN.md` banner: Slices 0–7 status corrected, the contradictory
  “spike-first / proposal” Phase-0 text explicitly marked historical, light
  deps list completed (`openpyxl`/`et-xmlfile`).
- `docs/system-arch-audit.md` and `docs/handoff-to-active-session.md` carry
  superseded banners pointing here.

## 6. Reconciliation of prior audits

Verified fixed before this change set (commits `8c01cfb`…`ddc0973`):
`should_save` + stop flags, server-side tier cap, gradient-checkpointing/
precision presets, packaging fail-loud (python.exe presence), numeric
checkpoint sort, orphan-process termination at shutdown, Mistral catalog
correction + file sha256 verification, storage-root decision, export-worker
DB-ready gate, schema-test derivation, export fingerprint re-assertion,
single-flight index scope, `runner_env` secret stripping. The handoff’s
“still missing `should_save`” note was already stale when reconciled.

Still open from prior audits: see `docs/TECHNICAL_DEBT.md` (OOM lower-preset
UI end-to-end, recommend-endpoint server-side tier, dataset registry table,
engine-adapter consolidation, spike endpoint removal, unbounded hardware
snapshots, clean-machine proof + signing = Slice 8).
