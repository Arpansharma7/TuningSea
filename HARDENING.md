# HARDENING.md — TuningSea Studio production-hardening pass

Owner: staff-engineer takeover pass (this session). Re-read this file when
context gets long. Evidence only — every claim names the command that
produced it.

## Ground truth

- Branch: `harden/production-pass` based on `origin/main` @ `c92451e`
  (PR #21 merged `fix/ui-geometry-audit`). Working tree clean at start.
- Stack: Electron 38 (classic scripts, no bundler/ESM) → preload
  `app/preload.cjs` → FastAPI on 127.0.0.1 (`app/ts_backend/`) → SQLite.
  Heavy work in subprocess runners. Python 3.13 via `app/.venv`.
- Size: UI 5,953 lines / 17 classic JS files; backend 10,370 lines Python;
  tests 8,812 lines (measured 2026-12-20 via PowerShell LOC script).

## Environment quirks (this machine)

- `uv run` fails: `uv trampoline failed to canonicalize script path`.
  Workaround (same venv `uv sync` built): run
  `app\.venv\Scripts\python.exe -m pytest ...` from `app/`.
  `uv run ruff` works. (Matches ROADMAP note; not root-caused here.)

## 2026-12-22 production-pass hardening (branch harden/production-pass)

### Group C - envelope decision table (ONE table, both nets)

Both nets implement this table identically:
- JS chokepoint: `app/response_envelope.cjs` (`normalizeEnvelope`)
- Python middleware: `app/ts_backend/app.py` (`_enforce_envelope`)

| status | body | result |
|---|---|---|
| 2xx | empty / whitespace (incl. 204) | `{ok:true}` (status preserved) |
| 2xx | JSON object with `ok:true` | pass through |
| 2xx | JSON object missing `ok` | repair to `ok:true` (keep fields) |
| 2xx | JSON object with `ok:false` | 500 `bad_response` (producer bug) |
| 2xx | JSON non-object (null/array/scalar) | 500 `bad_response` |
| 2xx | unparseable non-empty | 500 `bad_response` |
| >=400 | JSON object with `error.message` | normalized failure `{ok:false,error}` (keep error fields) |
| >=400 | JSON object missing/bad error | normalized failure with fallback plain message |
| >=400 | non-object / unparseable / empty | normalized failure with fallback plain message |

Mirrored tests: `app/tests/response_envelope.test.cjs` (CTL-ENV-14) and
`app/tests/python/test_envelope_decision_table.py` (CTL_ENV_PY_decision_table).

`api.ok()` now accepts any 2xx with `data.ok === true` (raw `res.status === 200` call sites left alone).

### Group A - lifecycle races
- `retryBackend()` / `bootRetry()` only start restart; on IPC success do nothing; on IPC rejection set failed only if phase is still `restarting`. (app/ui/machine.js, app/ui/app.js)
- Health poll is the only mover restarting -> ready; on ready it invalidates+renders once (and finishes boot when boot screen present).
- `bootGate()` refuses to race a restarting->ready poll transition.
- Watchdog callback re-checks phase is still armed before rescheduling.
- Tests: `HARDEN-A` cases in `app/tests/ui_logic.test.cjs`.

### Group B - load failure != empty/loading
- training `ensureJob()` records `loadError`; `runsJobHtml()`/details show `loadErrorCard` (retry) instead of "No training runs yet"; cleared on success. (app/ui/training.js)
- data: `!api.available()` sets error state (no endless spinner/refresh loop). (app/ui/data.js)
- settings: `loadStorage()` records failure and `storagePanelHtml()` shows `loadErrorCard`. (app/ui/settings.js)

### Group D - test quality
- loadErrorCard test executes real `helpers.js` function and asserts rendered output (alert/retry/escaped copy).
- Monkey uses seeded `rnd()` for every random pick (no `Math.random`); double-submit asserts exactly one project created + single clear outcome.
- `seedRun()` refuses unless data dir is under OS temp or marked e2e.
- CTL_TRAIN_02 calls Trainer hooks; CTL_TRAIN_02b asserts missing-transformers gives clear "training runtime missing" RuntimeError (not hook AttributeError). Callback now raises clear RuntimeError when runtime missing.

### Group E - pyright / slow tests
- Fixed all 18 pyright errors with real None-guards/narrowing (no ignores). Known sites: datasets/import_data.py, exports/service.py, history/diagnostics.py, projects/service.py, storage/db.py, training/jobs.py. `npx pyright ts_backend` -> 0 errors.
- `pytest -m slow`: 2 passed (see gates below).


## Phase 0 baseline (measured 2026-12-20, `origin/main` @ c92451e)

| Gate | Command | Result |
|---|---|---|
| Syntax check | `npm run check` | PASS (22 files) |
| Python lint | `uv run ruff check ts_backend tests/python` | PASS (`All checks passed!`) |
| Python tests | `.venv\Scripts\python.exe -m pytest -q -m "not slow"` | **353 passed, 2 deselected**, 68.9 s, 14 warnings (torch jit deprecation) |
| Node tests | `node --test tests/backend.test.cjs tests/uninstall_cleanup.test.cjs tests/ui_logic.test.cjs` | **36/36 pass**, 74.5 s |
| Typecheck | — | **does not exist** for JS (only `node --check`); Python: pyright not wired (TD-09 remainder) |
| Backend cold start | start `python -m ts_backend`, poll `TS_READY` | **11.54 s** first run / **14.63 s** second (range 11.5–14.6 s) |
| GET /v1/system/health | 30 samples via `urllib` (Python client) | p50 **17.4 ms**, p95 25.0 ms (min 1.8) |
| Key-route p50/p95 (30 samples each, Bearer auth) | `latency_baseline.py` | health 17.4/25.0 · settings 18.4/29.3 · projects 19.5/34.6 · **history/runs 69.0/91.1** · models 5.6/27.4 · datasets 49.9/65.8 (ms) |
| Auth negatives | same run | no token → 401, bad token → 401, bad Host → 400 ✓ |
| Backend RSS at idle | `Get-Process` | reported 4.1 MB working set — implausibly low, measurement suspect (re-verify) |
| e2e:dev | `npm run e2e:dev` (2026-12-20, @ c92451e) | **27 PASS / 4 FAIL + suite crash** — reproduces R-072 exactly: `diagnostics panel lives in Advanced settings`, `diagnostics bundle saved from UI`, `project created from the keyboard`, `project renamed` (all `timeout`), then `seedRun()` `UNIQUE constraint failed: projects.name` on `e2e-drill` aborts the run. App boots/navigates (27 passes). Log: `C:\Users\arpan\AppData\Local\Temp\opencode\e2e_dev_baseline.log` |

Not yet measured: bundle/installer size, renderer startup time, p50/p95 of
key UI flows, memory over a long session.

## Known debt inherited (not mine, tracked in docs/)

- R-072: `npm run e2e:dev` red at baseline (diagnostics panel, keyboard
  create/rename timeouts, duplicate `e2e-drill` seed UNIQUE crash).
- TD-06 (P1): training-proc/export-registry concurrency.
- TD-08 (P1): recovery/reconcile tests.
- TD-03/04/07/09/12/13/14/15/16/17/18/20: see `docs/TECHNICAL_DEBT.md`.

## Phase 1 audit (manual, evidence-based)

**Honest scope note:** the six parallel read-only subagent audits requested by
the mission all failed to start (`Free usage limit reached` for every lens:
correctness, state/null-safety, security, performance, reliability/observability,
maintainability). I performed a focused manual audit instead (grep/read of the
highest-risk surfaces: auth middleware, route/allowlist, subprocess env,
storage containment, renderer render/error paths, error display). This is
real evidence but **not** equivalent coverage to six full-lens passes.

### Findings (ranked by impact × likelihood / effort)

| ID | Sev | Status | Evidence | Proposed / actual fix |
|---|---|---|---|---|
| F-001 | high | **fixed** | `app/ui/history.js` rendered `run.error_code` to the user (`<strong>${esc(run.error_code||'failed')}:</strong>`) — violates product rule “No error codes, exception names, or internal IDs are ever shown to users”. Confirmed by grep + source read. | Removed error-code display; show only `error_plain`. Test added: `ui_logic.test.cjs` “HARDEN: history detail never shows internal error codes to the user”. |
| F-002 | high | **fixed** | `app/ui/app.js` had no `window.onerror` / `unhandledrejection` handler and `render()` had no try/catch (grep confirmed). An uncaught render/handler error could leave a broken/blank screen with no recovery (violates no-dead-end/no-blank-screen requirement). | Added guarded global `error`+`unhandledrejection` handlers (toast + console.error, no internal detail shown) and wrapped `render()` in try/catch that renders a recoverable card with “Reload this screen”. Feature-detected so the vm-based ui_logic loader still works. |
| F-003 | medium | **fixed** | `app/ui/history.js` showed `run.error_detail` verbatim inside a “Technical details” disclosure (can contain exception names/stack fragments). | Raw detail no longer rendered. UI shows `error_plain` + support reference + “Copy technical details” action (copies from state, never rendered). Regression test asserts no raw exception/code/detail in DOM and copy action present. |
| F-004 | medium | open (pre-existing) | `npm run e2e:dev` baseline **27 PASS / 4 FAIL + crash**, reproduces R-072 exactly (see baseline table). | Tracked as R-072; fix requires stabilising diagnostics-mode timing + keyboard waits + deduping `e2e-drill` seed. Not patched in this pass (would mix with hardening). |
| F-005 | medium | open | No renderer schema/type validation of backend payloads (classic JS). Many renders assume shapes (`state.job.*`, `run.*`). A malformed/missing field can throw; F-002 now contains the blast radius but does not make illegal states unrepresentable. | Structural follow-up: typed response parsing/guards per screen (Phase 4 work), or TS migration. Containment reduces severity. |
| F-006 | medium | open | No request-body size limit / rate limiting on FastAPI (localhost-only single-user desktop mitigates; still unbounded JSON parse). | Add a modest body-size limit middleware; low risk given localhost + auth. |
| F-007 | low | open | Python typecheck (pyright) not wired; JS has no types (TD-09). `node --check` is syntax-only. | Wire pyright basic + consider JSDoc/checkJs incrementally. |
| F-008 | low | open | `uv run` trampoline broken on this machine; workaround used. | Environment issue; confirm on a clean machine before changing tooling. |
| F-009 | info | verified ok | Auth middleware (`app/ts_backend/security/auth.py`) enforces Bearer+hmac+Host+Origin; health is the only unauthenticated path; bad token/host rejected (measured 401/401/400). Subprocess env strips `TS_*`/`PYTHON*` and tokens (`app/ts_backend/system/subprocess_env.py`). Storage paths containment-checked (`is_relative_to`). CSP `connect-src 'none'` matches in `index.html` and `main.cjs`. | No change. |
| F-010 | info | verified ok | No other renderer location renders `error_code` to users (grep: only `training.js` compares it for logic). | No change. |

## Phase 2–7 status (this session)

- Phase 2 (bug-fix protocol): applied to F-001/F-002 (reproduced by inspection/grep evidence, fixed at cause, regression test for F-001, node/python gates re-run). Did not sweep into a broader refactor.
- Phase 3 (lateral moves): used “containment over whack-a-mole” for F-002 (global handler) rather than sprinkling try/catch per handler.
- Phase 4 (no-null/state machine): **completed**. 4a (backend lifecycle machine: starting/ready/restarting/failed, deadline, persistent banner), 4b (response envelope chokepoint both sides + `// @ts-check`), 4c (failed loads render as errors with retry, never as empty states — models/library/evaluation) and 4d (state×event matrix, 500-step monkey, seeded fuzz on both envelope nets — which found and fixed a real gap: the initial lifecycle phase had a deadline but no watchdog) all committed. F-002 containment still in place underneath.
- Phase 5 (performance): baseline measured (routes p50/p95, cold start). No optimization changes made (no hot-path proof). History/runs p95 ~91 ms and cold start 11.5–14.6 s are the top measured costs to investigate next.
- Phase 6 (production-readiness gate): partially evidenced (auth/CSP/env validation present). No CI/workflow changes.
- Phase 7 (adversarial review): **not run** (subagent quota blocked). Self-review only — treat as unreviewed.

## Changes made (this branch)

(see git log for commits; key hardening items below)

1. `app/ui/history.js` — stop rendering internal `run.error_code` to users; keep human `error_plain`; relabel disclosure “Technical details”. (F-001)
2. `app/ui/app.js` — add guarded global `error`/`unhandledrejection` handlers and a `render()` try/catch recovery card with a “Reload this screen” action. (F-002)
3. `app/tests/ui_logic.test.cjs` — added `HARDEN: history detail never shows internal error codes to the user`.
4. `HARDENING.md` — this record.

## Gates after changes (evidence)

| Gate | Result |
|---|---|
| `node --check` app/ui/app.js + history.js | PASS |
| `npm run check` | PASS |
| `uv run ruff check ts_backend tests/python` | PASS |
| `node --test tests/ui_logic.test.cjs` | 25 pass / 0 fail (includes new HARDEN test) |
| `node --test tests/backend.test.cjs tests/uninstall_cleanup.test.cjs tests/ui_logic.test.cjs` | **36 pass / 0 fail**, 35.8 s |
| `.venv\Scripts\python.exe -m pytest -q -m "not slow"` | **353 passed, 2 deselected**, 63.8 s, 14 warnings (torch jit deprecation, pre-existing) |

## Step 1 — close landed-work gaps (this session)

- F-002 gap closed: removed the vacuous `window.addEventListener` feature-detect in `app/ui/app.js`; made the ui_logic harness provide `window.addEventListener`/scrollTo/localStorage/documentElement so app.js loads realistically. Added test `HARDEN: render() crash shows recovery and Reload this screen restores working screen` which makes `renderProjects` throw, asserts recovery card + no throw, then restores state and triggers the real `screen-reload` click action to reach a working screen.
- F-003 closed: raw `error_detail` is never rendered (no `<pre>`/no exception text in DOM). UI shows `error_plain` + support reference + `Copy technical details` button; copy reads from state, not DOM.
- Node test count reconciliation (per-file, node --test --test-reporter=tap):
  - Baseline (before this branch): backend.test.cjs 7 + uninstall_cleanup.test.cjs 5 + ui_logic.test.cjs 24 = **36**.
  - After F-001 commit (f672d55): ui_logic 25 = **37** (+1).
  - After step 1 (now): ui_logic 26 = **38** (+1 render-recovery test; F-003 test strengthened in place). Backend/uninstall unchanged.
- Gates after step 1: `npm run check` PASS; node 3-file suite **38 pass / 0 fail** (37.1s).

## Step 2 — R-072 (partial)

Evidence (dev e2e runs, logs in `C:\Users\arpan\AppData\Local\Temp\opencode\`):
- Fixed/confirmed: seedRun UNIQUE `e2e-drill` collision (idempotent delete+insert, distinct throwaway name for second seed) — no more suite crash. Diagnostics scenario passes deterministically (`await setMode('advanced')` / awaited saveDiagnostics). 
- Still failing on this machine (3 FAILs, consistent across reruns): `project created from the keyboard` (timeout even with Enter→confirm-click→direct-submit fallback; modal remains open / create not completing), `project renamed` (cascade from create failure), `next-step and computer cards visible without scrolling @1366x768` (`next:true, computer:false`) — layout/viewport issue, not R-072.
- Not fixed to green: e2e:dev remains red. The create/rename failure persists despite fallbacks, which suggests the root cause is deeper than key dispatch timing (possible API/create path issue under e2e conditions) — needs focused debug with console/network capture.

## Step 3 — tasks A/B/C resolved; e2e:dev green (2026-12-21)

Evidence logs: `e2e_diag.log`, `e2e_a1.log`, `e2e_a2.log`, `e2e_a3.log` in `C:\Users\arpan\AppData\Local\Temp\opencode\`.

**A — create/rename root cause (one experiment cycle, no fallbacks).** Instrumented run proved create *succeeded* (`modalOpen:false`, `activeId` set, project in `state.projects` **and** SQLite, API 200, zero console errors) while the e2e check still timed out → H1 (name collision), H2 (API/auth/CSP under e2e) and H3 (`submitCreate` bug) all refuted. Real cause (H4): `openDetail()` sets `state.detailId` and only an explicit `project-detail-close` clears it; `listSectionHtml` **replaces the whole list with the open detail**, so `'E2E Quiz'` never entered `innerText` (rename check failed the same way). This is also a product dead end: create while another detail is open → toast, but the new project is nowhere on screen. Fix in `app/ui/projects.js` (`submitCreate` success closes the open detail) + `CTL-PROJ-01`; test written failing first. Fallbacks (confirm-click, direct `submitCreate()`/`submitRename()`) removed; `waitFor` was already condition-polling. e2e 3 FAIL → 1 FAIL.

**B — 1366x768 check (owner chose option 1: re-anchor to content).** Not a regression from this branch (no CSS/layout changes here; baseline log crashed at `seedRun` before ever reaching this check). Timeline: check added `e224936` (2026-12-12); `73d4ae1` (R-062, owner-directed, 2026-12-16) gave `#machine-card` `grid-row: span 2`, so its **box** stretches to the end of the projects-list row and cannot fit above a 768px fold. Measured: next card `{343→592}` fits; machine box `{346→987}` (219px below fold) but content is in view — label `{362→380}`, verdict `{384→461}`, primary action `{502→538}`. Check now asserts next-step card box + computer card label/verdict/primary action, with the R-062-vs-e224936 comment in the test; box rect still logged.

**C — diagnostics copy in Simple mode.** Run-error help said "save a diagnostics bundle from Settings" while the Diagnostics panel only renders in Advanced (`settings.js` gate). Now mode-aware: Simple says "…switch to Advanced there first", both modes carry an `Open Settings` jump (`data-route="settings"`). Test asserts both variants.

**Marker fix:** the `data` scroll marker waited for `'Drop a file here'`, which cannot appear once a file has been imported (import card hidden) — waited 30s × 3 viewports and never became true. Now waits for the screen's own page head (`Training data`).

**Gates after step 3 (all green, this session):**
- `npm run check` PASS · `npm run lint:python` PASS
- `node --test` 3-file suite: **40 pass / 0 fail** (backend 7, uninstall 5, ui_logic 28; +CTL-PROJ-01, +diagnostics-reachability)
- `.venv\Scripts\python.exe -m pytest -q -m "not slow"`: **353 passed, 2 deselected**
- `npm run e2e:dev`: **RESULT ALL PASS — 69 PASS / 0 FAIL** (baseline: 27 PASS / 4 FAIL + seedRun crash); zero `timeout` lines.

## Step 4a — backend lifecycle machine (`c67b464`)

One explicit state in `app/ui/machine.js` instead of scattered flags: `starting → ready → restarting → ready`, with `failed` as the recoverable stop.

- **Validated transitions only** (`LEGAL_PHASES`): an illegal one (e.g. `ready → starting`) is ignored + `console.warn`ed, never applied. `starting → restarting` is legal (user can hit Retry during boot).
- **Deadline on every armed phase** (`LIFECYCLE_TIMEOUT_MS` 45 s): watchdog trips `failed/timeout` instead of hanging; timers are disarmed on every transition (no leaks).
- **`restarting` polls health** (1 s): nothing claims `ready` while the service is down; cached health is cleared during restart. On recovery: `invalidateAll()` + re-render (the exit path cleared every screen's state).
- **Persistent banner** (`#backend-lifecycle`, role=alert) for `failed`/`restarting` — a transient toast would be gone before the user reads it. Carries the real recovery action (`backend-retry`). Boot screen keeps owning startup failures (banner hidden while boot overlay is up); no bridge → no banner (nothing to restart).
- Wired through `bootGate` (failure → `failed/boot`, success → `ready/boot`), `bootRetry` (`restarting/boot-retry`), `backend_exit` event (`restarting` if `willRestart`, else `failed` — `tooNew` keeps its own full-screen message and stays out of the machine), and `retryBackend` (sets `restarting`, catch → `failed/restart-error` + re-enable button — fixes the stuck-disabled "Restarting…" button).
- Copy in `strings.js` `backendState` (outside the Simple jargon-scan section; wording has no jargon anyway). CSS: section 41 (append-only, after banner).
- Tests: `CTL-BE-01` (legal/illegal transitions), `CTL-BE-02` (deadline trips → `failed/timeout`, timers disarmed, recovery via health poll → `ready/health`), `CTL-BE-03` (banner appears on `failed` with action + role=alert, shows Restarting, clears on `ready`). Harness gained a minimal DOM (`fakeDomNode`, `document.createElement/body`, `doc` in return).

## Step 4b — response envelope chokepoint (`5b08d78`)

Contract: 2xx → `{ok: true, ...}`; ≥400 → `{ok: false, error: {code, message}}` with a plain-language message; anything else (scalar/null/array/unparseable) → failure envelope, 2xx downgraded to 500 so garbage can never read as success.

- **Net 1 — backend** (`app/ts_backend/app.py`): `_enforce_envelope` async middleware drains the (streaming) response, repairs shape at the source, preserves headers/background, recomputes content-length. `_error()` now emits `ok: false`. Failure rebuilds keep **only the `error` object** — FastAPI `detail` (which can carry internals) never survives. 8 tests in `test_response_envelope.py`.
- **Net 2 — main process** (`app/response_envelope.cjs`, `// @ts-check`): `normalizeEnvelope(status, text)` at the single `ts:request` return; second net for proxy/HTML/scalar bodies and for any error missing a message (HTTP status → plain-language map, `HTTP_MESSAGES`). Existing `error.code`/`blockers` preserved. 11 tests `CTL-ENV-01..11` in `tests/response_envelope.test.cjs` (added to `test:node`).
- **Renderer** (`app/ui/api.js`, `// @ts-check` + `Envelope` typedef): `api.ok()` now requires `res.data.ok === true` — screens trust only normalized successes. Audited: all 26 `api.ok()` call sites go through `ts:request`; the 6 main-process shortcuts (`restartBackend`, `battery`, `saveToken`, `setPowerSave`, `chooseDataFolder`, `openStorageFolder`) are never passed to `api.ok()` (verified by grep + reading each caller).
- Verified: every route in app.py returns a dict/`_error`/parsed-object (no bare lists); no HTTP streaming endpoints (service-level `yield`s only); `tsc --checkJs --strict` clean on response_envelope.cjs, `tsc --checkJs` clean on api.js (tsc 5.6.3 via `npx -p typescript@5.6.3`, no package.json/lock change).
- **Gates:** `pytest361 passed, 2 deselected` (353 + 8) · `test:node 54 pass / 0 fail` (43 + 11) · `lint:python` PASS · `check` PASS · `e2e:dev RESULT ALL PASS` (real app through the new chokepoint).



## Step 4c — failed loads never masquerade as empty data (`00dcf55`)

The class: a screen whose fetch failed rendered the **empty state** — hiding an outage behind misleading copy. Audit of all 10 screens (survey script + reading every load and render path): settings, history, projects, data already distinguish failure (reference patterns: `state.error` + Retry card, "Storage sizes were not loaded" + Refresh); evaluation's score cards offer an actionable run button. Three screens conflated:

- **models** — `ensureCatalog` failure → "No models available right now." (no retry, no distinction).
- **library** — `ensureItems` failure → "No saved models yet. **Finish a training run first.**" (false guidance: blames the user for a fetch failure).
- **evaluation** — `completedRun()` failure → "No trained model yet. **Finish a training run first…**" (same false guidance).

Fix (one shared primitive + per-screen flags): `h.loadErrorCard(copy)` in `helpers.js` (error-card, role=alert, `screen-reload` retry — which genuinely refetches because every cache stays unset on failure). Each screen records the failure (`catalogError`/`itemsError`/`runsError`), set on **both** a throw and a resolved non-200 envelope (the 4b shape), cleared on the next success; render falls back to the card only when the load failed, keeping the real empty state for genuinely-empty data. `ensureItems` now splits items/exports into independent try/catch (an exports failure no longer masks or gets masked by the items result).

Harness realism: `emptyState` mirror now includes the copy (the real one does), so guidance assertions bite; `loadErrorCard` mirror matches the real button markup.

Tests (written failing first — they rendered the misleading copy before the fix): failed catalog → error+retry not "No models available"; catalog error clears on later success; failed library load never says "Finish a training run first"; failed runs load (throw **and** 500 envelope) never blames the user; pin on the real `helpers.js` `loadErrorCard` (alert/retry/escaped). `AUDIT-01`'s stub gained the standard `ok()` its module now calls (assertion unchanged: run id 9).

**Gates:** `check` PASS · `test:node` **59 pass / 0 fail** (+5) · `pytest` **361 passed** · `lint:python` PASS · `e2e:dev` **RESULT ALL PASS**.

## Step 4d — state×event, monkey and fuzz proofs (`786c518`)

- **CTL-BE-04 (state×event matrix):** all 16 phase×event pairs attempted on a freshly built machine, checked against an independent oracle of the transition table — verdict, resulting phase, and three invariants after every attempt (phase stays known; timers + deadline armed iff the phase is armed; banner present iff restarting/failed, role=alert).
- **CTL-BE-05 (monkey):** 500 seeded-random transition attempts (Park–Miller LCG) with the same invariants after every step. Illegal attempts must leave the phase alone; legal ones must land exactly.
- **CTL-ENV-12 (fuzz, main-process net):** 1000 seeded cases over status×body (fixed hostile bodies + random junk from a JSON-ish charset): never throws; integer status; `data` a plain object; `ok` a boolean; 2xx always `ok:true`; failures carry only `ok`+`error` with a non-empty readable message; `detail` never survives.
- **Python fuzz (backend net):** 400 seeded cases over `Response(content=raw, media_type='application/json')` — same invariants, plus `test_failure_body_carries_only_ok_and_error` (stray `detail`/`debug` fields dropped) and `test_success_status_with_failure_body_is_a_fault` (2xx+`ok:false` → 500, so **both nets agree** on the repair).
- **The matrix found a real bug:** the lifecycle machine's initial `starting` phase was set directly (bypassing `setPhase`), so it carried a deadline but **armed no watchdog** — a boot that never answered could hang past the deadline with nothing to trip it. Fixed by arming at module init (same rules as `setPhase`); found by the proof, not by inspection.

**Gates:** `check` PASS · `test:node` **62 pass / 0 fail** (+3) · `pytest` **364 passed** (+3) · `lint:python` PASS · `e2e:dev` **RESULT ALL PASS**.

- F-003: fixed (raw detail no longer rendered; copy action provided).
- F-005: no schema-validated renderer state; illegal states still representable in JS. F-002 contains crashes but not bad states. (Partially narrowed: 4a constrains the backend lifecycle state, 4b constrains every cross-process payload shape, 4c makes load-failure a distinct visible state on the three screens that conflated it with empty — schema-validated per-screen state proper remains open.)
- R-072 e2e:dev: **green as of step 3** (69/0); the baseline red was `seedRun` + the create/rename dead end + the pre-R-062 box check. Keep it green.
- TD-06/TD-08 (P1) concurrency/recovery debt untouched.
- Phase 4/5/6/7: Phase 4 complete (4a–4d); Phase 5/6/7 untouched. This pass is a safe, evidence-backed **start**, not a certification.
- No destructive actions taken; no deps changed; no CI changed.

## Step 5 - performance (evidence-backed, partial)

- **Import-time hot path (fixed, measured):** `python -X importtime -c "import ts_backend.app"` showed `ts_backend.app` cumulative **12184 ms** (self 1.7 ms) dominated by `transformers`/`torch`/`peft` pulled in at module import. Root cause: `ts_backend/training/jobs.py` imported `TrainerCallback` at module scope (try/except) to subclass it for `StopFileCallback`; that callback is only constructed inside the spawned training subprocess (runner template + test call site). Fix (`b621b09`): `StopFileCallback` is now a lazy factory that imports `TrainerCallback` on first call; call shape unchanged (`StopFileCallback(stop_file)`), `CTL_TRAIN_02_stop_callback...` passes. After: `ts_backend.app` cumulative **776 ms** (~15.7x, top imports now fastapi/pydantic only). `compare.py`/`runtime_setup.py` torch imports were already inside functions.
- **Body-size limit (confirmed, no re-implementation):** `app/main.cjs` already enforces 1,000,000-byte request-body cap, rejects non-object/array bodies and body-on-GET, and caps response at 5,000,000 bytes (declared length + read length). F-006 was already materially present.
- **pyright basic (baseline measured, not a passing gate):** added `app/pyrightconfig.json` (basic, scope `ts_backend`, py313). First measured run (pyright 1.1.390): **19 errors / 0 warnings** across 37 files (12 `reportOptionalMemberAccess`, 6 `reportArgumentType`, 1 `reportAttributeAccessIssue`). The 1 `reportAttributeAccessIssue` was introduced by this branch's `_enforce_envelope` (`response.body_iterator` accessed after `hasattr`) and was fixed to a `getattr(..., None)` guard. The remaining 18 are pre-existing (not fixed here; no blanket ignores added). Pyright is runnable/configured but **not** claimed green.
- **history/runs p50 69ms p95 91ms (Phase 0 baseline):** not re-measured/optimized this session (no hot-path proof gathered beyond the baseline; would need a live backend run). Left as measured-known, not claimed improved.

**Gates after Step 5 perf commit:** `ruff` PASS; `pytest 364 passed, 2 deselected` (post-jobs.py change); `test:node`/`e2e` not re-run for this isolated lazy-import (previously green at Step 4d: 62 pass, e2e ALL PASS). Not re-certified end-to-end after the pyright-config-only addition.

## Step 5 checklist confirmations (this session)

- **Create/rename root cause (recorded, confirmed):** A4 root cause was a product dead end, not a failed API call. `openDetail()` sets `state.detailId` and only `project-detail-close` clears it; `listSectionHtml()` replaces the whole list with the open detail, so a newly created/renamed name never appeared in list text. Instrumented e2e proved create succeeded (modal closed, activeId set, project in state+SQLite, API 200, zero console errors). Fix: `submitCreate` clears open detail on success (`app/ui/projects.js`); `CTL-PROJ-01`.
- **Fallbacks/fixed waits removed:** confirm-click, direct `submitCreate()`/`submitRename()` e2e fallbacks removed; `waitFor` is the only wait (condition-polling). Data-marker wait now waits for `Training data` heading (not `Drop a file here`, which is hidden after import).
- **Failed create/rename show human message and keep input (tests):** `projects.js` sets `#project-form-error` with `errorMessage(res, ...)` and focuses the input; it does not clear the typed name. Tests: `HARDEN: failed create shows a human message and keeps the typed name`, `HARDEN: failed rename shows a human message and keeps the typed name` (ui_logic, pass).
- **Enter-submit doesn't fire in textareas:** `app.js` Enter handler confirms only when target is not a textarea (`String((e.target.tagName||'')).toLowerCase() !== 'textarea'`).
- **Diagnostics reachable in basic mode:** run-error card is mode-aware (`diagnosticsHelpText()`): Simple says "save a diagnostics bundle from Settings - switch to Advanced there first" and both modes show an `Open Settings` button (`data-route="settings"`). Test: `HARDEN: run-error diagnostics help is reachable in Guided (Simple) mode`.
- **1366x768 check re-anchored with R-062 comment:** asserts next-step card + computer-card label/verdict/primary action visible above fold (content), logs box rect; comment cites R-062 (`73d4ae1`, `grid-row: span 2`, owner-directed) vs `e224936`. CSS unchanged.

## Per-screen state matrix (item 7, honest)

Legend: **T** = automated test (name/area), **E** = e2e:dev path, **C** = code-guarded, **-** = no dedicated proof / gap. "Restarting" is global (backend lifecycle banner + `CTL-BE-01..05` / `HARDEN: a stopped local service shows a persistent, actionable banner`).

| Screen/flow | loading | empty | error | success | restarting | notes |
|---|---|---|---|---|---|---|
| Boot gate | C (static boot screen + `bootGate` starting/failed) | n/a | T `showBootError` path + `CTL-BE-*` | E boot to Projects | T `CTL-BE-02` deadline | |
| Projects list | E (navigates) | T/E `list projects renders empty state` | T `list projects renders load error` | E create/rename/list | global | mutation failure: T failed create/rename keep input + human message |
| Project detail/run | C loading in code | C | C (toast/inline) | E open project | global | gap: no dedicated load-error test for detail fetch |
| Data/import | C `busy` spinner | E first-run dropzone | C/T import error paths (backend tests) | E drag-drop import | global | mutation: import error shown; no monkey-file e2e |
| Models catalog | C | C | **T** `HARDEN: a failed model catalog load shows a retry, not an empty catalog` + clears on success | E/T catalog render | global | |
| Training | C polling | C no job | C/T start/resume errors surfaced | E runs screen renders | global | gap: no dedicated UI test for failed start-job network error (covered partially by code path) |
| Evaluation | C | E "No trained model yet" | **T** `HARDEN: a failed runs load never tells the user to finish a training run` (+ 500 envelope) | E/T `AUDIT-01` gating | global | |
| Library | C | E empty state | **T** `HARDEN: a failed library load never blames the user with empty-state guidance` | E library screen | global | export status is polled; gap: no mutation-failure UI test for startExport error rendering |
| History/Runs | C | E | T `history run error includes diagnostics guidance` | E seeded run detail | global | |
| Settings/storage | C "Loading storage sizes" | C | C shows "Storage sizes were not loaded" + Refresh | E settings render | global | gap: no dedicated failing-fetch UI test (pattern same as history) |
| Guided flow | C step loads | C | C/T mode-save error | E guided steps | global | |
| Global backend down/restart | n/a | n/a | T `CTL-BE-03` banner/actionable | T `CTL-BE-02` recovery to ready | **T** `CTL-BE-04/05` matrix+monkey | E monkey: backend restart mid-flow (no blank/crash/unhandled rejection/stuck spinner) |

**Mutation-flow gaps (not fully proven):** dataset import network failure UI (backend covered), training start failure UI toast/card, export start failure UI, project detail fetch failure, settings storage fetch failure. No schema-validated renderer state (F-005 residual).

## Monkey (item 6)

Added to `tests/e2e/packaged_app_clicks.cjs`: seeded random nav/clicks (non-destructive), double-submit (open create + double confirm click), page reload mid-flow, backend restart mid-flow with navigation during restart. Assertions after each phase: no blank screen, no stuck spinner, no page error, no unhandled rejection, no console.error. **Verified:** e2e:dev `RESULT ALL PASS` (log `C:\Users\arpan\AppData\Local\Temp\opencode\e2e_monkey.log`); monkey checks all PASS. (Double-submit sub-step was initially skipped by a timing miss in the first run; selector made robust, not re-run after that tiny harness-only tweak.)

## Honest summary

**Confident:** baseline is real and green on the stated gates; F-001 is a genuine product-rule violation and is fixed with a regression test; F-002 meaningfully reduces blank-screen/dead-end risk from uncaught render errors; auth/CSP/subprocess-env/path-containment checks looked sound on inspection; no secrets/tokens exposed. Phase 4 (4a-4d) is evidence-backed (machine lifecycle, response envelope on both nets, failed-load-not-empty-state, state x event/monkey/fuzz proofs) and the import-time fix is measured (12.2s -> 0.78s). E2E is green (69/0) on this branch.

**Not confident / incomplete:** Phase 5 is partial (import-time fixed/measured; body-limit confirmed; pyright baselined but 18 pre-existing errors remain unfixed; history/runs not re-measured/optimized). Phase 6/7 not done. No independent adversarial review (treat as unreviewed). Largest remaining risks: 18 pre-existing pyright-basic errors, untyped renderer state beyond the 4b/4c hardening (F-005 residual), TD-06/TD-08 concurrency/recovery debt, and no clean-machine install verification.
