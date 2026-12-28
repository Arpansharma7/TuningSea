# TuningSea Studio — Roadmap (the single task list)

One row per task. Status: `todo` / `doing` / `blocked` / `done`.
"Owner" items need the repo owner (decision, hardware, or people) — an
agent must not fake them. Debt detail lives in `docs/TECHNICAL_DEBT.md`
(TD-xx); audit findings in `docs/UI_AUDIT.md` (AUDIT); contracts as CTL-*
in `docs/ARCHITECTURE.md`.

## Current state (updated 2026-12-28)

- **Premium redesign pass (2026-12-28, branch `harden/production-pass`):** new vendored **Geist variable** UI face (100–900, latin + latin-ext woff2 + OFL in `app/ui/assets/fonts/`, wired in `app/ui/tokens.css`) with a 30/18/14/12 px hierarchy; palette theme maps in `tokens.css` (light airy `#f4f4f7`/`#ffffff`/`#292831` with blue accent `#2b5fae` / soft `#7bb0fe` / text `#2456a6`; dark plum-charcoal `#1a1922`/`#23222c`/`#292831` with warm coral accent `#ff837b` / strong `#ef3403`, lemon warning, **no blue accent**); restored missing `--danger-bg`/`--success-bg`/`--warning-bg`/`--overlay` aliases. Refreshed sidebar + helper line-icon SVGs (`app/ui/index.html`, `app/ui/helpers.js`), palette-matched hero shader ramps with calmer grain (`app/ui/shader.js`), and appended section 52 to `app/ui/styles.css` (Geist display tracking/balance, tinted nav active + guided step pills, smooth input/segment/menu/dialog states, models table fits at 1366 px, reduced-motion preserved). Updated `app/tests/backend.test.cjs` font/type-scale checks and `docs/UI_SPEC.md` token tables. Verified via `npm run check`, `node scripts/check_contrast.cjs` (0 failures), `npm run test:node` (70/70), and `design_review_shots.cjs` (ALL PASS; 8 screens x 2 themes at 1366x768 plus Projects/Guided at 1920x1080).
- **Typography + light-mode accent fix (2026-12-28, branch `harden/production-pass`):** switched all UI text (headings, nav, buttons, inputs, body, labels, charts) to locally vendored `IBM Plex Sans` (400/600 from `@fontsource/ibm-plex-sans`), and restricted `IBM Plex Mono` (400 from `@fontsource/ibm-plex-mono`) to logs and code/paths only (`app/ui/assets/fonts/`, `app/ui/tokens.css`, `app/ui/styles.css`, `app/tests/backend.test.cjs`). Consolidated on `--font-sans` with `font: inherit` on controls, enforced type scale 28/18/14/12px, enabled `tabular-nums` on stats/meters, and fixed a pre-existing template-literal syntax error in `app/ui/machine.js` (`renderComputerPanel`) that prevented the app from opening. Updated `[data-theme="light"]` accent tokens in `app/ui/tokens.css` to `#2563ff` (matching the light hero wave shader; hover/strong `#1e51d1`, text `#1d4ed8`) while keeping dark theme crimson (`#c92c42`). Verified via `npm run check`, `check_contrast.cjs` (0 failures), `npm run test:node` (70/70), and `design_review_shots.cjs` across all 8 screens in dark/light themes (`design-review/after/`).
- **UI de-slop checklist audit (2026-12-26, branch `harden/production-pass`):** audited `app/ui/` against the 17-rule list and fixed token ramps/shadows (`tokens.css`), multi-stop active gradients, `svh` full-screen sizing, 320px overflow guards, one-line button labels, data/code `slashed-zero`, shared spacing utilities replacing inline one-offs, and meta/OG/Twitter tags with a real 1200x630 `og-preview.png` (`index.html`). No leading-quote copy exists, so rule 17 is CSS-only (`hanging-punctuation`). Layout audit at 320x640, 768x900, 1440x900 in both themes: no document/main/element overflow, no wrapped labels, toast fits, hero wordmark fits. Gates: `npm run check` PASS, `npm run lint:python` PASS, `pytest -q -m "not slow"` 368 passed / 2 deselected, `node --test` 69/69 pass, `check_contrast.cjs` 0 failures, `npm run e2e:dev` 92 PASS / ALL PASS (also fixed the stale `project-create` -> `project-new` selector and active-segment reset in the monkey double-submit e2e). Not verified: animation frame pacing, `hanging-punctuation` browser support in Electron. Stock `focus_pass.cjs` reports CHECK only because its Tab wrap counts `BODY` as an invisible-outline stop; instrumented run showed solid outlines on all interactive stops and dialog trap/Esc pass.
- **Typography pass (2026-12-26, branch `harden/production-pass`):** Source Sans 3 (400/600/700) now carries every UI face (headings, body, labels, buttons, numbers, data, KPI, badges, charts); Source Code Pro 400 is scoped to code, logs and file paths with slashed zeros; Archivo 800 remains only for the logo wordmark. Type-scale tokens 13/15/18/24/36 live in `tokens.css`; deleted IBM Plex Sans, Instrument Serif, Space Mono and Archivo 400/600/700 fonts/OFL files, removed their `@font-face` blocks and appended section 44 to `styles.css` (frozen prefix intact); file-path outputs now use `.file-path`. CDP audit at 320x640, 768x900, 1440x900 in both themes on all 8 routes: no page/main overflow, no clipped text, no sub-13px non-wordmark text, no mono misuse, code/log/path use Source Code Pro with the `zero` feature active. Dark theme accent was also moved to marine blue (`#14709f`; light theme ultramarine unchanged; `tokens.css`, `shader.js`). Gates: `npm run check` PASS, `npm run lint:python` PASS, `pytest -q -m "not slow"` 368 passed / 2 deselected, `npm run test:node` 69/69, `npm run e2e:dev` 92 PASS / ALL PASS, `check_contrast.cjs` 0 failures. Not verified: slow real-training packaged e2e, installer build.
- **Hero sheen retime + dark crimson accent experiment (2026-12-27, branch `harden/production-pass`):** `hero-sheen` is now a 6s linear loop in `styles.css` — one slow background sweep across the wordmark in 2.5s, then a 3.5s hold (previous 4.5s ease-in-out keyframes travelled 1.7 tile widths and flashed twice). Dark theme accent moved from marine blue to warm crimson (`#c52b3a`, strong `#a32431`, soft/text/focus `#e0a3a9`; `shader.js` dark ramp `#c52b3a -> #a32431 -> #371518 -> #090608`); light theme blue unchanged. `check_contrast.cjs` 0 failures, hue spread <=0.71deg; CDP sample confirmed 100%->0% over 2.5s and hold at 0% through 6s. Gates: `npm run check` PASS, `npm run test:node` 69/69. Not verified: full e2e rerun for this CSS-only change.
- **Hero sea-flow prominence + Evaluation model selector (2026-12-27, branch `harden/production-pass`):** made the Projects hero WebGL sea-flow animation more prominent in both themes by increasing shader intensity/warp/drift/time scale and widening dark/light palette contrast in `app/ui/shader.js` (reduced-motion still draws one static frame). Evaluation now shows an explicit trained-model selector and no longer auto-picks a completed run on open; the user chooses a model before asking both models (`app/ui/evaluation.js`, `app/ui/app.js`). Gates: `npm run check` PASS, `node --test app/tests/ui_logic.test.cjs` PASS (includes new no-auto-select selector test). Not verified: packaged e2e, full `npm run test:node`/`e2e:dev` in this pass.
- **Branch of truth:** `main` on the remote (`origin/main` at `7eb2e92`,
  "Update README.md" after PR #16 merged integration backup retention,
  when this block was written). Always `git fetch` first — a stale local
  `main` was observed lagging the remote by whole merged PRs, and the
  remote advanced repeatedly mid-session. This cleanup branch
  (`chore/cleanup-part-b`) is based on `origin/main` (merged forward,
  never force-pushed), is not merged, and the owner merges. Repo writes
  are serialized by the agent-coordination lock (`claim_task`/`board_status`);
  this session completed Part B under it (R-029).
- **Not on `main` (do not mistake for truth):** stale tranche-2 iterations
  superseded by PR #14 (`origin/feat/ui-debox` at `722978d`, local
  `feat/ui-debox` chain at `d4521b0` — see R-028). The integration branch's
  backup-retention work landed via PR #16; re-diff before any deletion.
  The Phase-0 control-chain ratchet **is** on `main` (R-011 done):
  `test_control_chain` runs inside `test:python`/CI and stays clean after
  the Part B dead-chain removal (reverse views all empty).
- **Last verified:** 2026-12-15 on `origin/main` `7eb2e92` plus this
  branch (all six Part B categories, gates green after each): `npm run
  check` PASS, `npm run lint:python` PASS, `npm run test:python` 342
  passed / 2 deselected (slow), `npm run test:node` 36/36 PASS (incl.
  CTL-PKG-01 packaging gate), `npm run e2e:dev` ALL PASS per category,
  `npm run make` PASS (Setup.exe 146.1 MB, zero lockfiles under `out/`),
  `npm run e2e:packaged` ALL PASS. Earlier bases (`d0de528`, `0a6d24c`,
  `478e76d`) passed the same gates with two single-run flakes (see
  known-flaky). Not verified: slow real-training packaged e2e (nightly
  only), clean-machine install, Mistral benchmark, GitHub Actions runs in
  this PR (no authenticated `gh` in the dev environment; compare URL
  handed to the owner instead of using stored git credentials).
- **Hardening pass (2026-12-21, branch `harden/production-pass`, NOT merged):** Phase 4 complete (4a backend lifecycle machine + 45s deadline/persistent recovery banner; 4b response-envelope chokepoint on both sides of the bridge + `// @ts-check` on `api.js`/`response_envelope.cjs`; 4c failed-loads render as error+retry, never as empty/misleading guidance, on models/library/evaluation; 4d state x event matrix + 500-step monkey + 1000/400-case seeded fuzz on both envelope nets - found/fixed a real initial-`starting` watchdog gap). Phase 5 partial: lazy `TrainerCallback` import cut `ts_backend.app` import 12184ms -> 776ms (measured); body-size cap confirmed present (1MB req / 5MB resp in main.cjs); `app/pyrightconfig.json` added (basic) with measured baseline 19 errors (1 introduced by this branch, fixed to getattr guard; 18 pre-existing, unfixed). R-072 e2e:dev is green on this branch (69 PASS / 0 FAIL). Gates on this branch at last full run: `npm run check` PASS, `npm run lint:python` PASS, `pytest -q -m "not slow"` 364 passed / 2 deselected, `node --test` 62 pass, `npm run e2e:dev` ALL PASS. Phase 6/7 not done; no independent adversarial review.

- **R-071 copy rewrite (2026-12-16, this branch):** all mandated UI-copy
  fixes landed (string-literal diff + three mandated structural touches:
  Guided eyebrow dedupe, Data export note behind a `<details>`, Models
  `idle` no longer renders the error panel). Gates re-run green: `check`,
  `lint:python`, `test:python` 342 passed/2 deselected, `test:node` 36/36
  (one test assertion updated to the new Library labels). `npm run e2e:dev`
  is **red at baseline**: pristine HEAD `80b49ca` reproduces the identical
  failure set (diagnostics panel x2, keyboard create/rename timeouts,
  duplicate `e2e-drill` seed UNIQUE crash) — pre-existing, not caused by
  R-071; filed as R-072. Note `uv run` currently fails with a Windows
  trampoline error in this environment; `test:python` was run via the
  `.venv` interpreter directly (same environment `uv sync` built).
- **Dataset insights (2026-12-19, this branch):** the Data screen now lists
  every saved dataset and draws measured insights from its files
  (`datasets/analysis.py`, `GET /v1/system/datasets`,
  `POST /v1/system/datasets/stats`) with no dataset text in the DB or logs.
  Layout (owner feedback): with a dataset on disk the upload card, session
  import report and quality side card are gone — the screen is the insights
  plus one **Upload new set** action that opens the import panel on demand
  and closes it after a successful upload; first run keeps the inline
  import card. R-027 is done; R-073 stays `doing` until the owner reviews
  the design in the running app. Gates re-run green after the change:
  `npm run check`, ruff, `test:python` 353 passed / 2 deselected,
  `test:node` 36/36.
- **Startup gate (2026-12-19, this branch):** startup no longer fires
  requests at a still-starting backend. `main.cjs` queues `ts:request`
  through the cold start (120 s wait, fails fast only when the backend is
  gone for good), and the renderer shows a static **Starting TuningSea**
  boot screen (`index.html` + `app.js` bootGate) that dismisses on the
  first healthy health check — verified with a CDP run: boot screen up
  during the 16.5 s cold start, dismissed on ready, **zero** "backend not
  ready" renderer errors (previously ~11 per launch). Boot copy lives in
  `strings.js` (`boot` section). Gates green: `npm run check`,
  `test:node` 36/36.
- **Waves shader hero (2026-12-20, this branch):** the Projects hero now
  draws the generated "Waves" WebGL background, ported to our own stack as
  classic script `app/ui/shader.js` (no React, no bundler, no new repo):
  `window.TS.shader.mount(canvas)` fills the hero canvas over the SVG
  dither-wave art, which stays as the no-WebGL fallback (the mount returns
  null and no `.shader-on` class is added). Reduce-motion draws one static
  frame and resumes when the preference is lifted; route changes tear the
  instance down (detach observer + single-active-instance guard). Verified
  with a CDP run: 16/16 — live WebGL context, non-uniform pixels (waves
  drawing), SVG hidden only after takeover, unmount/remount across route
  changes, shader clock frozen under reduce-motion and resuming after, zero
  renderer errors. Source-level regression asserts added to the UI
  source-of-truth test. Gates green: `npm run check`, `test:node` 36/36.
- **Evaluation + Library page layout (2026-12-20, this branch):** the
  Evaluation split cards (validation / held-out) now pair at span-6 both
  before and after a check runs, so the grid row fills evenly instead of
  jumping from paired to stacked; the long Evaluation explainer text is cut
  to one short line each. Buttons on both pages use one shared action row
  (`.action-row` in styles.css section 35): the text (label + note) sits
  left, the button(s) sit in their own column at the rightmost edge of the
  box, so buttons line up parallel with each other down the card
  (.action-row-end right-aligns a lone button under the ask fields). On the
  Library page the chat and export cards now pair at span-6 under the
  saved-models list (span-8 cards cannot pair in the 12-column grid and
  left a void). Source-level regression asserts added to the UI
  source-of-truth test.
- **Schema / app version:** SQLite schema **v6**
  (`SCHEMA_VERSION = 6` in `app/ts_backend/storage/db.py`), app `0.1.0`.
- **Known broken / flaky:** no known broken screens. Coming soon = GGUF/Ollama/Local API, GPU
  usage/temperature rows, privacy toggles x4. Flaky (both observed
  2026-12-14, both green on rerun): `test:node` cold backend start exited
  1 with empty stderr once; `test_models` hash-skip test failed once in a
  full `test:python` run but passed alone and on rerun — treat a single
  such failure as suspected flake, rerun once, record both outcomes.
  Open P1 debt: TD-06, TD-08.

## Done

| ID | Title | Status | Owner / branch or PR | Acceptance check | Links |
|---|---|---|---|---|---|
| R-001 | Real projects (schema v5, binding, UI) | done | PR #9 (in `main`) | CTL-PROJ-01..06 green; dev e2e projects scenario passes | CTL-PROJ-01..06, TD-07/TD-19 context |
| R-002 | Storage management (location, sizes, guarded deletes, move) | done | PR #10 (in `main`) | Storage HTTP tests + storage e2e pass on `main` | Slice 8, `docs/DESIGN.md` |
| R-003 | CI gates on Windows (check/lint/test:python/test:node) + nightly packaged slow | done | `.github/workflows/ci.yml`, `.github/workflows/nightly.yml` | Green CI on PRs; nightly runs packaged real training | TD-09 (part) |
| R-004 | De-box tranche 1 (shell/cards, Projects/Guided/Runs) | done | PR #8 (in `main`) | e2e suites pass; committed debox before/after set | `docs/UI_SPEC.md` |
| R-005 | Transformers 5.15.1 pin + runtime verification/repair | done | `fix/gradient-checkpointing-runtime-compat` (in `main`) | 2-step GC smoke train green on RTX 2050; manifest == lock == dist-info | DESIGN (transformers pin decision) |
| R-011 | Land control-chain ratchet on `main` (generator + test + dead-code fixes) | done | PR #12 (`audit/phase0-control-chain`) via PR #13 (in `main`) | `test_control_chain` runs in CI `test:python` on `main` and passes; reverse views empty except documented drift (`exportItem`/`hasToken`/`historyBest`) | AUDIT-04, AUDIT-05, AUDIT-09 |
| R-042 | TD-11 OOM lower-preset offer UI consumer | done | PR #12 via PR #13 (in `main`) | Failed OOM runs offer a one-click genuinely lighter tier in the training UI; never applied silently | TD-11 (OOM part) |
| R-046 | De-box tranche 2 (all screens) + keyboard/focus pass | done | PR #14 (`feat/ui-debox-final`, in `main`) | e2e suites pass; committed debox tranche-2 before/after set (all screens) | R-004 |
| R-027 | Saved-datasets list backend | done | `fix/ui-geometry-audit` (delivered with R-073) | Datasets registry/list endpoint exists (`GET /v1/system/datasets`); Data screen renders real saved files in a new section | TD-11 (TD-05 plumbing removed in cleanup Part B), R-073 |

## Open — seeds

| ID | Title | Status | Owner / branch or PR | Acceptance check | Links |
|---|---|---|---|---|---|
| R-010 | Audit Phase 0b dynamic pass (run the app, verify control chains live) | todo | `audit/phase0-control-chain` is Phase 0a static only | Dynamic findings recorded with AUDIT-xx IDs; defects fixed or filed as TD/R items | AUDIT (Phase 0 static in `docs/UI_AUDIT.md`), R-011 |
| R-012 | Backup management follow-ups (inspect/restore pre-v5 `.bak`; manual retention done in PR #16) | todo | unassigned | Manual retention landed 2026-12-14 (PR #16): Settings lists backups (count/size/dates) and user-confirmed Delete old removes all but the newest, refused during migration, never automatic; inspect/restore still todo — restore path tested on a copy | TD-19, CTL-PROJ-02 |
| R-013 | Real training under a project, end to end | todo | unassigned | A real GPU run started inside a project stamps `project_id`, Try/Save scope to it, and the run is listed on the project detail | CTL-PROJ-04, R-001 |
| R-014 | Clean-machine install test (second PC, no Python/Node/Git) | blocked | owner (needs a second PC) | Owner checklist in `docs/DESIGN.md` Slice 8 completed step-by-step; any Python/terminal/admin need filed as a bug | Slice 8 |
| R-015 | Code signing decision + implementation | blocked | owner (decision + certificate) | Cert route chosen (OV/EV/Azure Trusted Signing); setup/app/Squirrel packages signed with RFC3161 timestamps; SmartScreen outcome recorded | Slice 8 |
| R-016 | Mistral-7B QLoRA benchmark (>=16 GB GPU; protocol in DESIGN §10) | blocked | owner (needs >=16 GB GPU) | `bench_mistral_qlora.py` run to completion; numbers published only with machine + date; until then all resume numbers stay unverified | `app/scripts/bench_mistral_qlora.py` |
| R-017 | CPU-mode decision (offer the `unsupported` CPU tier in Guided?) | todo | owner (decision) | Written decision; if yes, Guided copy + tests for the CPU path; if no, tier stays Advanced-only and copy says so | Handoff §4 measured Qwen-0.5B CPU run (recommendation was no) |
| R-018 | Non-technical user test (3-5 people; testing plan proposes 5-8/round) | todo | owner (recruiting + sessions) | Task-based sessions on the packaged build; severity-rated findings converted to TD/R items; owner confirms count and thresholds (>=80% unaided per task, zero S1) | Testing plan tasks 1-6, R-014; deferred-not-adopted: blind multi-model generation, hash-lock manifests, mutation testing |
| R-019 | Tauri migration prep (`docs/TAURI_MIGRATION.md`, later) | todo | unassigned | Prep doc lists what Electron-specific pieces (main allowlist, token, updater) map to Tauri; no code change until owner starts it | later |
| R-020 | Machine Sense tier verification | todo | unassigned | Measured trainer-log VRAM runs on representative machines confirm or revise thresholds in `machine_sense.json`; `unverified` flips only on that evidence | CTL-TRAIN-01 |
| R-021 | Data generator script (realistic example datasets for users/tests) | todo | unassigned (owner confirms shape) | Script with CLI-arg counts generates the example dataset; output feeds the existing import path unchanged | `test_import_data.py`, R-027 |
| R-022 | GGUF export format | todo | unassigned | Library GGUF button goes live (no longer Coming soon); export verified on a real adapter | TD-11 family, CTL-EXP-01 |
| R-023 | Ollama export format | todo | unassigned | Library Ollama button goes live; produced artifact loads in Ollama | TD-11 family |
| R-024 | Local API export format | todo | unassigned | Library Local API button goes live behind an explicit local-only design | TD-11 family |
| R-025 | Privacy toggles backend (local-only, telemetry, recovery points, temperature) | todo | unassigned | Validated settings keys + handlers wired one at a time behind the existing toggles; no fake values | TD-17 |
| R-026 | GPU usage / temperature rows | todo | unassigned | `collect_gpu` measures real values via nvidia-smi; rows show them or stay Coming soon — never faked | TD-18 |
| R-028 | Consolidate stale tranche-2 branches; verify divergent integration WIP | blocked | owner (deletion approval) | Tranche 2 landed via PR #14 (R-046). Owner verifies `integration/recovery-20261214` (13 files differ from `main`, incl. storage code — possibly TD-20 WIP) is kept/merged separately, then stale iterations (`origin/feat/ui-debox` `722978d`, local `feat/ui-debox` `d4521b0` chain) and merged `feat/ui-debox-final` refs are deleted only with owner approval | R-046, R-045 |
| R-029 | Repo cleanup execution (dead code, stale docs/screenshots/scripts/deps) | doing | `chore/cleanup-part-b` (owner-approved 2026-12-14; owner merges) | One commit per category, gates green after each, runtime manifest checks unchanged. Done 2026-12-15: 4 stale docs deleted; 53 screenshots deleted (3.79 MB saved); exportItem/hasToken/historyBest chains removed (ratchet clean); sample-data plumbing removed (TD-05 fixed); duplicate license key fixed; lockfiles no longer shipped (TD-10 fixed, packaged gates pass). No branches/worktrees deleted | TD-05, TD-10, R-011 |
| R-072 | `npm run e2e:dev` red at baseline: diagnostics checks, keyboard create/rename, duplicate `e2e-drill` seed | done | harden/production-pass (2026-12-21) | Fixed on branch `harden/production-pass` (not merged): seedRun idempotent, diagnostics reachable in Simple (Open Settings + mode-aware copy), create/rename root cause was a real product dead end (open detail hid the newly created row) fixed in `app/ui/projects.js` (CTL-PROJ-01), 1366x768 check re-anchored to content per owner decision (R-062 span-2 regression, pre-existing), e2e marker wait fixed. Verified: `npm run e2e:dev` RESULT ALL PASS (69 PASS / 0 FAIL). Keep green. | R-071 |

## Open — technical debt (detail in `docs/TECHNICAL_DEBT.md`)

| ID | Title | Status | Owner / branch or PR | Acceptance check | Links |
|---|---|---|---|---|---|
| R-030 | TD-06 concurrency: training proc assignment under lock; export registry critical sections | todo | unassigned | Lock-scoped registry/procs; cooperative-cancel race covered by a test | TD-06 (P1) |
| R-031 | TD-08 recovery tests (reconcile barriers, `reconcile_scores`, stranded `starting` row) | todo | unassigned | Three small tests added; post-insert spawn failures transition to `failed` | TD-08 (P1) |
| R-032 | TD-03 one validation helper (`strict_int`/`require_int`) | todo | unassigned | Single helper; `_payload_int`/`_query_id` delegate; contracts unchanged | TD-03 |
| R-033 | TD-04 entry busy guards + generated `npm run check` module list | todo | unassigned | Every start-type action busy-guarded; check list cannot drift from `app/ui/*.js` | TD-04 |
| R-034 | TD-07 parametrize v1/v2/v3 -> current upgrade tests | todo | unassigned | Interrupted-init + upgrade proven per early version | TD-07 |
| R-035 | TD-09 remainder: pyright (basic), coverage-floor decision, test timeout | todo | unassigned | CI already runs check/lint/tests (R-003); remainder wired or explicitly deferred by owner | TD-09 |
| R-036 | TD-12 hoist progress math to a shared pure module | todo | unassigned | `history` and `training` share one implementation; tolerance identical | TD-12 |
| R-037 | TD-13 dev-startup lazy-import evaluation (cold import ~30 s) | todo | unassigned | Only with a packaged-runner proof; packaged light runtime unaffected | TD-13 |
| R-038 | TD-14 cap retained hardware snapshots (keep last 20) | todo | unassigned | `save_snapshot` prunes; test covers the cap | TD-14 |
| R-039 | TD-15 optional `frame-src 'none'` in both CSP copies | todo | unassigned | Both CSPs updated together with the equality test green | TD-15, CTL-AUTH-03 area |
| R-040 | TD-16 TestClient slice for history/diagnostics HTTP shapes | todo | unassigned | Small TestClient tests land; `_query_id` unit cases added | TD-16 |
| R-041 | TD-11 `models/recommend` measures tier server-side (stop trusting client tier/vram) | todo | unassigned | Server-measured tier/vram used like training-start; client values ignored or validated | TD-11, CTL-TRAIN-01 |
| R-045 | TD-20 two-root storage move (`set_location` with a separate `data_directory`) | todo | unassigned | Copy/verify/remap both roots behind the same busy guards, with a separated-root fixture; Settings copy updated to match | TD-20 |
| R-043 | Offline installer variant (wheels inside the setup) | todo | owner (size tradeoff decision) | Built only if owner accepts ~3.0 GB CUDA setup; otherwise stays described-not-built | `docs/DESIGN.md` packaging |

## Doing

| ID | Title | Status | Owner / branch or PR | Acceptance check | Links |
|---|---|---|---|---|---|
| R-044 | Repo self-explanatory pass: AGENTS.md, ARCHITECTURE.md, ROADMAP, guards | doing | `chore/repo-self-explanatory` (owner merges) | AGENTS guardrail test + roadmap PR guard green in `test:python`/CI; gates green on the branch | R-029 (report attached to the PR, deletions wait for owner "ok") |
| R-047 | App frame/spacing: full-bleed shell, `--page-pad` gutters, hero clamp | doing | `fix/app-frame-spacing` (owner review of frame screenshots, then owner merges) | CTL-FRAME-01 + `frame_measure.cjs` DOM acceptance green at 1920x1080/1366x768/1100x700/960x600/2560x1440 + 125%/150% DSF; Projects above the fold at 1366x768/1920x1080; gates + packaged e2e green | CTL-FRAME-01 |
| R-048 | UI geometry audit at the default window: frame bottom strip + right padding, Mode row wrap, stretched-card void, chart/info/toggle sizing, hero wordmark size, projects-history button alignment (styles.css sections 24-25, geometry/sizing only) | doing | `fix/ui-geometry-audit` (owner merges) | Measured in the running app at 1440x900 before/after: main fills 900px height, main right edge full-bleed (no right padding), Mode buttons one row, no stretched void beside span-8 cards, chart keeps 600:190 aspect, info/toggle targets ≥32px tall, hero wordmark larger in both states (collapsed 52px→~76px at 842px height, bottom margin 56px→10px), projects-history row buttons in one right-edge column with tighter spacing; all four gates green; no colour/copy changes (wordmark font-size owner-directed) | CTL-FRAME-01 |
| R-049 | Remove Sample-data concept end to end; run-detail steps strip training-only | doing | `fix/ui-geometry-audit` (owner merges) | No Sample badge/table or example-data route anywhere (backend route, IPC allowlist, preload, api, UI handlers/helpers, CSS removed; control-chain ratchet clean); Data/Guided import uses real files only; runs job panel shows only the Train step; gates green | R-048, R-027 |
| R-050 | Round-4 simplification: detailed activity on demand, simpler Settings, de-duplicated project detail | doing | `fix/ui-geometry-audit` (owner merges) | Run log collapsed until user opens it (poll keeps it current, capped pane); Settings trimmed/collapsed with larger small text; opening a project replaces its row (no duplicated identity/actions/runs) and hides global Recent runs while drill-down still works; gates green | R-048, R-049 |
| R-051 | Next-step card rethink (named per-project items) + Runs page leads with current job | doing | `fix/ui-geometry-audit` (owner merges) | Projects Next-step card names each project/run (running > paused > failed > ready > done, max 3 + overflow) with per-item actions, no global step strip conflating session state; Runs screen shows the current job panel first when a job exists; gates green | R-048, R-050 |
| R-052 | Hero wave pattern centred; Projects shows projects only — run opens on Runs page with detail + continue | doing | `fix/ui-geometry-audit` (owner merges) | Wave art uses xMidYMid (pattern crosses behind the wordmark instead of a top strip only); no Recent runs/filters/pagination on Projects (section and its helpers/actions removed, control chain clean); project detail lists its runs and a run click loads that job + rich detail on Runs where resume/continue lives; gates green | R-050, R-051 |
| R-053 | Runs: explicit top New run button while a run is going on (save/pause dialog, form on demand); form primary when idle | doing | `fix/ui-geometry-audit` (owner merges) | While running/paused: only a top New run button besides the job; clicking it dialogs to pause (running) or keep (paused) the current run — never deletes it — then reveals the form. When nothing is going on: no top button, form leads the page. Gates green | R-051, R-052 |
| R-056 | Remove Stored-locally pill from Projects; trim run rich-detail to header + preset | doing | `fix/ui-geometry-audit` (owner merges) | No Stored locally pill on Projects (list head or loading skeleton); clicked-run detail on Runs stops after identity/actions + Preset (duplicate progress/loss chart/checks/artifacts/exports/checkpoints/log builders removed, job panel above remains the detail surface); gates green | R-052, R-055 |
| R-057 | Localized dot-matrix loading for abrupt actions; fix project Rename feedback | doing | `fix/ui-geometry-audit` (owner merges) | Check readiness swaps only the machine card (checking card in/out, no whole-page render); data import and Projects refresh show inline dot-matrix loading; rename updates the open detail header immediately and Enter submits the name dialog; gates green | R-048, R-054 |
| R-058 | Archived-tab detail leak, hardware-snapshot row, Settings open latency | doing | `fix/ui-geometry-audit` (owner merges) | A project detail opened from Active no longer renders under Archived (segment guard in detailHtml); Hardware snapshot row removed from run detail entirely; Settings paints immediately (storage sizes deferred with localized loader + in-flight dedupe, measured ~1.7s walk off the critical path); gates green | R-055, R-057 |
| R-059 | Settings modes made real (Simple minimal / Advanced full, no sliders in Settings); deleted-run stale detail fix; project loading min-duration | doing | `fix/ui-geometry-audit` (owner merges) | Simple shows only Mode + Storage location; Advanced adds Privacy, token, Checkpoints, full Storage, Move, Diagnostics — all visible without collapsible sliders (machine card expanded in Settings); deleting a run refreshes/clears project detail + history detail so no stale copy remains or fails to open; project loaders (list refresh + detail) paint immediately and run at least ~2.5s; gates green | R-057, R-058 |
| R-060 | Professional icon set; readiness-check loading held visibly | doing | `fix/ui-geometry-audit` (owner merges) | Nav/brand glyphs redrawn on one 24px grid at one stroke weight (sliders for Settings, filled play/bars/knobs, symmetric compass needle, rounded folder, centred brand waves); Check readiness holds its checking card at least ~2s even when the backend answers instantly; gates green | R-054, R-057 |
| R-061 | Next-step shows only latest-run project; machine expansion capped; theme in Settings + new Simple options | doing | `fix/ui-geometry-audit` (owner merges) | Next-step card contains one named item (most recent run across projects) + its timeline; expanding Your computer details scrolls in a capped pane and no longer stretches the Next-step card (boxed void gone); header theme toggle removed everywhere, Appearance lives in Settings (both modes) with Opening-screen and Reduce-motion as new Simple-only options; gates green | R-059, R-060 |
| R-066 | Opening a project replaces the whole list; instant Active/Archived switching | doing | `fix/ui-geometry-audit` (owner merges) | While a project detail is open in this segment no other project rows render (Close restores the list, detail scrolls into view on open); segment switches paint from a per-segment cache instantly and revalidate in the background without the 2.5s loader floor (initial/refresh loads keep it); stale-segment load results discarded; gates green | R-062, R-064 |
| R-065 | Compact machine card; details toggle below content (Show/Hide) | doing | `fix/ui-geometry-audit` (owner merges) | Your-computer header/verdict/button/metric spacing tightened and proportioned; collapsible details on Projects use a toggle under the body reading Show/Hide details (capped scroll pane); Settings machine card stays fully expanded in both modes with no slider; gates green | R-062, R-063 |
| R-063 | Runs first-open run identity; compact Your-computer details | doing | `fix/ui-geometry-audit` (owner merges) | ensureJob seeds the active project from settings before choosing a job (no anonymous newest-overall run on cold open); job panel header names project + Run # + repo/dataset/tier/quant and re-renders once the projects list lands; Your-computer details drop RAM row, tier reasons and limits, and list only fitting models; gates green | R-061, R-062 |
| R-068 | Dataset portion slider (1-100%) replaces fixed 500-row sample; Start training lands on run view | doing | `fix/ui-geometry-audit` (owner merges) | Estimate area reformatted around a Portion-of-dataset slider (live %/row label, backend sample validation widened to 1..200,000 with percentage-derived counts, smaller-than-500 datasets handled by the same percentage); fixed-sample buttons/copy removed end to end; successful Start training scrolls to the run view with no back option shown; gates green | R-065, R-067 |
| R-069 | Start-training landing + persisted sample cap (schema v6) | doing | `fix/ui-geometry-audit` (owner merges) | Advanced Start now resets form mode and scrolls to the run view (no Back-to-run left behind); sample_rows persisted on the run (v6 column), honored by step/ETA computation, job estimate, and resume args — displayed totals match the capped training; gates green | R-065, R-068 |
| R-071 | UI copy de-slop: human-voice rewrite of user-facing strings (copy only) | doing | `fix/ui-geometry-audit` (owner merges) | Every mandated fix landed (Guided eyebrow/heading dedupe + Start -> Start guided setup; Data one-line page head + export-format wall behind a disclosure; Models generic error -> actual cause + verb-object retry; Runs preset paragraph -> one line; Evaluation two explainer paragraphs cut; Library subtitle deleted; Settings one line per mode; Coming-soon GPU metric rows -> helper line); buttons are verb+object; no geometry/colour/logic/structure change (diff touches string literals only, no styles.css); before/after table with reason codes A-G; app walked in the running dev build before and after; `npm run check`, `lint:python`, `test:python`, `test:node` green with test assertions updated to the new strings — verified 2026-12-16 on this branch (check PASS, lint PASS, test:python 342 passed/2 deselected, test:node 36/36 PASS; before/after walk of all 25 screens captured; `ui_logic` Library-label assertion updated; diff string-literals + the three mandated structural touches only, no styles.css) | R-048 (same branch) |
| R-070 | Evaluation made clear: two named ways, no duplicate Run test | doing | `fix/ui-geometry-audit` (owner merges) | Top-of-page Run test button (silently re-ran only the validation check) removed with its handler; ask card now headed Ask both models the same question with a Your question label and Ask both models button; automatic checks grouped under Score your trained model on examples it did not train on with a plain split explanation, Scoring method label, and validation/held-out cards carrying their own headings, explanations and buttons (Check validation examples / Run held-out check (once)); no scoring logic changed; gates green | R-069 |
| R-067 | Start tuning replaces Open in Guided; starter-template and manual-path import removed | doing | `fix/ui-geometry-audit` (owner merges) | Project surfaces (list row, detail head, Next-step item) offer Start tuning -> Runs form bound to that project (showNewRunForm) instead of Open in Guided (method/handler/strings removed); starter-template download removed end to end (backend route, allowlist, preload, api, UI) with error copy reworded; manual path field + Check my file removed — upload/drop/picker auto-checks via the same import path; gates green | R-063, R-064 |
| R-064 | Next-step Runs opens that specific run; Guided entry is project-aware | doing | `fix/ui-geometry-audit` (owner merges) | Next-step Runs button loads that item's run on the Runs page (project-run-open, incl. project-less runs) instead of navigating bare; Guided entryStep derives the landing step from the active project's own latest status/dataset (paused/running/failed -> Train, completed -> Try, no dataset -> Data, dataset without model -> Goal), with stage-accurate Next-step text for data-ready projects; gates green | R-051, R-063 |
| R-062 | Projects grid reshape (span-8 list + machine spanning rows); Projects/Runs paint-first latency | doing | `fix/ui-geometry-audit` (owner merges) | Your projects matches Next-step width with Your computer spanning both rows (details pinned bottom, no boxed void); Projects and Runs paint immediately from cached state and fill localized (machine card, next-step card, form selects, estimate) instead of blocking on catalog/download/projects loads; gates green | R-058, R-061 |
| R-054 | Elegant project-detail actions, middle hero-wave offset, Next-step timeline, active-nav hover fix | doing | `fix/ui-geometry-audit` (owner merges) | Project detail shows one primary action + More menu (Rename/Archive/Delete) set apart from the list head; hero wave uses a centred offset viewBox between the old top-strip and full-flood positions; Next-step card shows the top project's labelled timeline; active nav item keeps visible colours on hover in both themes; gates green | R-051, R-052, R-053 |
| R-055 | Runs page exclusive modes: ongoing run OR new-run form, never both | doing | `fix/ui-geometry-audit` (owner merges) | While a run is going on the page shows only that run (+details/log) with a top New run button; confirming the save/pause dialog switches the whole page to the form alone (Back to run returns); starting/resuming a run hides the form again. When nothing is going on the form is primary with no top button (a clicked terminal run still opens in run view). Gates green | R-051, R-053, R-054 |
| R-073 | Dataset insights: comprehensive per-dataset visualization on the Data screen | doing | `fix/ui-geometry-audit` (owner reviews the design in the app) | `GET /v1/system/datasets` + `POST /v1/system/datasets/stats` (service `ts_backend/datasets/analysis.py`) feed a Data-screen section with split donut, length/token histograms, vocabulary bars, character composition, quality checks + 0-100 health score, question/answer scatter, outliers and per-split previews; bounded (row cap, clipped text), no dataset text in DB or logs. Layout: once a dataset exists the upload UI + session report collapse behind a single **Upload new set** action (panel opens on demand, closes after upload); first run keeps the inline import card. Python + Node tests green | R-027, `test_dataset_analysis.py` |
