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
| Projects | Next-step + machine cards, **real derived history** (projects/runs/detail), diagnostics save | — | **New project** | `screens.js`, `history.js`; `test_history.py`, `test_diagnostics.py`, packaged Slice-7 harness |
| Data | Dropzone/path import, example, template, real summary/preview | **Datasets table** (`sampleBadge`) — saved-datasets list backend does not exist yet (TD-11) | — | `data.js`; `test_import_data.py` |
| Models | Catalog, fit estimate, quantization select (download param), download panel | — | — | `models.js`; `test_models.py` |
| Runs | Start form (model/dataset/tier/quant selects), current job, loss chart, log, pause/stop/resume | Loss caption now conditional on trend | **GPU usage, GPU temperature** rows | `training.js`; `test_training.py` |
| Evaluation | Ask both models, **Run test** (= validation scoring), validation + held-out score cards | — | — | `evaluation.js`; `test_evaluation.py` (Slice 5 REAL*) |
| Library | Saved versions, tuned-only chat, adapter + merged export, cancel | — | **GGUF, Ollama, Local API** format buttons | `library.js`; `test_exports.py` (Slice 6 REAL/REAL*) |
| Settings | Mode switch, HF token save (when a gated model exists), storage location, machine card | — | **Privacy toggles ×4** (local-only, telemetry, recovery points, temperature) | `settings.js`; Node slice-1 HTTP test |

Rendered **Sample**: only the Data datasets table (badged). Rendered **Coming
soon**: New project, GGUF/Ollama/Local API, GPU usage/temperature, privacy
toggles ×4. `Math.random`: none anywhere in `app/ui`.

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
FastAPI transport → feature services → SQLite v4 + filesystem. Training,
inference and merged export run in subprocesses via `runner_env` (secrets
stripped, `trust_remote_code=False`). Persisted run/score/export state
machines use compare-and-swap transitions and boot reconciliation; resume
creates a new run row. Storage split: managed app-data (DB/models/runtime)
vs user `data_directory` (datasets/new runs/exports/diagnostics); legacy
absolute run paths remain valid under both roots. Guided and Advanced share
one backend/API/state; Simple copy lives in `ui/strings.js`. Progress is
polled, not SSE. Decisions (formerly ADRs): (1) main owns token + allowlist;
(2) CAS persisted state machines; (3) split storage roots; (4) subprocess
runners, secret-free env; (5) derived projects, no new schema, validation-only
best-run; (6) installer bundles light runtime, heavy stack downloads first-use.

### Slice 8 — installer & first run (status)

- **First-run wizard (Guided):** Check your computer → (if parts are
  missing) “Getting your computer ready” with download size up front, plain
  resume wording, live percent + GB downloaded/total + estimated time left,
  Cancel, offline/disk messages from the backend, then “ready” re-render.
  Downloads resume from partial files.
- **Licenses/NOTICE:** `app/NOTICE.txt` (114 locked packages with versions +
  license names) and `app/licenses/LlamaFactory-LICENSE.txt` ship inside the
  installer (asar + `extraResource`); font OFL texts ship in `ui/assets/fonts/`.
  The project’s own code license is not yet chosen/recorded — see checklist.
- **Uninstall:** Squirrel `--squirrel-uninstall` stops the backend process
  tree first, then asks *Keep my models and data* (default) or *Remove…*
  (deletes managed app-data + Electron user-data; a custom Settings storage
  folder elsewhere on disk is never touched). **Updates** (`--squirrel-updated`)
  touch no app-data: downloaded runtime and models survive.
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

## 0. What was investigated

### 0.1 Actual repository layout (discovered, not assumed)

Workspace root `D:\07_development\TuningSea` (git repo `main`, commit `56aaa9e`):

```
TuningSea/
  README.md                         "Open WEB/index.html"; cd DESKTOP_APPLICATION; npm install; npm start
  WEB/                              web UI SOURCE: index.html, styles.css, app.js, assets/, README.md
  DESKTOP_APPLICATION/              Electron app
    main.cjs  preload.cjs  desktop-renderer.js  forge.config.cjs
    package.json  package-lock.json
    scripts/sync-ui.cjs
    ui/                             BUILD OUTPUT (tracked in git); produced by sync-ui.cjs
    out/                            Electron Forge build output
    another/LlamaFactory/           LlamaFactory, SEPARATE nested git repo
  ...
```

`DESKTOP_APPLICATION/another/LlamaFactory` — **[verified]** nested git repo, own `.git`,
commit `1dd33bae0f560f05549a9fd9a9492348ee2589a6`, `VERSION = "0.9.6.dev0"`
(`src/llamafactory/extras/env.py`), Apache-2.0 `LICENSE`. Currently an **untracked nested repo
inside `DESKTOP_APPLICATION/`** (`?? DESKTOP_APPLICATION/another/`); `git status` inside
LlamaFactory is clean; we did not edit or copy it. **HOWEVER this is risky:** Electron Forge
packages the whole app dir (`asar:true`, no exclusions today), so `another/LlamaFactory`
(**huge**) would be **committed by accident and packaged by accident.** 

**Decision (Phase-0, no move performed):** **LlamaFactory is a pinned dependency, NOT vendored
source.** Preferred: **not inside this repo or `DESKTOP_APPLICATION/` at all.** **Pin by git
commit `1dd33bae0f560f05549a9fd9a9492348ee2589a6`, NOT a version string** (checked-out
`VERSION="0.9.6.dev0"` is informational only; `0.6.dev0`-style pins are wrong). Reference as
**`llamafactory @ git+https://github.com/hiyouga/LlamaFactory@
1dd33bae0f560f05549a9fd9a9492348ee2589a6`** (or a **pinned wheel built from exactly that
commit**) + `uv.lock`, installed into our **own** pinned Python env (§7). **Never
`llamafactory==<version>`.** **If a local
checkout is kept for development, MOVE it OUT of `DESKTOP_APPLICATION/`** (e. sibling
`../third_party/LlamaFactory` or `../vendor/LlamaFactory`, outside the packaged app dir), as a
nested repo. **Either way:** add `.gitignore` entries (`another/`, `third_party/`, `vendor/`,
`**/LlamaFactory/`, `*.egg-info`, `__pycache__`, `.venv*`, `uv.lock` is committed), ensure
`git check-ignore`, **`git submodule`/`git-lfs` not required**, and **exclude it from
Electron Forge packaging** (`packageAfterPrune`, `ignore`, `asarUnpack`, `extraResource`
allowlist; verify packaged output contains no `LlamaFactory`/`another`). We ship **only a
`llamafactory` wheel built from pinned commit `1dd33bae0f560f05549a9fd9a9492348ee2589a6`
(or direct git-commit pin; **not version string**) + NOTICE + Apache-2.0 LICENSE**, never raw
source; **never edit LlamaFactory; ask first if a change is unavoidable.** Currently (Phase 0) it sits in
`another/` only because it was provided there; we have not moved it (no code).

LlamaFactory layout **[verified]**: `src/llamafactory/` with `cli.py`, `launcher.py`,
`train/`, `chat/`, `data/`, `model/`, `hparams/`, `extras/`, `webui/`, `api/`, `eval/`,
and experimental `v1/`; `data/` (incl. `data/dataset_info.json`); `examples/`; `tests/`;
`tests_v1/`; `requirements/`; `pyproject.toml`. `CLAUDE.md` at repo root is a one-line pointer
to **`.ai/CLAUDE.md`** **[verified]**. We use the **default v0** architecture; we do **not** set
`USE_V1` (**[read]** `cli.py::main`, `launcher.py::launch`; `USE_V1` would switch to
`llamafactory.v1.launcher`). v0 package layering per `.ai/CLAUDE.md`:
`api, webui > chat, eval, train > data, model > hparams > extras`.

### 0.2 TuningSea app — what works / what is broken

**[verified]** Node `v24.19.0`, npm `11.17.0`, Windows 11. `node_modules` present. Electron
`^38.1.2`, `@electron-forge/cli ^7.8.1`, maker-squirrel + maker-zip **[read]**.

Working:
- `npx electron-forge start` launches; `ELECTRON_ENABLE_LOGGING=1` shows renderer console;
  `app.whenReady` creates a `BrowserWindow` 1440x900, `contextIsolation:true`,
  `nodeIntegration:false`, `sandbox:true`, `autoHideMenuBar`, `loadFile(ui/index.html)`;
  `setWindowOpenHandler` denies new windows, opens https externally; `window-all-closed` quits.
  Preload exposes `window.tuningSeaDesktop` `{platform, versions{electron,chrome},
  selectDataset, selectStorageLocation}` via `contextBridge`; `main.cjs` handles
  `tuningsea:select-dataset` (openFile, filters jsonl/json/csv/txt) and
  `tuningsea:select-storage` **[read]**.
- Renderer renders (with `ui/` populated); **no Content-Security-Policy** — Electron logs
  *"Electron Security Warning (Insecure Content-Security-Policy)"* **[verified]**.
- `WEB/index.html` pulls Google Fonts (`fonts.googleapis.com`/`fonts.gstatic.com`) — a network
  call in a "local-only" app; breaks offline rendering; not currently blocked **[read/verified]**.

Broken:
- **`npm start` is broken.** `package.json` `prestart` runs `node scripts/sync-ui.cjs`, which
  **fails** with `ENOENT: no such file or directory, copyfile
  'D:\07_development\TuningSea\index.html' -> '...\DESKTOP_APPLICATION\ui\index.html'`
  (exit 1) **[verified]**. `prepackage`/`premake` run the same script.
- **`scripts/sync-ui.cjs` copies from the wrong folder.** **[verified]** It sets
  `desktopRoot = resolve(__dirname,'..')`; `projectRoot = resolve(desktopRoot,'..')` (=
  workspace root `TuningSea/`); then `copyFile('index.html'|'styles.css'|'app.js')` and
  `cpSync(projectRoot/assets -> ui/assets)`. But `index.html`, `styles.css`, `app.js`,
  `assets/` live in **`TuningSea/WEB/`** (or are already in `DESKTOP_APPLICATION/ui/`), not at
  workspace root. `Test-Path TuningSea\index.html` → `False`. READMEs disagree: root README says
  `WEB/`; `DESKTOP_APPLICATION/README` says "copied from the project root"; the task statement
  says UI in `ui/`. Source of truth should be `WEB/`.
- **Destructive failure order.** `sync-ui.cjs` first `fs.rmSync(uiRoot,{recursive:true,
  force:true})` then copies; on copy failure `ui/` is left **empty** **[verified]**; recovered
  with `git checkout -- DESKTOP_APPLICATION/ui`. Combined with the wrong source, a clean
  checkout + `npm start` cannot build. (`ui/` is tracked in git, hiding the bug.)
- **No backend.** No Python service, no `llamafactory` integration, no process management, no
  storage/schema, no tests, no CSP, no token auth. `npm` scripts only `sync:ui`, `start`,
  `package`, `make`. `package.json` `license: UNLICENSED`, no `extraResource`, no code signing,
  no `uv`/Python bundling. `forge.config.cjs` `asar:true`, no `asarUnpack`, no Squirrel
  hooks, no `electron-squirrel-startup`.
- **The UI is a mock.** `WEB/app.js` (+ synced `ui/app.js`) **[verified read]** uses
  `localStorage`, hard-coded `defaults`, fake projects/datasets/models/hardware
  ("RTX 3060", 12/32 GB, "VRAM 6.8/12 GB", GPU 94%, temp 71°C, Llama 3.1 8B / Qwen 2.5 7B /
  Mistral 7B / Gemma 2 9B, "164 MB adapter", loss curves, `setInterval` + `Math.random()`
  fake training progress, `state.training.progress += .35`, fake step counts, hard-coded
  `D:\TUNINGSEA`, `toast('Export prepared successfully')`, `window.confirm`, `window.toast`),
  fake `importDataModal` (no real import; desktop hook only fires a toast), hard-coded eval
  results, GGUF/Ollama export buttons that don't exist in the engine. `preload.cjs` `selectDataset`
  returns `{path,name}` only; renderer `desktop-renderer.js` shows a toast; nothing reads data.
  The task says explicitly these are fake; per "No slop" each fake value is removed as its
  slice lands; unbuilt features are hidden. The **visual design, routing, themes, a11y
  scaffolding and `data-action` contract are kept** (§1).
- **`sync-ui.cjs` mutates source of truth?** It injects `desktop-renderer.js` script tag into
  the copied `index.html`, and appends; re-running on already-injected output could double-inject
  if `WEB/` were itself the output — currently output is `ui/`. Note for slice 0 fix.
- **Encoding is fine; display wasn't.** `WEB/app.js`, `WEB/README.md` are **valid UTF-8**
  **[verified]**. `WEB/app.js` uses 5 non-ASCII chars: `°` U+00B0, `·` U+00B7, `…` U+2026,
  `→` U+2192, `✓` U+2713. The apparent "mojibake" (`�o"`, `A�`, `A�C`, `�?o…�??`) was
  **PowerShell `cp1252` console rendering**, not file corruption. **Lesson for the product
  [verified on `ChatModel` output too]:** write/read UTF-8 explicitly; render escaped UTF-8;
  don't rely on a `cp1252` console; backend emits UTF-8 JSON. Not a slice-0 source change.

### 0.3 LlamaFactory `CLAUDE.md` and test run

`.ai/CLAUDE.md` **[read]**: commands `make style`, `make quality`, `make test`, `make license`,
`make build`; `WANDB_DISABLED=true pytest -vv --import-mode=importlib tests/...`; `uv` preferred;
`USE_V1`; training flow; config system; key modules; `trust_remote_code` default **False**;
Python 3.11+; ruff line-length 119; Apache-2.0 header required on new files; v0 vs v1.

Environment for verification (created, **outside** LlamaFactory):
`D:\07_development\TuningSea\.venv-lf`, Python **3.13.15** (`uv venv --python 3.13`;
LlamaFactory `requires-python>=3.11`, supports 3.11–3.13 **[read pyproject]**).
**NOTE [verified]**: a plain `pip install`/`uv pip install` of LlamaFactory pulls **CPU-only
`torch 2.15.0+cpu`** on Windows. GPU requires CUDA torch from PyTorch's index. We installed
`torch==2.11.0+cu128 torchvision torchaudio --index-url https://download.pytorch.org/whl/cu128`
**[verified]**; `torch.version.cuda=12.8`, `torch.cuda.is_available()=True`,
device `NVIDIA GeForce RTX 2050`, `mem_get_info=(3466277684, 4294443008)`,
`get_device_capability=(8,6)`, `device_count=1`. `bitsandbytes==0.50.2` **[verified]**,
`triton not found` warning (Windows; flop counting only). Installed set (relevant): `torch
2.11.0+cu128`, `transformers 5.17.0`, `datasets 4.0.0`, `accelerate 1.11.0`, `peft 0.18.1`,
`trl 0.24.0`, `bitsandbytes 0.50.2`, `gradio 5.50.0`, `fastapi`, `uvicorn`, `tyro 0.8.14`,
`omegaconf`, `matplotlib`, `psutil`, `huggingface-hub 1.33.0`, `nltk/jieba/rouge_chinese
NOT installed`. LlamaFactory pins in `check_dependencies()`: `transformers>=4.55.0,<=5.17.0
(!=4.57.0,!=5.6.0)`, `datasets>=2.16.0,<=4.0.0`, `accelerate>=1.3.0,<=1.15.0`,
`peft>=0.18.0,<=0.20.0`, `trl>=0.18.0,<=0.24.0`; `torch>=2.4.0`; `torchvision>=0.19.0`;
`torchaudio>=2.4.0`; `bitsandbytes>=0.39.0` (requirements/bitsandbytes.txt) **[read]**.
`requirements/metrics.txt` = `nltk`, `jieba`, `rouge-chinese` (needed for `predict_with_generate`
**[read `_check_extra_dependencies`]**). `requirements/dev.txt` = `pre-commit ruff pytest build`;
ruff `0.15.5` in Makefile (uvx `ruff@0.15.5`); we have ruff `0.17.6` in venv.
For our product, **Python >=3.11**; pin + lock all transitive deps (uv lockfile). Pin
**LlamaFactory to commit `1dd33bae…`** (v0.9.6.dev0); never edit its source; wrap behind one
adapter. Pin **CUDA torch + matching bitsandbytes** explicitly; **never** ship `torch+cpu`.
`WANDB_DISABLED=true`, `report_to=none`, `HF_HUB_DISABLE_TELEMETRY=1`, `USE_V1` unset.
`trust_remote_code=false` **always**.

**Test run** **[verified]**, working dir `...\another\LlamaFactory`, `WANDB_DISABLED=true
python -m pytest -q --import-mode=importlib <dir> -m "not slow" -p no:cacheprovider`,
`python -m pytest` uses our venv; `make test` (uv) equivalent:

- `tests/` (v0): **178 passed, 148 skipped, 3 xfailed, 5 failed** in ~339 s. The **5 failures**
  are `tests/train/megatron_bridge/*` → `ModuleNotFoundError: No module named 'megatron'`
  (optional `megatron-bridge` not installed). `runs_on(cuda)` / `slow` skips account for the
  148; `rm` e2e is `xfail(OS_NAME.startswith("windows"))`. `e2e` tests are `runs_on(cpu/mps/xpu)`
  and are **skipped on this CUDA machine**. Core v0 green.
- `tests_v1/` (experimental v1): **did not finish within 600 s** here; v1 is out of scope
  (task: default v0). Full `make test` (`tests/ tests_v1/`) likewise exceeded 600 s here.
- A separate `make quality`/`make license` was not run; we did not modify LlamaFactory.

### 0.4 LlamaFactory integration points — verified in checked-out version

All **[read]** in `src/llamafactory/` AND **[verified]** by running. Default **v0**;
`llamafactory-cli`/`lmf` console script; `python -m llamafactory.cli` works.

**(a) Training.** `llamafactory-cli train <config.yaml|config.json>` → `launcher.py::launch`
`command=="train"` → `train.tuner.run_exp()`. `read_args()` (`hparams/parser.py`): if argv[1]
ends `.yaml/.yml` → `OmegaConf.load`, merge `OmegaConf.from_cli(argv[2:])`; `.json` similarly;
`run_exp(args=<dict>, callbacks=...)` accepts a Python dict directly; `callbacks` appended with
`LogCallback`, `ReporterCallback`, etc. `_training_function` → `get_train_args` →
`run_sft|run_dpo|run_ppo|run_rm|run_pt|run_kto` (`finetuning_args.stage`).
**Single GPU / CPU**: `parallel_mode == NOT_PARALLEL`; no torchrun. `torchrun` re-launch only if
`FORCE_TORCHRUN=1` or `get_device_count()>1` (not our case; we pin `CUDA_VISIBLE_DEVICES=0`).
**Verified**: `llamafactory-cli train cfg.yaml` (CPU) and `python -m llamafactory.cli train
cfg.yaml` produce a LoRA adapter + `trainer_log.jsonl`; `run_exp({...})` CPU + **QLoRA 4-bit
bnb on GPU** both `QLORA_OK`.
`llamafactory-cli train` itself **[read]** can spawn a child `python` (datasets
`preprocessing_num_workers`, observed a child `python.exe`); a **`python -m llamafactory.cli`
single process + `preprocessing_num_workers=1`** is what we verified for tree-kill. We will
spawn our own job process anyway (§2).
Relevant `ModelArguments` **[read]**: `model_name_or_path`, `adapter_name_or_path` (comma-split),
`cache_dir`, `model_revision`, `hf_hub_token`, `trust_remote_code=false`, `use_fast_tokenizer`,
`resize_vocab`, `split_special_tokens`, `add_tokens/add_special_tokens`, `flash_attn=auto`,
`shift_attn`, `use_unsloth`, `enable_liger_kernel`, `disable_gradient_checkpointing`,
`use_reentrant_gc`, `upcast_layernorm`, `upcast_lmhead_output`, `train_from_scratch`,
`infer_backend=huggingface`, `infer_dtype=auto`, `offload_folder`, `use_kv_cache`,
`low_cpu_mem_usage=true`, `quantization_method=bnb`, `quantization_bit=None`, `quantization_type
=nf4`, `double_quantization=true`, `quantization_device_map=None`, plus `ExportArguments`
(see (d)). `compute_dtype` set by LlamaFactory from `bf16/fp16`. **We must not set
`trust_remote_code`.**
`FinetuningArguments` **[read]**: `stage`, `finetuning_type in {lora,oft,freeze,full}`
(`METHODS`, `PEFT_METHODS={lora,oft}`); LoRA `lora_rank`, `lora_alpha`, `lora_dropout`,
`lora_target`, `additional_target`, `lora_bias`, `use_rslora`, `use_dora`, `pissa_*`,
`loraplus_*`, `create_new_adapter`, `freeze_*`, `train_on_prompt`(data)…; `pure_bf16`.
`DataArguments` **[read]**: `template`, `dataset`, `eval_dataset`, `dataset_dir`, `media_dir`,
`cutoff_len`, `train_on_prompt`, `mask_history`, `streaming`, `mix_strategy`, `interleave_probs`,
`overwrite_cache`, `preprocessing_*`, `max_samples`, `eval_num_beams`, `ignore_pad_token_for_loss`,
`val_size`, `eval_on_each_dataset`, `packing`, `neat_packing`, `tool_format`, `default_system`,
`enable_thinking`, `tokenized_path`. `TrainingArguments` = HF `Seq2SeqTrainingArguments` +
`RayArguments`+`Profiler`+`Fp8`+`overwrite_output_dir(deprecated)`. Common: `output_dir`,
`overwrite_output_dir`, `do_train`, `max_steps`, `num_train_epochs`, `learning_rate`,
`per_device_train_batch_size`, `gradient_accumulation_steps`, `lr_scheduler_type`, `warmup_*`
(`warmup_ratio` mapped to `warmup_steps` for transformers v5 **[read `_map_warmup_ratio`]**),
`max_grad_norm`, `weight_decay`, `seed`, `logging_steps`, `save_steps`, `save_strategy`,
`save_total_limit`, `save_only_model`, `report_to`, `fp16`, `bf16`, `gradient_checkpointing`,
`eval_*`, `resume_from_checkpoint`, `ddp_timeout`, `remove_unused_columns(forced false)`,
`label_names`, `include_num_input_tokens_seen`. `warmup_ratio` etc. `report_to=none`.
**`save_only_model=false` (default); `save_only_model=true` saves only model weights and
**breaks training-state resume** (no `optimizer.pt`/`scheduler.pt`/`rng_state.pth`); never use
it when resume / "survives restart" is required; removed from low-memory & OOM advice.**
`plot_loss`, `RECORD_VRAM`, `LLAMAFACTORY_VERBOSITY`. **Our app does not need most; we expose
a small typed subset + "Advanced".**

**(b) Progress.** `extras.constants.TRAINER_LOG = "trainer_log.jsonl"` **[read + verified]**;
`train.callbacks.LogCallback` appends one JSON object per line to `<output_dir>/trainer_log.jsonl`
(own `ThreadPoolExecutor`, `args.should_save`, `os.makedirs(output_dir)`; `on_init_end` removes
old file if `overwrite_output_dir`). `TRAINER_LOG` keys **[read + observed]**:
`current_steps`, `total_steps`, `loss`, `eval_loss`, `predict_loss`, `reward`, `accuracy`,
`lr`, `epoch`, `percentage`, `elapsed_time`, `remaining_time`, `throughput`, `total_tokens`,
`vram_allocated`, `vram_reserved`; `None`s dropped; **`loss/lr` absent on the final summary
line**; timing `timedelta` strings; `RECORD_VRAM=1` adds VRAM. **Observed** real output:
`{"current_steps":1,"total_steps":2,"loss":11.77,"lr":1e-4,"epoch":0.06,"percentage":50.0,
"elapsed_time":"0:00:01","remaining_time":"0:00:01"}`, final `{"current_steps":2,
"total_steps":2,"epoch":…,"percentage":100.0,…}`. LlamaFactory's own consumer
`webui/control.py::get_trainer_info` re-reads the whole file, uses last line `percentage`,
`current_steps`, `total_steps`, `elapsed_time`, `remaining_time`, plots `loss`, reads
`RUNNING_LOG`. Other files **[read + observed]**: `trainer_state.json`, `all_results.json`,
`train_results.json`, `RUNNING_LOG="running_log.txt"`, `TRAINING_ARGS="training_args.yaml"`,
`LLAMABOARD_CONFIG="llamaboard_config.yaml"`, `adapter_model.safetensors`/`adapter_config.json`,
`checkpoint-N/` (`CHECKPOINT_NAMES`: `adapter_model.safetensors`, `adapter_model.bin`,
`model.safetensors`, `model.safetensors.index.json`, `pytorch_model.bin`,
`pytorch_model.bin.index.json`, incl. `trainer_state.json`, `optimizer.pt`, `scheduler.pt`,
`rng_state.pth`, tokenizer, `chat_template.jinja`), `Modelfile` on export. **HF checkpoint
resume is first-class** (see (c)).

**(c) Stop / log behaviour.** `LogCallback.webui_mode = is_env_enabled("LLAMABOARD_ENABLED")`
(env truthy `true/y/1`, default `0`); when `webui_mode` and not ray: **`signal.signal(
signal.SIGABRT, self._set_abort)`**; `self.logger_handler = logging.LoggerHandler(
os.getenv("LLAMABOARD_WORKDIR"))`; `logging.add_handler(...)` on `llamafactory` logger **and**
`transformers` logger. `extras.logging.LoggerHandler`: `RUNNING_LOG="running_log.txt"`, writes
`<workdir>/running_log.txt`, **clears it on init**, format `[%(levelname)s|%(asctime)s]
%(filename)s:%(lineno)s >> %(message)s`, own `ThreadPoolExecutor`, `INFO`, skips `httpx`
**[read]**. `_set_abort` sets `aborted=True`; `on_substep_end`/`on_step_end` →
`control.should_epoch_stop=should_training_stop=True`; in webui mode also logs `{'loss':…,
'learning_rate':…, 'epoch':…, …}`. `webui.runner.Runner._launch` **[read]** sets
`LLAMABOARD_ENABLED=1`, `LLAMABOARD_WORKDIR=output_dir`, `Popen(["llamafactory-cli","train",
save_cmd(args)], env=…, stdout=webui_log, stderr=webui_log, text=True)`, **no `shell=True`**,
log `<output_dir>/webui_subprocess.log`, `save_args(output_dir/LLAMABOARD_CONFIG,…)`;
`set_abort`→`abort_process(pid)`; `webui.common.abort_process(pid)` **[read]** = recurse
`psutil.Process(pid).children()` then `os.kill(pid, signal.SIGABRT)`, swallow exceptions;
`save_cmd` writes `TRAINING_ARGS` + `_clean_cmd`. `webui` itself reads `RUNNING_LOG`,
`TRAINER_LOG`. LlamaFactory **running_log.txt is not our structured log**; we add our own.

**Windows-specific [verified on this machine]:** LlamaFactory's *own* graceful-stop path
does **not** work on Windows. `Popen.send_signal(signal.SIGABRT)` → `ValueError: Unsupported
signal: 22`. `os.kill(pid, signal.SIGABRT)` **or** `abort_process(pid)` → child exits **rc=22**
(`TerminateProcess`), **the in-process `signal.signal(SIGABRT, LogCallback._set_abort)`
handler is NOT invoked**, **no graceful `should_training_stop` from LlamaFactory itself**.
CPython on Windows forwards only `CTRL_C_EVENT`/`CTRL_BREAK_EVENT`; other sigs
`TerminateProcess`. `Popen.send_signal(SIGABRT)` rejected. So we do **not** rely on
`LogCallback._set_abort`, `os.kill(SIGABRT)`, or `abort_process` for graceful stop.

**Our graceful stop (Windows-correct; no OS signals; no LlamaFactory edits):** `run_exp(args,
callbacks=[StopFileCallback(...)])` (`callbacks` is appended; `LogCallback`/`ReporterCallback`
still added by LlamaFactory). **`StopFileCallback(transformers.TrainerCallback)`** watches a
**stop file** we create in the job dir; on `on_step_end` (and `on_substep_end`) if
`os.path.exists(stop_file)`: set **`control.should_save = True`** (save a checkpoint at the
current step) **and `control.should_training_stop = True`** (end training); also
`control.should_epoch_stop = True`. `save_only_model=false` so optimizer/scheduler/rng are
saved → **resume-able**. The callback only needs to be *called* in the training loop; no
signal delivery. **[verified on Windows — see empirical note below.]** **Tree-kill is only a
fallback** when the callback cannot fire (e., stuck in data prep/download, OOM/hang, not in
the training loop, already-terminated): **kill the whole process tree** (`psutil` children
bottom-up + terminate→kill; `taskkill /T /F`; `CREATE_NEW_PROCESS_GROUP`; kill child
`python.exe`); still **keep last `checkpoint-N`.** LlamaFactory's `abort_process` /
`os.kill(SIGABRT)` remains available as reference but is **fallback-only here**, not the
graceful path. `LLAMABOARD_ENABLED=1` still useful for `running_log.txt`; we read
`trainer_log.jsonl` ourselves; we don't rely on LlamaFactory's `_set_abort`.
**Pause** has no native support; pause = graceful-stop-at-checkpoint (§ our callback) +
`paused` → resume-later; **stop** = graceful-stop-at-checkpoint, else tree-kill fallback;
**resume** = relaunch `run_exp`, same `output_dir`, **no `overwrite_output_dir`.**
**Resume [verified]:** hard-kill after `checkpoint-5`; re-run same args `max_steps=10`, no
`overwrite_output_dir`, no explicit `resume_from_checkpoint` →
`hparams.parser` `get_train_args` `get_last_checkpoint(output_dir)` → `resume_from_checkpoint=
…\checkpoint-5`, log `Resuming training from …checkpoint-5`, `Resuming training from checkpoint
with epoch 0 and global step 5`, steps 6→10, final adapter saved; **`trainer_log.jsonl` is
appended, not truncated**, on resume. Caveat **[read]**: output dir non-empty + no checkpoint +
no `overwrite_output_dir` → `ValueError("Output directory already exists…")`; `overwrite_
output_dir` would **not** resume; `stage in {rm,ppo}` + full/freeze disables resume.
**Graceful stop is achieved by OUR callback, not a LlamaFactory Windows limitation.** We do not
claim LlamaFactory's `_set_abort` works on Windows; we do not edit LlamaFactory; we add
`StopFileCallback` + stop file. Tree-kill remains fallback. **[VERIFIED on Windows.]**
Scratch run (not committed): `run_exp(args, callbacks=[StopFileCallback(STOP)])`,
`max_steps=500`, `save_steps=1000`, `save_only_model=false`; create `STOP` after 3 logged
steps → `thread alive after join: False`, `result ok`, `max current_steps=4` (stopped early),
**`checkpoint-4` saved** containing `adapter_model.safetensors`, `adapter_config.json`,
**`optimizer.pt`, `scheduler.pt`, `rng_state.pth`, `trainer_state.json`, `training_args.bin`**,
`trainer_state.global_step=4`. (Resume-from-this-checkpoint then follows §resume; hard-kill
resume verified separately.)

**(d) Merge / export.** `train.tuner.export_model(args=None)` **[read + verified]**; CLI
`llamafactory-cli export …`. `get_infer_args`. Requires `export_dir`. `model_name_or_path`
(base), `adapter_name_or_path` (LoRA; **must not** be a quantized model; `Cannot merge adapters
to a quantized model`; `Please merge adapters before quantizing`), `template`, `trust_remote_code
=false`, `finetuning_type`, `stage`. `ExportArguments`: `export_dir`, `export_size=5` (GB shard),
`export_device=cpu|auto`, `export_quantization_bit`, `export_quantization_dataset`,
`export_quantization_nsamples`, `export_quantization_maxlen`, `export_legacy_format=false`
(`.bin` vs `.safetensors`), `export_hub_model_id`. Writes `model.safetensors[.index.json]`,
`config.json`, `generation_config.json`, tokenizer, `chat_template.jinja`, `Modelfile`;
`torch_dtype` set (`float16` if quantized else `infer_dtype`, `bfloat16` if available when
`auto`); `safe_serialization=not export_legacy_format` (transformers<5); `NotImplementedError`
from transformers≥5 reverse-op → wrapped `RuntimeError` (noted Mistral/Ministral workaround);
optional HF push. **Note:** example `merge_lora/*.yaml` say *do not* merge a quantized base;
**QLoRA-trained adapter + non-quantized base → merge on `export_device=cpu`, no
`quantization_bit` on export** (we verified QLoRA→adapter; merge tested from non-quantized
adapter; QLoRA-adapter-merge path flagged **[inferred]**, must re-verify in slice 5/6 since
LlamaFactory warns and our base for QLoRA training is quantized but export re-loads unquantized
base — actually we set `model_name_or_path`=original unquantized base for export; verify).
**Verified**: LoRA adapter + tiny base → merged `model.safetensors`, `ChatModel` on merged
works; adapter-only export = adapter dir.
**"export adapter"** (no merge) = the adapter output dir itself; **"merged model"** = this.
**GGUF/Ollama** are **not** LlamaFactory exports (mock UI had them); LlamaFactory emits an
Ollama `Modelfile` only; GGUF needs external `convert` — **not in scope** (hide in UI).
**`export_quantization_bit`** (post-train quantize) requires `export_quantization_dataset`;
**not** slice 6 default.

**(e) Chat.** `chat.chat_model.ChatModel(args=None)` **[read + verified]**;
`get_infer_args`. `infer_backend=huggingface` (`EngineName.HF`; vllm/sglang rejected for
training-arg parity / not installed); `HuggingfaceEngine`. `ChatModel.chat(messages, system=…,
tools=…, images=…, videos=…, audios=…, **input_kwargs)->list[Response]`;
`stream_chat(...)` sync generator; `achat`/`astream_chat`; `get_scores`/`aget_scores`;
own background asyncio loop thread; `MAX_CONCURRENT=1` semaphore. `messages=[{"role":"user"|
"assistant"|"system"|"observation"|"function_call","content":str,…}]`. `Response` **[read]**
dataclass `response_text`, `response_length`, `prompt_length`, `finish_reason in {stop,
length}`. `GeneratingArguments` **[read]**: `do_sample=true`, `temperature=0.95`, `top_p=0.7`,
`top_k=50`, `num_beams=1`, `max_length=1024`, `max_new_tokens=1024`, `repetition_penalty=1.0`,
`length_penalty=1.0`, `skip_special_tokens=true`. Per-call kwargs `do_sample`, `temperature`,
`top_p`, `top_k`, `num_return_sequences`, `repetition_penalty`, `length_penalty`,
`skip_special_tokens`, `max_length`, `max_new_tokens`, `seed`, `stop`(warned unsupported);
`do_sample=false`/temperature 0 → greedy. `cutoff_len`, `template`, `infer_dtype`,
`enable_thinking`, `trust_remote_code=false`. `can_generate = stage=="sft"`. `clear`/`exit`
only in CLI `run_chat`. **Verified**: `ChatModel(...).chat([{"role":"user","content":…}])[0]
.response_text`, `.stream_chat`, merged + base. **For our product, chat runs in a separate
job/inference process, never in API/UI (§2); we will not use vllm.**
**Console encoding [verified]:** Windows `cp1252` console can `UnicodeEncodeError` on output;
our backend writes UTF-8 JSON; UI escapes. Not a LlamaFactory bug.

**(f) Datasets.** `data.dataset_info.json` (`DATA_CONFIG`) **[read + verified]**; located in
`dataset_dir` (default `data`); we will point `dataset_dir` at our own dir and write our own
`dataset_info.json`; we never edit LlamaFactory's `data/`. `dataset` = comma-separated names;
`eval_dataset`. `FILEEXT2TYPE`: `arrow,csv,json,jsonl,parquet,txt`. **Alpaca** (default
`formatting`): `instruction`(→prompt, required), `input`(query, optional), `output`(response,
required), `system`, `history` (list of `[user,assistant]`, **history is learned**); `columns`
remap `prompt/query/response/system/history`. **ShareGPT**: `formatting="sharegpt"`, `messages`
(`conversations`), roles `user/assistant/system/observation/function_call`, `tags{role_tag,
content_tag,user_tag,assistant_tag,observation_tag,function_tag,system_tag}`, `tools`, …; pair
datasets `ranking=true` + `chosen/rejected`. Dataset entry `{file_name|hf_hub_url|ms_hub_url|
om_hub_url, script_url, cloud_file_name, formatting, ranking, subset, split, folder,
num_samples, columns, tags}` **[read data/README]**. `hf_hub_url` would download (we avoid;
local-only). **We normalize user CSV/Excel/JSON/JSONL into our own Alpaca-format JSONL in our
own `dataset_dir` with our own `dataset_info.json`** (slice 2); original user file untouched;
**Excel needs `openpyxl`** (not in LlamaFactory; our app adds it); CSV→JSONL; **trust_remote
_code off; no dataset scripts; `streaming` off; `overwrite_cache` policy; `max_samples`; 
`cutoff_len`.** **[verified]** our 16-example Alpaca JSONL trained.

**(g) Models.** `extras.constants.SUPPORTED_MODELS` (`OrderedDict` filled by
`register_model_group(models, template, multimodal)`) **[read + verified]**; `DEFAULT_TEMPLATE`
(`defaultdict`, set when name ends `-Chat/-Distill/-Instruct/-Thinking` or multimodal);
`DownloadSource` `hf/ms/om`; `model_name_or_path` = local dir **or** HF/ModelScope id;
`model_revision`; `hf_hub_token`/`ms_hub_token`/`om_hub_token`; `USE_MODELSCOPE_HUB`,
`USE_OPENMIND_HUB`, `USE_OM_HUB`; `cache_dir`. **Mistral-7B-Instruct-v0.3** **[verified in
checked-out constants + HF API]**: `SUPPORTED_MODELS["Mistral-7B-Instruct-v0.3"] =
{hf:"mistralai/Mistral-7B-Instruct-v0.3", ms:"LLM-Research/Mistral-7B-Instruct-v0.3"}`,
`DEFAULT_TEMPLATE="mistral"`, **HF `gated=false`, `private=false`**. **Gated** models (e.
Llama-3.x) need an HF token + license acceptance; `model access including gated downloads`
must be checked before training (slice 3 + pre-flight). **`trust_remote_code` off** means
models requiring custom code are refused; we filter catalog. `template` must match model
(`mistral` for Mistral-7B-Instruct-v0.3; `default` warns non-instruct). `METHODS`;
`TRAINING_STAGES` `{SFT,RM,PPO,DPO,KTO,PT}→sft/rm/ppo/dpo/kto/pt`. Tiny `llamafactory/tiny-
random-Llama-3` + `template=llama3` used for CPU e2e. **`FLASH_ATTN`**, **`bf16/fp16`** depend
on GPU (§0.3, §11). **We do not invent model IDs;** the catalog is read from
`SUPPORTED_MODELS` + a curated allow-list with verified repos, sizes, and gated status.

---

## 1. Keep TuningSea's frontend; replace fake data

**Keep** `WEB/` visual design + structure: `styles.css`, `index.html` shell, `app.js` routing
(`projects/data/models/runs/evaluation/library/settings`), `data-action` contract, `data-route`,
`render()`, `pageHead/button/meter/chart/info/setting`, `applyTheme` light/dark + `theme-toggle`,
`aria-*`, `dialog`, `toast`, keyboard focus, reduced-motion CSS, `window.tuningSeaDesktop`
contextBridge, `desktop-renderer.js`. **Changes:** `sync-ui.cjs` source → `WEB/`; fix
order (copy to temp dir, atomic rename, no pre-wipe); inject `desktop-renderer.js` idempotently;
**add strict CSP**; **vendor fonts** (drop Google Fonts; offline); **escape all interpolated
user content**; **remove all mock `defaults`, fake metrics, `setInterval`/`Math.random`
training, `localStorage`-as-source-of-truth, `window.confirm` for destructive (use app
confirm dialogs), hard-coded `D:\TUNINGSEA`, hard-coded RTX 3060/VRAM, fake model list, fake
eval, fake export, GGUF/Ollama/Ollama/"Local API" buttons;** `state` ← **real backend API**
(§4); localStorage retained only for **theme + non-sensitive UI prefs**; **hide** unbuilt
features (don't ship placeholders); **keep light+dark, keyboard accessible**. **One guided
path:** `Add data → Pick goal → Train → Try it → Save`. **No raw stack traces**; plain
language + one-line jargon explainers + "details" expandable. Build order = slice order (§8);
the guided-path shell lands in slice 0–1, each slice wires its real screen.

### 1.1 Architecture constraints honored

- Electron **renderer** → **Electron main (IPC; token stays in main; main proxies)** → **local
  API `127.0.0.1` only** → **separate job process running
  LlamaFactory**. **Training never in renderer or API process.**
- LlamaFactory = **pinned dependency** (git commit), **not edited, not copied**; **one adapter
  module** `ts_backend/engine/llamafactory_adapter.py` is the only place importing
  `llamafactory`. If a LlamaFactory change is unavoidable: **ask first**. Apache-2.0 license +
  attribution retained; shipped license file; NOTICE.
- **Python: `>=3.11` floor + exactly ONE pinned version shipped/tested (§7; CPython 3.13.15
  here);** **pinned + locked** deps (uv lockfile `uv.lock`, `--locked`, exact versions incl.
  CUDA torch + bitsandbytes + metrics extras, within LlamaFactory limits §7); our code in this
  repo (not in LlamaFactory); **no editing LlamaFactory; no `USE_V1`.**
- Backend **organized by feature**: `system/`, `datasets/`, `training/`, `evaluation/`,
  `export/` (+ `engine/` adapter, `storage/`, `security/`, `jobs/`, `logging/`); **share code
  only after a second real use.**
- **Small commits, clear messages, feature branch; ask before pushing, adding heavy
  dependencies, or deleting files.**
- **Lint/format/type-check clean Python + JS**; unit + API + one real e2e tiny-model CPU test;
  failure-path tests (§7). **No mock data/placeholder/TODO/dead code in finished slices; no
  invented API/flag; no fabricated benchmarks; claim only what was run (show command+output);
  never weaken tests; no slop.**

### 1.2 Two modes, same backend, same code (design — awaiting approval before build)

One product, two presentations. **Simple** is the default guided path for
non-technical users; **Advanced** is the current full workspace. Both modes
call the **same API with the same logic** — no duplicated flow code, no
separate state. Switching modes loses nothing: it only changes what is shown.

- **Mode storage:** per-user preference, default **Simple**. Stored as a
  validated backend setting (`mode: simple|advanced`, default `simple`) next
  to `data_directory`, so it survives reinstalls with the app data; the
  renderer reads it at startup like other settings. Switchable any time from
  the titlebar toggle and from Settings; takes effect immediately.
- **Wording in one file:** all UI copy lives in `app/ui/strings.js`
  (`STRINGS` keys by screen/step, English first) so it can be edited and
  translated without touching logic. Backend plain-language fields
  (verdicts, reasons) stay backend-owned as today.
- **Screen rules (both modes):** one primary action per screen, at most 3
  choices at once, large readable text, high contrast in both themes,
  keyboard-first focus order, and the existing look (cards, pills, meters).

**Words we use in Simple mode:**

| Never in Simple | Say instead |
|---|---|
| VRAM | graphics memory |
| LoRA / QLoRA | memory-saving training |
| epoch / loss | learning progress |
| dataset | examples |
| checkpoint | saved progress |
| quantization / bitsandbytes | (not named; "Install 4-bit support" → "Add memory-saving training") |
| inference / base model | your new model / the starting model |

**Computer check (the first Simple screen, from today's Status screen):**
one sentence + one light, details hidden behind "Show technical details":

| Light | Sentence (today's machine: RTX 2050, 4 GB) |
|---|---|
| 🟢 Green | "Your computer can train small models." (high/medium tier, estimated to fit) |
| 🟡 Yellow | "Your computer can train, but it will be slow." (low tier) |
| 🔴 Red | "This computer can't train models yet." + one sentence offering the largest model that fits: "The biggest model that fits here is (model name) — it will be slow, but it can learn from your examples." You can still look around. |

**The guided path (one main button per step, progress bar across the top):**

| # | Step | Screen text (headline · body) | Main button (choices) | The app decides |
|---|---|---|---|---|
| 1 | **Add data** | "Add your examples" · "Drop a file here — questions and answers, a table, or text. Your original file is never changed." After analysis: "We found 1,200 examples. 14 had problems; we fixed 12." Includes **"Try with example data"** (secondary button: imports a small built-in example file so the user can see the flow immediately) and **"Download a starter template"** (CSV with `question,answer` columns). Next to the template, the good-examples note: "Good examples are clear question-and-answer pairs. Write answers the way you want your model to speak. A few dozen good examples beat thousands of messy ones." | **Continue** (1 primary; "Try with example data" + template download are secondary) | Format detection, column mapping, cleaning/dedupe, the train/validation/held-out split (slice 2). The filled template becomes the dataset (slice 2) |
| 2 | **Pick goal** | "What should your model do?" · 3–5 plain options, no settings shown | **Continue** (3–5 options, one picked) | Goal→task mapping, model choice (fits this computer), amount of training (slice 3) |
| 3 | **Train** | "Training your model" · "About 35 minutes left." + one line: "Your model is learning from your examples." No charts, no logs | **Pause** (secondary: Stop) | Batch size, speed, when to save progress (~every few minutes) (slice 4) |
| 4 | **Try it** | "Try your model" · "Ask it a question. Compare the starting model and yours side by side." | **Save my model** (1) | Test prompts, before/after pairing (slice 5) |
| 5 | **Save** | "Saved on this computer" · "Your model is saved in (folder path, shown on screen — the user's chosen storage folder). To use it, open **Try it** from the steps above, or find it any time under **Library** in Advanced mode." | **Done** (1) | Where it is stored, export defaults (slice 6) |

Downloads (first-run runtime, §7) appear inside this path as one friendly
step — "Preparing your computer · about 15 minutes · you can look around
meanwhile" — running in the background exactly as today; the user can
navigate away and come back.

**Errors in Simple mode** — always three parts, never raw text:

> **What happened:** "We couldn't use 14 of your examples." → **What to do:**
> "You can fix them now or skip them." → **One button:** "Fix them" / "Skip
> 14 examples".

**Current screens → Advanced mode** (all kept, reachable from the toggle;
Simple's steps are shortcuts over the same screens, not copies):

| Current screen | In Advanced | In Simple |
|---|---|---|
| Status (health + Machine Sense) | Status, with Details expanded | Step 0: one sentence + light |
| Projects | Projects (full list) | implicit (one project at a time) |
| Data | Data (quality scores, histograms) | Step 1 |
| Models | Models (all compatible models, specs) | Step 2 (app chooses) |
| Runs | Runs (loss chart, VRAM/temp, logs) | Step 3 (progress + Pause only) |
| Evaluation | Evaluation (scores, prompts) | Step 4 (before/after only) |
| Library | Library (export formats) | Step 5 |
| Settings | Settings (+ overrides, with warnings) | reachable via "Show technical details" |

Changing anything in Advanced (model, settings overrides, storage folder)
flows into the same backend state Simple reads, so the guided path never
breaks; Simple just chooses sensible defaults when the user hasn't.

**Build order after approval:** Status screen first (computer check as the
first Simple screen), then one guided step per existing slice (§8), each
landing its Advanced screen and Simple shortcut together.

---

## 2. Process model

```
┌───────────────────────────────────────────────────────────────────────────────┐
│ Electron main (Node)                                                          │
│  - lifecycle; spawns/health-checks/stops backend; **per-launch token (only     │
│    here; NEVER exposed to renderer)**; window mgmt; CSP; external-link guard  │
│  - contextIsolation + sandbox + nodeIntegration:false; minimal preload        │
│  - native dialogs (file pick); **proxies ALL renderer calls + progress events │
│    to ts_backend on 127.0.0.1 with Authorization; re-emits events to renderer  │
│    over IPC** (renderer has no token; no CORS; no EventSource-with-auth issue) │
│  - on quit / SIGINT / crash: tree-kill backend + jobs; no orphan processes    │
└───────────────┬────────────────────────────────────────────────────┬─────────┘
   IPC (typed, allowlisted; no raw ipcRenderer; **no token in renderer**)│
   renderer → main → 127.0.0.1 + auth         events: main → renderer    │
                ▼                                                        ▼
┌────────────────────────────────────────────────────┐   ┌──────────────────────────┐
│ ts_backend (Python, FastAPI/uvicorn, **127.0.0.1**) │◀──│ Renderer (web UI; no     │
│  - NO training in this process                     │   │ Node; no token; no net;  │
│  - feature modules system/datasets/training/       │   │ escaped content; CSP)    │
│    evaluation/export                               │   └──────────────────────────┘
│  - job manager; SQLite (WAL) schema-versioned      │
│  - streams progress to main (SSE); main re-emits   │
│  - **defense-in-depth: still requires token +      │
│    Host/Origin on 127.0.0.1** even though only     │
│    main calls it                                   │
└───────────────┬────────────────────────────────────┘
                │ spawn ONE child process per job (no shell)
                ▼
┌───────────────────────────────────────────────────────────────────────────────┐
│ job process: python -m ts_backend.jobs.<kind>_main                            │
│  training: calls adapter -> LlamaFactory run_exp (default v0)                 │
│  evaluation/export/chat: adapter -> LlamaFactory (export_model / ChatModel)   │
│  - own process group; killable tree; writes artifacts + status to disk        │
│  - CUDA_VISIBLE_DEVICES pinned; trust_remote_code=false; WANDB_DISABLED=true  │
│  - LLAMABOARD_ENABLED=1; LLAMABOARD_WORKDIR=<job dir>; report_to=none         │
│  - LlamaFactory writes trainer_log.jsonl/running_log.txt/checkpoint-N         │
└───────────────────────────────────────────────────────────────────────────────┘
```

**Roles.** *Renderer*: pure UI, **no secrets, no token, no filesystem, no Node, no network**;
calls only a narrow typed preload API. *Electron main*: trusted shell; **holds per-launch
token; is the sole caller of `ts_backend`; proxies requests + streams events back over IPC.**
*ts_backend*: control plane; never runs training; owns storage, validation, scheduling,
streaming, security; binds `127.0.0.1`, requires token + Host/Origin (defense in depth).
*Job process*: only place LlamaFactory runs; disposable; crash/kill safe.
**Job lifecycle.** `queued → preparing → running → (pausing) → paused → resumed… →
succeeded | failed | cancelled` (persisted). **Stop (Windows-correct; §0.4c):** request →
**graceful stop via our `StopFileCallback` + stop file** (`should_save`+`should_training_stop`
→ checkpoint; `save_only_model=false`); **tree-kill fallback** (`psutil` children bottom-up +
terminate→kill; `taskkill /T /F`; `CREATE_NEW_PROCESS_GROUP`; kill child `python.exe`;
**not** `SIGABRT`, unsupported on Windows); keep checkpoints; mark `cancelled`. **Pause:**
graceful-stop-at-checkpoint → `paused` → resume = new job `resume_from_checkpoint`.
**Resume:** re-spawn, same `output_dir`, **no `overwrite_output_dir`**, rely on
`get_last_checkpoint` (§0.4c). **Survives app restart:** all state on disk; on startup
reconcile `running/preparing` jobs with no live PID → `interrupted` → offer resume.
**No orphan processes:** kill trees on stop/quit; jobs write `pid`; reap on restart;
**`shell=False`; spawn `python -m …` not shims.** **Shutdown:** Electron → main stops
proxying → `POST /v1/system/shutdown` → drain → kill jobs → exit backend;
`app.on('before-quit')`.**

---

## 3. API contract (local, versioned)

`ts_backend` FastAPI on **`127.0.0.1`**, ephemeral port, `/v1`. **Auth + transport [decided]:**
- **Per-launch random token (256-bit) is generated by Electron main and held ONLY in main.
  Never passed to renderer, preload, page, URL/query, localStorage, logs, or CSP.** 
  `/v1/system/health` is the only unauthenticated localhost-only route. 
- **Renderer does NOT call `ts_backend`.** It calls a **narrow typed preload API**;
  **Electron main proxies every request to `127.0.0.1` adding `Authorization: Bearer <token>`
  (or `X-TuningSea-Token`)** and proxies responses back. 
- **Progress/streaming also goes renderer ← main ← backend.** Main subscribes to backend SSE
  (`GET /v1/.../events`, `Last-Event-ID`, heartbeat; backend emits `progress,log,metric,state,
  error,done`) and **re-emits events to renderer over IPC (`webContents.send`)**. **Renderer
  has no `EventSource`/`WebSocket`, no `fetch` to backend, no token.** 
  **Rationale:** avoids **`file://` origin / CORS** problems, avoids **`EventSource` not
  sending `Authorization` headers**, keeps token out of renderer. 
- **Backend still independently enforces defense in depth on `127.0.0.1`:** token required;
  **Host check `Host` ∈ {`127.0.0.1:<port>`, `localhost:<port>`}; `127.0.0.1` canonical**;
  **Origin/Referer check** (reject cross-origin; no `*`; **`Origin: null`/`file://` rejected**;
  CORS off); **no cookies; no `SameSite` need; no CSRF token needed for header-token API but
  still no cookies;** **`shell` off; path validation §6.** Only Electron main connects, but
  backend doesn't trust callers. `X-Content-Type-Options`, no `Origin:*`.
**Errors:** stable `{error:{code,message,details?,retryable,user_action}}`, no stack traces to
UI (expandable "details" = sanitized technical string); `422` validation, `401/403`,
`404`, `409`, `413`, `429`, `500`. **Streaming:** **SSE** `text/event-stream`
(`GET /v1/.../events`, `Last-Event-ID`, heartbeat; no WS needed); events `progress`, `log`,
`metric`, `state`, `error`, `done`. **Idempotency:** `Idempotency-Key` on mutations; explicit
`confirm:true` for destructive. **Schema-versioned** request/response; backend `schema_version`.

Endpoint groups (feature-organized; all `…/{id}` validated; pagination; `If-Match`/ETag where
relevant):

- **system/** `GET /v1/system/health`, `GET /v1/system/version`, `GET /v1/system/hardware`
  (GPU model, VRAM total/free, RAM, CPU, disk, OS; plain-language verdict + per-model fit),
  `GET /v1/system/preflight`, `GET/PUT /v1/system/settings`, `POST /v1/system/shutdown`,
  `POST /v1/system/diagnostics` ("save diagnostics" → bundle, **no secrets/datasets**),
  `GET /v1/system/capabilities`.
- **datasets/** `POST /v1/datasets/inspect` (path; detect format/encoding; preview;
  **no full read into UI**), `POST /v1/datasets/import` (CSV/Excel/JSON/JSONL → normalized
  Alpaca JSONL; column mapping; preview), `GET /v1/datasets`, `GET /v1/datasets/{id}`,
  `POST /v1/datasets/{id}/validate` (plain-language problems; schema; empty; type errors),
  `POST /v1/datasets/{id}/dedupe`, `GET /v1/datasets/{id}/preview`, `DELETE /v1/datasets/{id}
  ` (confirm; never delete user original), split **train / validation / held-out**.
- **training/** `POST /v1/training/runs` (goal+model+dataset+hardware-safe defaults; **pre-flight
  gate**: disk, VRAM, data, model access incl. gated; returns `warnings[]`; `dry_run`),
  `GET /v1/training/runs`, `GET /v1/training/runs/{id}`, `GET /v1/training/runs/{id}/events`
  (SSE; progress, %, time remaining, loss, lr, epoch, VRAM, checkpoint, log), `POST
  /v1/training/runs/{id}/pause`, `POST /v1/training/runs/{id}/resume`, `POST
  /v1/training/runs/{id}/stop` (confirm; checkpoint kept), `GET /v1/training/runs/{id}/
  artifacts`, `GET /v1/training/models/recommend`, advanced overrides under `advanced`.
- **evaluation/** `POST /v1/evaluation/compare` (base vs tuned; held-out; **JSON validity +
  field correctness**; separate validation for best-run selection; **score held-out once**),
  `GET /v1/evaluation/runs`, `GET /v1/evaluation/runs/{id}`.
- **export/** `POST /v1/export/adapter`, `POST /v1/export/merged` (`export.tuner.export_model`;
  `export_device=cpu`; `export_legacy_format=false`; **no quantized base for merge**),
  `GET /v1/export/runs/{id}`, `POST /v1/export/chat` (local chat; separate inference process).
- **runs/history** under **training/** + `GET /v1/runs` cross-feature history (settings,
  metrics, results, artifacts; restorable; **schema versioned**).

**Adapter contract** (`engine/llamafactory_adapter.py`, the *only* LlamaFactory importer):
`train(args: TrainArgs) -> JobHandle`, `export_merged(...)`, `load_chat(...) -> ChatSession`,
`read_progress(output_dir) -> Progress` (parse `trainer_log.jsonl` + `trainer_state.json` +
`running_log.txt`; tolerate partial last line; final line without `loss`; resume append),
`stop(...)`. LlamaFactory types never leak; we pass plain dicts; `trust_remote_code=false`;
no editing LlamaFactory.

### 3.1 "Machine Sense" — core, mandatory feature

**Name kept from TuningSea** (`WEB/app.js` `machineSense()`, currently **fake**; §0.2). It is
**not optional**; the app adapts to the machine it runs on. It feeds slice-1 detection,
slice-3 recommendations, slice-4 preflight + safe defaults, slice-6 merge preflight, and the
"machine config dependent" reality (§11). Served by `GET /v1/system/hardware`, `GET
/v1/system/preflight`, `GET /v1/training/models/recommend`, `GET /v1/system/capabilities`;
`Run.hardware_snapshot`; recheck before training/export.

**Detect (measured, not guessed; no hard-coded values; no inference from GPU name):**
- **GPU:** present? **model name** (display only, **not** for tiering); **total VRAM**;
  **free VRAM right now**; CUDA-capable; driver/CUDA; `nvidia-smi` available;
  `torch.cuda.is_available()`; **`torch+cpu` vs CUDA torch**; **bitsandbytes** importable +
  CUDA backend working (4-bit available?); **`torch.cuda.get_device_capability`**;
  `device_count` (single-GPU scope; `CUDA_VISIBLE_DEVICES=0`); used VRAM; thermal/power not
  relied on. 
- **RAM:** total; **free right now**. **Disk:** free on app-data + output volume; type; 
**free on model cache.** **CPU** model/threads. **OS** (Windows 11 Home/Pro). **Internet/
offline.** **`cut-off`/context feasibility.** 

**Capability TIERS from measured capability, NEVER GPU names** (name not used for tiering;
4 GB RTX 2050 vs 4 GB anything = same tier; a 24 GB card = higher tier only because measured
VRAM says so). **Memory-estimate based** (model params + quantization + `cutoff_len` + batch +
grad-accum + optimizer + activations + framework overhead + free margin; conservative;
re-checked at runtime; **not a guarantee**). Tiers (thresholds **one config file**, §below):

- **High** → **larger models, quality preset**: longer context, bigger batch, higher LoRA
  rank, more epochs, non-4-bit where safe. 
- **Medium** → **7B-class QLoRA where the memory estimate fits** (QLoRA 4-bit; batch 1 +
  `gradient_checkpointing`; moderate `cutoff_len`; LoRA rank ~8/16). 
- **Low** → **small models, QLoRA, batch size 1, short context, `gradient_checkpointing`,
  minimal LoRA rank, reduced epochs, `save_only_model` NOT used; CPU-tight.** 
- **Unsupported / no GPU** → **say so plainly**; **tiny-model CPU mode, clearly labelled
  slow** (still real LlamaFactory, tiny model, no fake); 4-bit bnb disabled; merge/7B
  disabled; **not** pretending GPU. (Tiny-CPU e2e always works.) 

**Each preset sets:** base **model**, **quantization** (none/4-bit QLoRA/8-bit), **batch size**,
**gradient accumulation**, **context length `cutoff_len`**, **LoRA rank**, **epochs**, plus
scheduler/learning-rate and `save_*` consistent with **resume** (`save_only_model=false`).
**"Safe defaults chosen from hardware + data size"**; user can override under **Advanced**
with a **warning**; nothing silently exceeds measured capacity. 

**Thresholds in ONE config file** (`machine_sense.tiers` + `models.requirements`); **each
threshold traces to a memory estimate AND verified real runs; UNVERIFIED tiers are marked
`unverified:true`; never hard-coded benchmarks; **re-tune from measured `trainer_log`
VRAM/`RECORD_VRAM` + actual runs**; nothing asserted without a run (no slop; §10 measured,
not assumed). 

**Recheck free memory JUST BEFORE training** (and before merge/export): re-read free VRAM/
RAM; if insufficient, **don't start**; offer adjustments. **On out-of-memory DURING a run:**
stop safely, keep last checkpoint, classify OOM, **offer the NEXT LOWER preset and ASK FIRST**
(don't auto-apply, don't silently shrink), resume from checkpoint (§5; §0.4c). 

**UI:** show **tier**, **reason in plain words** (no jargon; one-line explainers), **what it
limits** (e. "we're using a smaller model and shorter text because you have 4 GB graphics
memory"; "merged export needs more memory than this computer has; here's adapter-only"),
**VRAM/RAM/disk** with meter, **verdict** ("Ready to train"/"Will be slow"/"Not supported
on this computer"), `what_changed`, last recheck time; **Advanced override + warning.**
**No jargon without a one-line explanation;** no fake numbers; keep TuningSea light+dark +
keyboard a11y. 

**Testing:** **unit-test tier selection + preset computation with SIMULATED hardware profiles**
(no GPU needed): e. `{vram:24GB}→High`, `{vram:12GB}→Medium`, `{vram:4GB}→Low`,
`{vram:4GB,free:1GB}→Low/ask`, `{no GPU}→Unsupported+tiny-CPU`, `{no bnb}→no QLoRA`,
`{ram:8GB,merge 7B}→adapter-only`, boundary thresholds, `torch+cpu`, unverified-tier flag;
property/fuzz; preflight recheck; OOM→lower-preset-ask. **Ship basic detection in slice 1,
presets in slice 3.** 

---

## 4. Data model (schema-versioned, migrations)

SQLite (WAL) + on-disk artifacts; `PRAGMA user_version` / `schema_migrations(version, applied,
sql)`; forward migrations; **never silently drop user data/checkpoints**; app-data dir (not
inside LlamaFactory; **paths with spaces + non-ASCII supported**); **atomic writes**;
**no secrets in DB except OS-keychain refs**; **no dataset contents in logs**.

Entities: `App(schema_version, app_version, settings…)`, `Project`, `Dataset(original_path,
copy_path, format, rows, columns, mapping, validation_report, splits, original_kept)`,
`DatasetExample`, `Goal`, `Model(base, repo, revision, template, gated, local_path, size,
family, allowlisted)`, `Run(id, project, model, dataset, goal, stage=sft, finetuning_type=lora,
quantization_bit=4, quantization_method=bnb, cutoff_len, epochs, learning_rate, batch,
grad_accum, seed, output_dir, state, created/updated, hardware_snapshot, resumed_from,
schema_version, **config_snapshot**, metrics_summary, best…)`, `Checkpoint(run, step, path,
…)`, `Metric(run, step, name, value, ts)`, `Event(run, kind, payload, ts)`, `Artifact(run,
kind=adapter|merged|eval, path, size, sha256)`, `EvalRun(base, tuned, dataset, metrics:
json_validity, field_correctness, n, results…, validation_separate, held_out_scored_once)`,
`Export(...)`, `Job(pid, kind, state, log_path, heartbeat)`, `Secret(ref→keychain, never
logged)`. `trainer_log.jsonl`/`trainer_state.json` are read from disk as source of truth;
app DB mirrors for history; on restart reconcile. 

**Storage is per-slice; NOT all deferred to slice 7.** Slice 0 has **no DB**; **from the first
persistence in each slice, that slice adds its own schema + a migration** (schema-versioned
`PRAGMA user_version`/`schema_migrations`; forward-only; never silently drop; backups).
**Slice 1** adds `App/settings` + `HardwareSnapshot`. **Slice 2** adds `Dataset`,
`DatasetExample`, `Split` + provenance + `validation_report`. **Slice 3** adds `Project`,
`Goal`, `Model`, run **draft `config_snapshot`**. **Slice 4** adds `Run`, `Checkpoint`,
`Metric`, `Event`, `Job`, **restart reconciliation + resume state** (required for "survives
app restart" + pause/resume; persist `output_dir`, `resumed_from`, `state`, `pid`,
`hardware_snapshot`); checkpoints also on disk. **Slice 5** adds `EvalRun`. **Slice 6** adds
`Artifact`, `Export`. **Slice 7 adds ONLY the history view** over data already persisted
(settings/metrics/results/artifacts; restorable; "pick best on separate validation; score
held-out once"); **it does not introduce the schema.** **Run history** = full settings +
metrics + results + artifacts. **`Secret`** via OS keychain refs, never logged.

**Storage-root decision (Slice 6, ratified): Option 1 — managed cache vs user artifacts.**
Two roots with distinct ownership: (a) *managed cache* at `resolve_data_dir()`
(`%LOCALAPPDATA%\TuningSea` or `TS_DATA_DIR`): SQLite DB, downloaded models,
first-run runtime wheels — never moved by the `data_directory` setting;
(b) *user artifacts* under the settings `data_directory`: datasets, **new**
training run outputs/recovery points, and exports. Existing run rows store
absolute `output_dir`s and keep resolving where they were written (no path
rewrite migration); evaluation/export containment accepts either root's
`runs/` tree. Exports publish by staging-then-rename inside the exports
folder, preserving atomicity under either root. Disk preflights must measure
the root each artifact actually lands on (training/exports → `data_directory`;
model downloads → managed cache). The Settings copy states this split plainly.
Moving the DB itself (single-root option) is rejected for Slice 6: it would
require a data migration with rollback risk disproportionate to the benefit.

---

## 5. Error handling

No raw stack traces; **`{code, plain message, what to do, expandable sanitized details}`**;
**log technical cause server-side** (structured, redacted); retry where safe; **fail-closed**.
Distinguish: **user error** (bad file, empty/invalid data, missing column, duplicate-only,
too-long, no model access/gated/no HF token, insufficient disk, output not empty, stop
requested, cancelled) vs **environment** (no GPU/CPU-only torch, no CUDA, bitsandbytes/CUDA
mismatch, no internet/offline, model download failed, disk full, low VRAM/OOM, killed process,
LlamaFactory non-zero exit, timeout, corrupted checkpoint) vs **bug** (→ diagnostics, never
pretend success). **Preflight before start** (§ non-technical): disk space (incl. model size
+ checkpoints), VRAM estimate vs model+QLoRA+cutoff+batch, data validity, model access
(incl. **gated** + token + offline cache), output-dir state, **no orphan/already-running**;
**merge/export preflight: 7B merge needs far more than 8 GB RAM + disk; offer adapter-only
(§ slice 6).**
**OOM [LlamaFactory doesn't auto-recover]:** classify, **do not silently shrink**; suggest
safe-default reduction (cutoff_len, batch, grad_accum↑, QLoRA, `gradient_checkpointing`,
`upcast_layernorm`, `double_quantization`, `preprocessing_num_workers`/
`dataloader_num_workers`↓; **on OOM offer the next lower Machine Sense preset and ask first
§3.1**); keep last checkpoint; resume; never
report success on partial. **Disk full** → stop, keep checkpoints, clear message. **Killed
process** → `interrupted`, resume from last checkpoint; not silent. **No internet** →
offline mode + local model cache; **model not accessible** → clear; **`trust_remote_code`
stays off.** **Stop** → `cancelled`, checkpoints kept; **never lose data/checkpoints
silently; destructive = explicit confirm + reversible where possible; re-run ≠ overwrite
without confirm; `overwrite_output_dir` NOT used for resume;** run dirs never auto-deleted.
**Bad file** → plain problems, original untouched, nothing partially imported. **Migration
failure** → backup, stop, no silent data loss. **Windows [verified]:** SIGABRT unsupported; **graceful stop = our `StopFileCallback` + stop
file; tree-kill fallback**; `CREATE_NO_WINDOW`; UTF-8; paths with spaces/non-ASCII; long-
path; `taskkill /T /F` fallback; no orphan `python.exe`. `LLAMABOARD`'s `_set_abort` can't be
relied on for graceful stop on Windows (§0.4c); `save_only_model=false`.

---

## 6. Security

- **Bind `127.0.0.1` only**; **random per-launch token; token held ONLY in Electron main;
  not exposed to renderer; main proxies all calls + events (§2/§3); `Authorization` required;
  token not in URL/query/localStorage/logs;** **Host check (`127.0.0.1`, canonical);**
  **Origin/Referer check; `Origin:null`/`file://` rejected;** **no CORS `*`; no cookies;
  no CSP-less renderer; strict CSP;** **no remote content; no `eval`/`unsafe-eval`; escape
  all user content** in UI (and in logs); **sandbox + contextIsolation +
  nodeIntegration:false;** **minimal preload; no raw `ipcRenderer`; renderer no network;**
  **no `trust_remote_code`; no remote code execution from datasets/models; no `shell=True`;
  no string command; arg arrays; validate `model_name_or_path`/`dataset` names;**
  **`sec-fetch`/`Origin`.**
- **Path validation:** canonicalize; resolve symlinks; **confine to app data + user-picked
  roots**; reject `..`, UNC/`\\?\`, drive tricks, reserved names, NUL, control chars;
  **case-insensitive Windows**; never let user data set output/temp/cache outside allowed
  roots; safe filenames; output dirs under app data. **No token logging**; **no dataset
  content logging**; secrets in OS keychain; HF token `hf_hub_token` passed via env to job,
  never persisted/echoed; logs redacted; **"save diagnostics" excludes secrets + datasets**;
  **never log tokens.** 
- **Data safety:** original user files read-only; copies in app data; atomic; confirm
  destructive; **never silently lose data/checkpoints.** **No telemetry**; `WANDB_DISABLED`;
  `report_to=none`; `HF_HUB_DISABLE_TELEMETRY`; `trust_remote_code=false`; offline support.
- **Electron:** `asar`, `contextIsolation`, `sandbox`, `nodeIntegration:false`, `webSecurity`,
  `allowRunningInsecureContent:false`, `experimentalFeatures:false`, `webviewTag:false`,
  `navigateOnDragDrop:false`, `safeDialogs`, `setWindowOpenHandler` deny + https-external,
  `will-navigate` block, `session.setPermissionRequestHandler` deny, `CSP`; **preload only
  exposes minimal API**; **no `remote`.** **Packaging:** code-sign + SmartScreen; no
  secrets in bundle; **pinned signed Python + wheels**; **kill children on uninstall.**
- **Windows verification (specific):** paths with **spaces + non-ASCII**; process stop
  signals (**SIGABRT unsupported**; tree-kill; `CTRL_BREAK`/`CTRL_C` nuances);
  **bitsandbytes/CUDA install** (CUDA torch from PyTorch index; bnb Windows wheel; CUDA
  version match; driver; `CUDA_VISIBLE_DEVICES`; no `triton` on Windows is OK); **long
  paths**; **antivirus/locked files**; **`CREATE_NO_WINDOW`.**
- **LlamaFactory** treated as untrusted-ish pinned code; **not edited**; **no
  `trust_remote_code`**; **no `hf_hub_token` logged**; **`USE_V1` off**; **`report_to=none`.**

---

## 7. Packaging

**Electron Forge** (existing) keeps design; **Windows Squirrel** + ZIP. `npm run make`.
**Python backend, no manual steps on clean Windows (slice 8).** 

**[Decision — packaging size]:** **CUDA torch is several GB** (verified `torch 2.11.0+cu128`
~2.6 GiB wheel + `nvidia-*` CUDA runtime + `bitsandbytes`; CPU `torch+cpu` ~120 MiB) and
**likely breaks / bloats a Squirrel installer** (Squirrel/NuGet size + install-time limits;
note plain pip on Windows defaults to **CPU-only torch** which would silently disable GPU).
**Prefer a SMALL installer + first-run download.** Installer ships app + **pinned embeddable
CPython** + a **pinned manifest/lock**; **first-run** creates our own venv (or uses bundled
`uv`) and **downloads pinned wheels** (**CUDA torch + bitsandbytes + metrics extras +
`openpyxl` + `psutil` + FastAPI/uvicorn + **`llamafactory` pinned by git commit
`1dd33bae0f560f05549a9fd9a9492348ee2589a6`, not version string**) into app data;
**not inside asar**; **offline variant** ships a wheelhouse; **no admin; `%LOCALAPPDATA%`;
exclude `another/`/`third_party/`/LlamaFactory source; `asarUnpack`/`extraResource`
allowlist.** **CPU-only fallback** still installs `torch+cpu`. **LlamaFactory Apache-2.0 +
transitive; NOTICE; keep LICENSE.** 

**[Required spike immediately after Slice 0]** to **prove** packaging: build `electron-forge
package`/`make`; check packaged output excludes `another/`/LlamaFactory + venv; measure
installer size; prove **small-installer + first-run download** path on a **clean Windows
machine** reaches backend `health` + can start a tiny CPU run, **no manual steps**; prove
CUDA-torch + bitsandbytes download + `torch.cuda.is_available()` + a tiny QLoRA on a GPU
machine; prove **offline** path; record actual sizes/times; **report, never fabricate;** then
choose small-installer vs bundled based on measurement. (Slice-8 target re-measured §10.)

**Python pinning [decision, item 7]:** **exactly one pinned CPython version** (not a range):
**CPython 3.13.15** (what we verified here: LlamaFactory 0.9.6.dev0 + `torch 2.11.0+cu128`
+ `bitsandbytes 0.50.2` + `transformers 5.17.0` + `peft 0.18.1` + `trl 0.24.0` + `datasets
4.0.0` + `accelerate 1.11.0`) — **but require CI + clean-machine test on exactly this
version;** LlamaFactory only requires `>=3.11`, but we ship/test **one**. (If a maintainer
prefers 3.11/3.12 LTS-style stability, that's a one-version change; **not** claiming untested.)
**uv lockfile (`uv.lock`, `--locked`); versions pinned exactly AND within LlamaFactory
`pyproject`/`check_dependencies()` limits** **[read]**: `transformers>=4.55.0,<=5.17.0
(!=4.57.0,!=5.6.0)`, `datasets>=2.16.0,<=4.0.0`, `accelerate>=1.3.0,<=1.15.0`, `peft>=0.18.0
,<=0.20.0`, `trl>=0.18.0,<=0.24.0`, `torch>=2.4.0`, `torchvision>=0.19.0`, `torchaudio>=2.4.0`,
`bitsandbytes>=0.39.0`, `gradio>=4.38.0,<=5.50.0`, `pydantic`, `tyro<0.9.0`, …; **CUDA torch
pinned to one build (cu128) + matching bitsandbytes; `USE_V1` unset; `trust_remote_code=
false`.** `check_dependencies()` runs in `hparams.parser`.
**Code signing + SmartScreen; updates; uninstall kills processes; no admin; `%LOCALAPPDATA%`.**
**Targets measured not assumed (scripts provided):** fresh-install→started-run ~12 min
(excl. downloads; downloads separate); **Mistral-7B-Instruct-v0.3 QLoRA, 2000 train + 250
held-out, up to 25 runs; best run on separate validation; score held-out once;** report actual.

---

## 8. Slice plan (vertical, ordered; UI→API→service→storage/engine; tests; demoable; then stop & "next")

Each slice: works in real app; lint+format+typecheck clean Py+JS; unit+API tests; one e2e
tiny-CPU; failure-path tests (bad file, OOM, disk full, killed process, no internet, no GPU);
self-reviewed diff; **no fake data/placeholders/TODO/dead code; hide unbuilt;** short report
(built / verified[+command+output] / not verified / known limits); **wait for "next."**

**Slice 0 Walking skeleton.** **ONLY what the skeleton needs; NO database schema yet.**
Electron launches; spawns `ts_backend` on `127.0.0.1`; **per-launch token in Electron main;
main proxies renderer IPC → `ts_backend` + re-emits events (§2/§3/§6); token not in renderer;**
`GET /v1/system/health` real; renderer shows health; **clean shutdown, no orphan processes**
(kill tree; verify `Get-Process`); **strict CSP; contextIsolation + sandbox +
nodeIntegration:false;** **fix `sync-ui.cjs` (source=`WEB/`, safe order, idempotent
injection, atomic);** `npm start` works on clean checkout; **exclude LlamaFactory/`another/`
from git + packaging (§0.1);** UTF-8; **paths with spaces + non-ASCII;** structured logs; e2e
app-launch + shutdown test. **No DB schema in slice 0; slice 0 needs no storage.** **From
first persistence in each slice, that slice adds its own schema + migration (§4); not all
deferred to slice 7.** **Packaging spike (§7) is FIRST in the next slice order:** a
packaged app that requires a separate Python install is a blocker for non-technical
users, so bundling (or the first-run download) must be proven on a clean machine
before Slice 2 begins.
**Slice 1 Computer check.** `GET /v1/system/hardware` real GPU model/VRAM total+free/RAM
total+free/disk/OS (torch.cuda + psutil + shutil; not hard-coded); plain-language verdict +
per-model fit; CPU-only detection + **`torch+cpu` vs CUDA torch vs bitsandbytes** state;
preflight; replace fake "RTX 3060". **= Machine Sense basic detection (§3.1); ship detection
+ tier classifier + plain-language verdict + `machine_sense.tiers` config skeleton;
unit-tested with simulated profiles;** **presets land slice 3.**
**Slice 2 Import data.** Drag CSV/Excel/JSON/JSONL; column mapping + preview; **normalize →
Alpaca JSONL; `dataset_info.json`; original untouched**; **validate + dedupe**; **plain-word
problems**; **mandatory three-way split: `train` / `validation` / `held-out`.** `train` for
training; **`validation`** for model selection / best-run picking (and LlamaFactory
`eval_dataset`/`val_size` during training); **`held-out`** **never** used for training or model
selection and **scored once** (slice 5; §10; **leakage-checked: no row appears in >1 split,
dedupe across splits, split before any processing that uses labels; reproducible `seed`; sizes
reported**). Excel `openpyxl`; safe paths; tests incl. bad file/empty/dup/encoding + split
integrity; no fake. 
**Slice 3 Choose goal + model.** Guided goal; **recommend only models that fit hardware**;
curated **`SUPPORTED_MODELS`** allow-list w/ verified repo+size+gated+template; **model
access incl. gated + HF token + offline** preflight; safe hardware/data-based defaults; LoRA/
LR/batch hidden under **Advanced**; `trust_remote_code` off. **= Machine Sense presets
(§3.1): tier→model+quantization+batch+grad-accum+`cutoff_len`+LoRA rank+epochs; thresholds
one config; recheck free memory; OOM→lower preset ask; unit-tested simulated profiles;
ship presets slice 3.**
**Slice 4 Train.** One button; **real `run_exp` QLoRA LoRA SFT** in job process; **live
progress from `trainer_log.jsonl`**; **time remaining**; loss/lr/epoch; VRAM; checkpoint
events; **pause/stop/resume (graceful `StopFileCallback`+stop file→`should_save`+
`should_training_stop`, `save_only_model=false`; tree-kill fallback; resume-from-checkpoint;
§0.4c/§2)**; 
**survives app restart**; **preflight gate**; safe defaults; no fake progress; OOM/disk/kill
failure paths. **Tiny-CPU e2e + tiny-GPU QLoRA.** 
**Slice 5 Compare.** **Base vs tuned side-by-side** (ChatModel base vs merged/adapter);
**held-out**; **pass rate = JSON validity + field correctness**; **separate validation for
best-run selection; score held-out once**; nltk/jieba/rouge-chinese only if using
`predict_with_generate`; no fake; `trust_remote_code` off. 
**Slice 6 Use & export.** **Local chat** (separate inference process; ChatModel; no vllm);
**export adapter** (adapter dir; **always offered; low-RAM/low-disk safe**); **export merged**
(`export_model`, `export_device=cpu`, `export_legacy_format=false`, **no quantized base**);
confirm; **hide GGUF/Ollama/Local-API** (not engine features); output shown. 

**Merge preflight [item 9]:** merging a **7B model needs far more than 8 GB RAM** — base
(~14 GB fp16/bf16 for 7B) + adapter + output + sharding; `export_device=cpu` still needs
RAM; disk needs full merged copy + shard; **this 8 GB machine cannot merge a 7B base.**
**Preflight RAM (and disk; `export_size`; `export_device`) before merge; if insufficient,
do NOT silently fail — clearly state why and **offer adapter-only export** (no merge);
**recheck free memory just before; never report merge success on partial.** Adapter-only
remains valid output.**
**Slice 7 Run history.** **Adds ONLY the history view** over data persisted in earlier
slices (schema added per-slice, slices 1–6 §4): settings/metrics/results/artifacts every run;
schema-versioned; migrations; restorable; never silently lose; structured logs; **save
diagnostics.** (Not where storage begins; slice 4 already persists runs for restart.)
**Slice 8 Installer + first-run.** Clean Windows → ready-to-train no manual steps; bundled
signed pinned Python+deps+LlamaFactory; CUDA/bnb story; offline; licenses; CSP; kill-on-
uninstall; **measure §10 targets; provide scripts; report actual (downloads separate; never
fabricate).**

### Per-slice Definition of Done
Works in packaged/dev desktop app; tests + lint + typecheck pass; errors handled; no fake;
self-reviewed diff; **report: built / how verified (command+output) / not verified / known
limits;** then **wait.**

---

## 9. Risks & known limits

- **LlamaFactory `trust_remote_code` examples** in repo (`qwen3_lora_sft.yaml`, `merge_lora`,
  webui `trust_remote_code=True`) — **we override `trust_remote_code=false`; not adopt.** 
  Cannot edit LlamaFactory; wrap. 
- **Windows + `SIGABRT`:** LlamaFactory's own `_set_abort` does **not** fire on Windows;
  `Popen.send_signal(SIGABRT)` unsupported; `os.kill(SIGABRT)`=`TerminateProcess`. **Our
  graceful stop is OUR `StopFileCallback` + stop file (`should_save`+`should_training_stop`;
  `save_only_model=false`; `run_exp(callbacks=...)`)**, not OS signals; **tree-kill +
  checkpoint-resume is fallback**; child `python.exe` orphans if not tree-killed; `.exe`
  shim; UTF-8 vs cp1252; long paths; antivirus; **`subprocess` signal semantics differ from
  POSIX.** (§0.4c verified; our callback **verified on Windows**.)
- **CPU-only `torch`** default on Windows pip; must ship CUDA torch; **bitsandbytes Windows +
  CUDA version + driver**; `triton` absent on Windows (OK); **QLoRA requires CUDA GPU**;
  CPU fallback = **LoRA full-precision (not 4-bit bnb)**, slow; **RTX 2050 4 GB** class
  hardware → very small models / aggressive memory settings; **Mistral-7B QLoRA needs ~
  `cutoff_len`↓ + `gradient_checkpointing` + enough free VRAM; not guaranteed on 4 GB** —
  must measure, not assume. (**`save_only_model=true` is NOT used; it breaks training-state
  resume** §0.4c.) 
- **OOM not auto-recovered** by LlamaFactory; classify + suggest + resume; **not** silently
  shrink. **Disk full** during checkpoint/export; **no silent data loss.** 
- **Model access:** **gated** models + HF token + offline; `trust_remote_code` off reduces
  model compatibility; **`model_revision` pin;** size/disk; **no internet.** 
- **Dataset `history` is learned;** ShareGPT vs Alpaca mapping; Excel needs `openpyxl`;
  CSV encodings; **we normalize;** **`predict_with_generate` needs `nltk/jieba/rouge-chinese`;**
  **we'd rather score JSON validity + field correctness ourselves (slice 5);** `val_size`
  semantics; `max_samples`. 
- **`transformers` 5.17 + `peft 0.18.1` + `trl 0.24` + `datasets 4.0`** are latest-allowed;
  **known transformers≥5 export `NotImplementedError` (Mistral/Ministral) wrapped**; **`torch
  2.11+cu128`** chosen; **`torch+cpu` default on Windows** must be avoided; **pinned+locked.**
- **`sync-ui.cjs`** currently broken + destructive (§0.2); **README inconsistency**
  (`WEB/` vs "project root" vs `ui/`); **no CSP; Google Fonts; mojibake risk; `UNLICENSED`.**
- **No code signing / SmartScreen; no updater; no installer Python bundling yet (slice 8);
  asar + unsigned.** **Electron version.** 
- **Mistral-7B-Instruct-v0.3 QLoRA 2000/250 25-run target NOT measured** (§10); **12-min
  target NOT measured**; **nothing claimed run unless run.** 
- **`tests_v1`/v1 not used; megatron-bridge/mca/unsloth/liger/deepspeed/ray/gptq/awq/etc.
  not adopted;** `predict_with_generate` extra deps; **`eval` CLI `NotImplementedError`;**
  `webui`/`api` of LlamaFactory **not** used (we build our own API; we only borrow its
  `LLAMABOARD` log + `abort_process` semantics as reference, and do **not** require
  `gradio`). 
- **`trainer_log.jsonl` parsing** must tolerate partial writes, final line without `loss`,
  resume-append; `RUNNING_LOG` not structured. **Concurrent single GPU** — one job at a time;
  queue; no multi-GPU in v1 scope (single GPU target). 

---

## 10. Targets to measure (not assume) + scripts

Provide repo scripts (slice 8; not in Phase 0): `scripts/measure_install_to_train.*`
(fresh install → started run, excl. downloads; **downloads reported separately**; **aim
≈12 min**); `scripts/bench_mistral_qlora.*` (**Mistral-7B-Instruct-v0.3, QLoRA, 2000 train
+ 250 held-out, up to 25 runs; best on separate validation; score held-out once**); report
**actual** time/VRAM/loss/pass-rate; **no hardcoded/fabricated numbers; show command+output;
"not verified" if not run.** On the investigation machine (**RTX 2050 4 GB, Windows 11
10.26300, 8 GB RAM**) a tiny-CPU smoke is verified; **Mistral-7B QLoRA on 4 GB is NOT
claimed.**

---

## 11. Open questions for you (Phase-0 step 3) — **please answer before approval**

Required by the task, plus design-shaping extras. (The investigation machine is separate;
this is about **your target user's** machine / our support targets.)

### Answers received (Phase-0 step 3)

- **GPU model and VRAM:** **"machine config dependent."** No single fixed GPU. ⇒ Hardware
  detection + per-model fit + **safe defaults chosen from actual hardware** (slice 1/3) is a
  hard requirement, not an afterthought; **every GPU-dependent choice is provisional**;
  recommendations must degrade gracefully across GPUs (large/small VRAM; 4-bit QLoRA vs
  full-precision LoRA vs CPU) and **not assume** a specific card. Slice-1 measures real
  values; nothing hard-coded. (Investigation machine separately: RTX 2050 4 GB, §12.)
- **Windows version:** **Windows 11 (Home / Pro).**
- **Anything else:** **"Nothing else."** Proceed with stated assumptions; defaults we chose:
  no telemetry; `trust_remote_code=off`; `>=3.11` floor + **one pinned Python bundled (§7)**;
  **no LlamaFactory edits**;
  **single-GPU** scope; app-data in `%LOCALAPPDATA%` **with support for paths containing
  spaces + non-ASCII**; model downloads allowed but measured separately and **offline
  supported**; **gated models + HF token supported, `trust_remote_code` off**;
  **Mistral-7B-Instruct-v0.3 QLoRA + 2000/250 + 25-run** target; no CPU-fallback hard
  requirement stated (we keep it; see §4) — **all still measured, not assumed.**
- Items below not separately answered are recorded as **assumptions to confirm at approval**;
  none block writing this doc.

1. **GPU model and VRAM.** Exact GPU(s) on the target machine (e. RTX 3060 12 GB / RTX 4070
   12 GB / RTX 3090 24 GB / RTX 4090 24 GB / RTX A2000 8 GB / **RTX 2050 4 GB** like this
   machine / none / other)? **VRAM total**? Single GPU or multi? Is it the only GPU (driver
   present, `nvidia-smi` works)? **[changes model recommendations, QLoRA defaults,
   `cutoff_len`, batch, `gradient_checkpointing`, whether 4-bit bnb is available, whether
   Mistral-7B QLoRA is offered at all; **not `save_only_model`** (stays `false`; §0.4c)]**
2. **Windows version.** Windows 10 vs **Windows 11**, build, **Home/Pro/Enterprise**,
   admin or not, **long-paths**, antivirus/EDR, **online vs offline**, **secure-boot/WDAC**,
   code-signing availability? **[changes process-kill, packaging, CUDA, offline, signing,
   `CREATE_NO_WINDOW`, `taskkill`, path handling]**
3. **RAM total/free**, **disk type + free space** on install/app-data volume, **where app
   data / models should live** (`%LOCALAPPDATA%` vs chosen folder; **paths with spaces +
   non-ASCII**)? **[changes storage, disk preflight, model cache]**
4. **CPU fallback required?** Must TuningSea work on machines with **no NVIDIA GPU / no
   CUDA**, or is a supported NVIDIA GPU a hard requirement for slice 1+? **[changes QLoRA
   gating, bitsandbytes, verdicts, e2e]** (e2e tiny-model-on-CPU is always supported
   regardless.)
5. **Model scope.** Confirm **Mistral-7B-Instruct-v0.3 QLoRA** is the target (the measure
   target says so). Should the catalog include only ungated local models, or **gated HF
   models + HF token** (we support token + gated check; `trust_remote_code` stays off)?
   **Offline-only**, or allow **HF model download** (measured separately)? Any **corporate
   proxy / HF_ENDPOINT mirror**? **[changes slice 3/8, licensing, packaging size]**
6. **Non-technical constraints.** Any accessibility, language, theme, or **no-ML-jargon**
   hard requirements beyond keeping TuningSea's light+dark design + keyboard a11y? 
7. **Anything else that changes the design:** compliance/no-network; **no telemetry**
   (we default off); data residency; existing IT image; required installer format; **code
   signing cert**; updating policy; supported Python (**≥3.11** required; we bundle);
   **no LlamaFactory edits** confirm; **single-GPU** scope confirm; expected **CSV/Excel
   formats** and **dataset schema** for the "Pick goal" step; **2000/250 + 25-run +
   Mistral-7B QLoRA** target confirmation.

---

## 12. Verification evidence index (Phase 0)

Commands were run; outputs summarized in §0. Representative **[verified]** runs:

- `node scripts/sync-ui.cjs` → `ENOENT …copyfile '…\TuningSea\index.html'…` exit 1; then
  `ui/` empty; `git checkout -- DESKTOP_APPLICATION/ui` restores. `npm start` → `prestart`
  fails. `npx electron-forge start` → runs when `ui/` populated; CSP warning.
- `uv venv …3.13`; `uv pip install …LlamaFactory pytest bitsandbytes` → torch `2.15.0+cpu`;
  `uv pip install torch torchvision torchaudio --index-url …/cu128 --reinstall` →
  `torch 2.11.0+cu128`, CUDA `12.8`, `is_available=True`, RTX 2050, ~4 GB, cap (8,6);
  `bitsandbytes 0.50.2`.
- `WANDB_DISABLED=true python -m pytest -q --import-mode=importlib tests/ -m "not slow"` →
  **178 passed, 148 skipped, 3 xfailed, 5 failed (megatron-bridge `No module named
  megatron`)**; `tests_v1/` >600 s; full `make test` >600 s.
- `llamafactory-cli train cfg.yaml` (CPU) → `trainer_log.jsonl`; `python -m llamafactory.cli
  train`; `run_exp(dict)` CPU **and** **QLoRA 4-bit bnb on GPU** (`Quantizing model to 4 bit
  with bitsandbytes`, `Fine-tuning method: LoRA`, `Upcasting trainable params to float32`,
  `checkpoint-N`, `adapter_model.safetensors`, `QLORA_OK`); `export_model(...)` merged
  (`model.safetensors`, `Modelfile`, …); `ChatModel.chat/.stream_chat` (+Windows UTF-8
  console note).
- **Windows stop:** `Popen.send_signal(SIGABRT)`→`ValueError: Unsupported signal: 22`;
  `os.kill(pid,SIGABRT)` / `llamafactory.webui.common.abort_process(pid)`→ **rc=22**, tree
  killed incl. child `python.exe`, **handler not invoked**, last `checkpoint-N` kept;
  **resume** same `output_dir`, no `overwrite_output_dir` → `get_last_checkpoint`,
  `Resuming training from checkpoint-5`, steps continue, `trainer_log.jsonl` appended.
- `LLAMABOARD_ENABLED=1` + `LLAMABOARD_WORKDIR` → `running_log.txt`; `training_args.yaml`;
  `webui_subprocess.log`. `trust_remote_code=false`. `report_to=none`. `USE_V1` unset.
- `mistralai/Mistral-7B-Instruct-v0.3` in `SUPPORTED_MODELS`, template `mistral`, HF
  `gated=false`. `data/dataset_info.json` + Alpaca/ShareGPT schema. `metrics.txt` extras
  absent. `predict_with_generate` needs `nltk,jieba,rouge-chinese`.
- Machine: **RTX 2050, 4096 MiB VRAM, ~3.4 GB free, cap (8,6), driver 32.16.1692 / CUDA UMD
  13.4 / KMD 616.92, WDDM; Windows 11 Home Single Language 10.26300; 8 GB RAM; i5-11260H;
  Intel UHD also present; NVIDIA-SMI 616.92.** This is the investigation machine, **not**
  asserted to be your target.

**LlamaFactory untouched** (`git status` clean inside `another/LlamaFactory`); no source
copied; only a throwaway venv outside it; verification scripts in `%TEMP%`, not the repo.
**No product code written in Phase 0.**
