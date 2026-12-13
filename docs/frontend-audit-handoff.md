# TuningSea Frontend — Audit & Handoff Brief (for the next agent)

> Read this first if you are about to touch `app/ui/`. It is self-contained:
> architecture, inviolable rules, honest screen-by-screen status, defects
> already fixed, open debt, and how to verify. Product source of truth stays
> `docs/DESIGN.md`; the one debt list is `docs/TECHNICAL_DEBT.md`.

## 1. What this app is

TuningSea Studio: a local-first Windows desktop app (Electron shell +
FastAPI backend on `127.0.0.1`) for fine-tuning LLMs locally. Guided flow:
computer check → add data → pick goal → train → try it → save. Advanced
screens share the same backend/API/state. LlamaFactory (pinned git commit,
unmodified) does training/export; inference runs in subprocesses.

## 2. Frontend architecture (do not re-architect)

- **Stack:** classic scripts, no bundler, no ES modules (must work over
  `file://`). **Fonts:** vendored locally in `app/ui/assets/fonts/`
  (Archivo 800 stretch-125%, Space Mono 400/700, latin+latin-ext woff2 +
  OFL texts) — never reintroduce Google Fonts links.
- **Module system = load order in `app/ui/index.html`:** `strings.js`
  (all Guided/Simple copy) → `sample-data.js` → `api.js` (only bridge
  talker) → `helpers.js` (`window.TS.h`: esc, meter, chart, toast, modal,
  generation guard, `dotMatrix`) → feature modules (`runtime`, `machine`,
  `data`, `models`, `training`, `evaluation`, `library`, `history`,
  `settings`, `guided`, `screens`) → `app.js` (shell/routing/global
  `data-action` handler). Everything hangs off `window.TS.<feature>.state`.
- **Bridge:** renderer → preload named helpers only (no generic request,
  no token, no fetch) → Electron main (256-bit launch token in memory,
  exact route allowlist + per-route query rules + trusted-sender check,
  `safeStorage` HF token) → backend. CSP: `connect-src 'none'`.
- **Identity to preserve:** original `56aaa9e` design — dark/light themes,
  Space Mono body / Archivo display, chrome-shimmer “Tuning Sea” wordmark
  card, 88px icon sidebar (original 7 items + Guided prepended, none
  hidden), blue accent (`#2563ff`), dot-matrix loader (owner snippet,
  `h.dotMatrix(kind)`, kinds think/spiral/scan/wave/write/spark),
  dither-wave hero art behind the wordmark (owner snippet, `screens.js`
  `heroWaveArt`). Original `styles.css` lines 1–245 are frozen; **all new
  CSS goes in numbered sections after the ADDITIONS banner** (currently
  §9 dot-matrix, §10 dither-wave, §11 polish pass).
- **State/UX patterns:** generation guards for async screens; sequence
  counters for loaders; poll epochs for poll loops (training/models/
  runtime/library); busy flags on every start-type action; progress is
  **polled**, not SSE; theme is the only `localStorage` item; every
  backend-derived string goes through `h.esc()`; toasts/statuses use
  `textContent`.

## 3. Standing rules (owner-set, non-negotiable)

1. **The frontend is the spec.** Backend adapts to it, never the reverse.
2. Keep every original screen, option and element visible until its real
   backend exists and is connected end-to-end.
3. Mock values stay clearly marked **Sample** (`h.sampleBadge()`); unbuilt
   actions are visible, disabled, labelled **Coming soon**; no fake
   success, no random numbers, no fabricated metrics.
4. Remove a sample only when its real feature replaces it.
5. Never hide/delete features just because they are unbuilt (nav items are
   never hidden; Guided never hides the sidebar).
6. Small logical commits; separate structural refactors from behaviour
   changes; never push/merge without owner approval; check
   `git status` before editing (concurrent sessions work in this tree).

## 4. Screen status (honest: real / sample / coming soon)

| Screen | Real (backend-connected) | Sample (marked) | Coming soon (visible, disabled) |
|---|---|---|---|
| Guided: computer | Hardware verdict, technical details, runtime install panel (size consent, %, GB, time-left, cancel/resume) | — | — |
| Guided: data | Import/example/template + real summary | — | — |
| Guided: goal | Recommendation, model download; goal cards map to validated presets (below) | Goal cards themselves are plain choices — selection now *does* apply a preset | — |
| Guided: train | Start (gated), progress/ETA, pause/resume | Pipeline step labels are inferred, not backend stages | — |
| Guided: try | Ask base-vs-tuned vs newest completed run | — | — |
| Guided: save | Saved path/size, adapter export + status | — | GGUF/Ollama/Local API |
| Projects | Next-step + machine cards, **real derived history** (grouped by dataset), run detail, refresh/filters/pagination | — | **New project** |
| Data | Dropzone/path import, example data, template, real summary + preview | **Datasets table** (badged Sample) — no datasets-list backend yet | — |
| Models | Catalog, fit estimates, quantization select, downloads (Download / Downloading… / Downloaded states) | — | — |
| Runs | Start form, current job, loss chart, log, pause/stop/resume | — | GPU usage, GPU temperature |
| Evaluation | Ask both models, Run test (= validation scoring), similarity + structured-JSON scoring, held-out-once | — | — |
| Library | Saved versions, tuned-only chat, adapter + merged export, cancel | — | GGUF, Ollama, Local API |
| Settings | Guided/Advanced mode (persisted), HF token save, storage location, machine card, **Diagnostics save** (moved here from Projects) | — | Privacy toggles ×4 (local-only, telemetry, recovery points, temperature) |

Rendered Sample today: only the Data datasets table. Rendered Coming soon:
New project, GGUF/Ollama/Local API, GPU usage/temperature, privacy toggles.
`Math.random` appears nowhere in `app/ui`.

**Backend reality behind the UI:** Slices 0–7 done (data import, goal/model,
training, compare, use/export, history/diagnostics); Slice 8 installer/
first-run in progress. Evaluation inference uses transformers/peft
subprocesses (not LlamaFactory ChatModel); the similarity metric is
token-F1 (pass = exact or F1 ≥ 0.5) and the optional structured metric is
JSON-validity + required-field correctness (extra fields tolerated);
held-out is scored exactly once across metrics/restarts; best-run selection
uses similarity validation only. Training tiers are server-measured and
capped; Guided goal presets (`answer/style/extract/summarize`) are validated
backend-side and visible in Advanced; **no CPU mode is offered in Guided**
(owner decision pending; measured Qwen-0.5B CPU run for reference: 61s,
2.55 GB peak RAM, loss rose over 2 steps — recommendation was no).

## 5. Defects found & fixed during audits (do not regress)

- **Layout:** was body-scroll + sticky sidebar scroll + `.log` nested scroll
  → now exactly one scrollable (content pane; titlebar/sidebar fixed);
  hero was 320px pushing cards below the fold → compact ~180px, collapses
  after first run; cards stretched empty → content-sized (`align-items:start`).
- **Machine card:** was a data dump with internal codes
  (`Blocked (no_gpu_training)`), “Estimates unverified” as a pill, five
  “Too big” rows, and contradictions (QLoRA Available with no GPU; CPU
  promises next to Blocked) → now verdict + one plain graphics reason +
  one action; details behind “Show details”; codes never shown; one-line
  fit note when no usable GPU; named graphics wording
  (“Intel UHD Graphics 770 found; fast training needs an NVIDIA graphics
  card”, driver-missing tip for NVIDIA names). Backend field:
  `machine_sense.graphics_note` (display-only; tiering ignores GPU name).
- **Empty states:** was double empty states on Projects → one per section;
  filters/counters/pagination hidden when empty; Diagnostics moved to Settings.
- **Honesty:** Guided offered Start on a red verdict → no Start, plain
  NVIDIA-needed line; unconditional “loss is falling steadily” caption →
  conditional on trend; stale “next slice” copy removed; goal cards were
  dead state → now apply validated presets.
- **Races (Electron audit):** sequence guards in history loaders and
  evaluation/library completions; poll epochs (no duplicate chains) +
  retry-after-restart; terminal re-renders only on the owning route;
  busy guards on all start-type actions; mode persistence checked with
  rollback; numeric interpolations escaped; preload ids encoded.
- **Security (main/preload):** trusted-sender check on every IPC handler;
  per-route query validation (history filters only on the history route;
  limit ≤200); GET-body rejection + 1MB body cap; power blocker stopped
  when the backend dies; live HF-token push to the running backend via a
  main-only endpoint. Token never reaches renderer/preload (Node tests pin this).
- **Storage dialog bug (2026-12-13):** moving data into a pre-existing
  *empty* folder failed with `[WinError 183]` — `copytree` needed
  `dirs_exist_ok=True` in `system/storage_ops.py`; regression test
  `test_move_into_preexisting_empty_folder` covers it.

## 6. Open frontend debt (see docs/TECHNICAL_DEBT.md for the full register)

- Datasets list backend (replaces the Sample table) — TD-11.
- Privacy-toggle backend settings (TD-17); GPU usage/temperature probes (TD-18).
- OOM lower-preset offer has no UI consumer yet (TD-11).
- History progress math mirrors `training.jobs` instead of importing it
  (deliberate — keeps torch out of the read path; TD-12).
- Manual “Viewing runs”/“Selected” buttons re-fire their own action (harmless).
- Newest work may live on `feat/storage-management` (storage/first-run);
  always check `git status`/branch before editing — concurrent sessions happen.

## 7. How to verify anything you change

```powershell
cd app
npm run check          # node --check: main, preload, forge config, all ui/*.js
npm run lint:python    # ruff
npm run test:python    # pytest (non-slow; -k CTL selects contract tests)
npm run test:node      # real backend over HTTP (cold dev import ~30s is normal)
npm run e2e:dev        # clickable flows in dev Electron (drag-drop, mode, guided, history, scroll census)
npm run e2e:packaged   # same against out/ build (npm run make first)
node tests/e2e/polish_matrix.cjs   # on-demand screenshot matrix -> out/polish-matrix/ (ignored)
```

Screenshots: committed evidence lives flat in `docs/screenshots/`
(6 before/after pairs + focus shot kept deliberately; full matrices are
regenerated on demand, never committed wholesale). Keyboard focus must be
visible on every control type (2px outline token in current CSS).
