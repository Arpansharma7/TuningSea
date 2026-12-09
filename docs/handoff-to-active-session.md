# Handoff report → active session (Slice 5 verification + Slice 6 WIP review)

> **Superseded 2026-12-09** by `docs/DESIGN.md` (“Current status & as-built
> summary”), which reconciles each item below against the current tree
> (including the `should_save` item, already fixed). Kept as the historical
> record.

> **For the session currently implementing Slice 6 in this tree. Read this
> before your next commit. Nothing here overwrites your work — this file is
> the only thing added.**
>
> Snapshot: HEAD `d4fb063` (`feat/restore-original-frontend`, unpushed) +
> your uncommitted WIP as of this writing (12 modified files, ~1500
> insertions; new `ts_backend/artifacts.py`, `ts_backend/exports/`,
> `ts_backend/system/subprocess_env.py`, `tests/python/test_exports.py`,
> and UI files appearing during the audit). Full prior audit:
> `docs/system-arch-audit.md` (findings P0/P1/P2 referenced below as
> "audit P0-2" etc.). Tree was moving during verification — re-check
> `git status` before acting; line refs are to the WIP as read.

## 0. Mission fit

Your WIP is implementing exactly the state-machine/transaction direction
the audit recommended. This report: (1) gives dated test evidence,
(2) reconciles each audit finding against your WIP so nothing is
re-litigated, (3) lists the residual gaps I could verify from the code,
prioritized, (4) records the storage-root decision still owed before
Slice 6 commits. No code was changed by this report; no push; no data
deleted.

## 1. Evidence (run against HEAD + your WIP, this session)

| Command | Result |
|---|---|
| `npm run check` | ✅ pass |
| `uv run pytest -q` | ✅ **143 passed** (was 126 at HEAD) |
| `uv run ruff check ts_backend tests/python` | ✅ all checks passed |
| `npm run test:node` | ⚠️ **3 pass, 1 fail** — see N3 |

Warning inside the pytest run worth treating as a finding, not noise:

```
PytestUnhandledThreadExceptionWarning: Exception in thread export-worker
sqlite3.OperationalError: no such table: exports
  exports/service.py:671 _worker_loop → _claim_next (line ~630)
```

## 2. Reconciliation: audit findings vs your WIP

### Addressed in WIP (uncommitted — needs your tests + a real run to claim)

- **Run state machine** (`training/jobs.py`): `RunStatus` StrEnum,
  `RUN_TRANSITIONS` with terminal PAUSED/STOPPED/COMPLETED/FAILED/
  INTERRUPTED, `_transition_run/_update_if_status` compare-and-swap
  updates, `pause_requested` locked in via STOPPING, resume = new row via
  `resume_of`. STOPPING→RUNNING allowed (stop request raced a finish).
- **Checkpoint selection (audit P0-3): fixed.** `_latest_checkpoint` now
  parses the numeric suffix and requires trainer state (no partial dirs).
- **No-checkpoint resume (audit P0-2, half):** resume now fails with an
  honest `no_checkpoint` error instead of silently restarting. ✔
- **`overwrite_output_dir` (audit P1-11a): fixed** — now
  `resume_from is None`, so LF auto-resume semantics match DESIGN §0.4c.
- **Orphan cleanup (audit P0-1, mostly):** `runs.pid` persisted (schema
  v4), `_terminate_orphan` at boot verifies the pid's command line before
  killing (recycled-pid safe), export runner has `_terminate_tree`.
  Residual: an orphan still lives between app-quit and next boot (killed
  at next boot, not at quit); evaluation `subprocess.run` runners are not
  pid-tracked — killed backend mid-ask leaves the inference child.
  Verify/accept explicitly.
- **Stored-preset revalidation:** `validate_stored_preset` (exact key set
  + allowlisted values) runs before resume — DB JSON treated as untrusted. ✔
- **OOM lower-preset offer (audit P1-9): wired** — `lower_preset_offer`
  attached to failed jobs. Remaining: UI prompt must ask first (check
  your UI wiring does not auto-apply).
- **Subprocess env (audit P1-4, part):** `system/subprocess_env.py
  runner_env()` strips `PYTHON*` **and** `TS_*` (token/HF-token no longer
  inherited by children — also closes audit P2-20). Still duplicated:
  `_runner_paths()` exists separately in jobs/compare/exports. Consolidate
  while you're here; it's 3 copies of the same list.
- **Held-out-once (audit P1-8): fixed properly.** `_claim_score` uses
  `BEGIN IMMEDIATE`, a `running` claim status, `reconcile_scores()` at
  boot (running → failed/retryable), and stored scores are only honored
  when `split_fingerprint` + `adapter_fingerprint` match. Dataset/adapter
  fingerprints are recorded on runs (schema v4) and rechecked; split
  files are double-hashed around the read (TOCTOU on the file itself).
  This is stronger than the audit asked for. ✔
- **GPU mutual exclusion (audit P1-8, part):** `_inference_lock`
  (non-blocking; busy → plain error, no queue), `_active_compute_blocker`
  cross-checks DB for active runs/scores/exports, export worker re-checks
  `_compute_busy()` after claiming. Residual TOCTOU: blocker check →
  subprocess spawn is not atomic across features (a training start in
  between still collides). The schema-v4 `active_slot` table looks like
  the intended fix — see N2.
- **Slice 6 backend (new):** `exports/service.py` has `ExportStatus`
  machine (`queued→validating→running→verifying→completed`, `failed`,
  `cancelled`), CAS transitions, staging dir beside destination +
  verify-then-rename publish, idempotency-key (regex-validated, UNIQUE),
  single-flight partial unique index `(run_id, kind)` over non-terminal +
  completed, merge preflight fail-closed (`low_ram_for_merge` =
  weights×1.5 + 2 GB headroom, disk check, `offer_adapter_only` surfaced),
  merged runner args spec-correct (`model_name_or_path` = unquantized
  catalog dir, `adapter_name_or_path` = run output, `export_device=cpu`,
  `trust_remote_code=False`), cancel via `_cancel_ids` + tree terminate,
  `reconcile_exports()` at boot, `artifacts` registry table, library
  listing that hides non-completed/broken adapters. Tests:
  `test_exports.py` (9 tests: idempotent adapter export, invalid
  requests, low-RAM merge block + adapter offer, atomic publish, failure
  leaves no destination, cancel running merge, reconcile, completed
  cannot cancel, library hides broken). Schema v4 also adds
  `PRAGMA foreign_keys=ON` per connection. ✔ design-conformant.

### Still open (verified absent in WIP)

- **`should_save` (audit P0-2, other half): still missing.**
  `StopFileCallback.on_step_end` (`jobs.py:128-131`) sets only
  `should_training_stop`. Progress since the last `save_steps` is still
  lost on pause/stop — now at least reported honestly via the checkpoint
  existence check on resume, but the DESIGN §0.4c verified recipe
  (`should_save=True` + `should_training_stop=True`) remains unimplemented.
  One-line fix + callback test asserting both flags.
- **Server-side tier measurement (audit P1-5):** `start_job` still trusts
  the client-sent `tier`; no `collect_hardware`/`classify` call in
  `jobs.py`. Advanced UI can still request `high` on a 4 GB card.
- **Training args (audit P1-11b):** still no `gradient_checkpointing`,
  bf16/fp16, or eval-dataset in `build_train_args`. Tier presets in docs
  promise gradient checkpointing; estimates assume it. Decide + align.
- **Dataset registry (audit P1-6):** fingerprints + `split_path()` helper
  landed, but no `datasets` table/list endpoint — UI still cannot
  rediscover imports after restart. (Acceptable to defer past Slice 6 if
  stated; do not claim "survives restart" for the data step.)
- **Model download integrity (audit P1-7) + Mistral double-count:**
  `catalog.json`/generator untouched by WIP. Still size-only checks and
  the 29 GB Mistral entry with inflated `est_4bit_gb`.
- **Packaging reproducibility (audit P1-10):** untouched. Clean-checkout
  `npm run make` still silently omits `runtime/`.

## 3. New findings in the WIP (this report's additions)

- **N1 — Export worker thread can die permanently.**
  `_worker_loop` calls `_claim_next()` *outside* the try (service.py
  ~669-671); one DB error (observed in pytest: `no such table: exports`
  when the singleton worker starts against an uninitialized temp DB)
  kills the thread and every queued export stalls forever with no error
  surfaced. Wrap the claim in the same guard (log + backoff + continue),
  and never start the worker before `initialize()` has run. Add a test:
  kill the DB mid-loop, assert worker survives and next export completes.
- **N2 — `active_slot` table is dead schema.** Schema v4 creates it; zero
  code references it (grep across jobs/compare/exports/app). Either wire
  it as the cross-feature GPU claim (closing the TOCTOU in §2) or drop it
  in a v5 migration — cheap now while v4 is uncommitted, embarrassing later.
- **N3 — Node test red:** `tests/backend.test.cjs:303` asserts
  `hw.schema_version === 3`; WIP bumped to 4 (`4 !== 3`). Fix the test to
  derive the expected version from the backend health payload rather than
  hardcoding, so the next migration doesn't re-break it.
- **N4 — Export vs resumed-training race (residual).** A completed run's
  `output_dir` is shared with rows resumed from it. Export validates
  `adapter_is_complete` and copies allowlisted files, but does not check
  the run's `adapter_fingerprint`; a resumed row writing the same dir
  during an adapter copy could publish a torn adapter that still passes
  completeness. `_compute_busy()` covers runs in starting/running/
  stopping at claim time only. Cheap guard: compare fingerprint at
  validate and again after copy (you already compute both elsewhere).
- **N5 — Single-flight includes `completed` forever.** By design an
  export can never be re-done for `(run, kind)` — including after the
  user manually deletes the exported folder (`library_items` then hides
  it, but re-export stays blocked by `idx_exports_single_flight`).
  Decide deliberately: allow a fresh export when the previous completed
  destination no longer verifies, or document "delete the export record
  to redo". Don't leave it accidental.
- **N6 — Slice 6 UI IPC surface landed before UI.** `main.cjs`/
  `preload.cjs` gained `library`, `exports/*`, `evaluation/chat` routes
  (timeout class: `/evaluation/` gets 1800 s ✔; export *start* returns
  queued ✔). At snapshot time `ui/` had no library wiring (your new
  `ui/library.js` appeared mid-audit — verify it consumes exactly these
  helpers and that `package.json:check` lists it; a missing entry there
  is how syntax slips through).

## 4. Slice 5 verification verdict (against HEAD contracts, WIP-aware)

- Scoring integrity: token-F1/pass rule pure + tested; score rows capped
  (50, with `truncated` now reported); stored-score reuse is
  fingerprint-gated — **stronger than HEAD, verified in code + tests**.
- Held-out-once: claim transaction + boot reconcile — **verified in code**;
  concurrency test exists? (`test_evaluation.py` grew by ~103 lines —
  confirm it includes a two-claimant race test, not just sequential
  double-score.)
- Real inference: still transformers/peft subprocess (not LF ChatModel —
  accepted deviation; `trust_remote_code=False` everywhere, greedy
  decoding, base-then-adapter in one process, GPU memory freed on exit).
  No test runs it for real — keep that honest in slice reports.
- GPU isolation: advisory locks + DB blocker checks (see TOCTOU residual
  + N2). Chat endpoint (`chat_with_run`) shares the inference lock ✔.

## 5. Storage-root decision (owed before Slice 6 commits)

Current WIP state is still split-brain: DB/models/runs/runtime under
`resolve_data_dir()` (`%LOCALAPPDATA%\TuningSea`); datasets **and now
exports** under settings `data_directory`. Audit P1-12 stands. Options:

1. **Managed-cache vs user-artifact split (recommended, smallest diff):**
   keep DB/models/runtime at `resolve_data_dir()`; move `runs/` outputs
   under `data_directory` (they are user artifacts like exports/datasets —
   but `runs.output_dir` stores absolute paths, so this needs a path-
   rewrite migration or accept old runs staying put, recorded per-row).
   Then fix Settings copy + per-root disk accounting in preflight so the
   UI promise matches reality.
2. **Single root:** `data_directory` becomes the app-data root including
   DB — cleanest long-term, largest migration surface; do not attempt
   mid-Slice-6 without a dedicated migration + rollback test.

Either way: decide, write it in DESIGN.md §4, and add a test that changes
`data_directory` and asserts where datasets/exports/runs/models land.
Exports publish (`data_directory/exports/.staging` → dest on same volume)
is atomic-by-construction today — preserve that invariant in either option.

## 6. Suggested closing order for the active session

1. N3 (node test), N1 (worker guard) + N2 (wire or drop `active_slot`).
2. `should_save` one-liner + callback test (last P0 from the audit).
3. Server-side tier cap in `start_job` preflight; decide gradient-
   checkpointing/bf16 in `build_train_args` and align preset docs.
4. Storage-root decision (§5) + placement test.
5. N4 fingerprint re-check in exports; N5 re-export-after-delete decision.
6. Real-run verification before claiming Slice 6: one adapter export +
   one merged export (or an honest low-RAM block) on the RTX 2050 rig,
   cancel mid-merge, kill -9 the backend mid-export → restart →
   reconcile state shown in UI. Command + output in the slice report.
7. Docs: README/DESIGN status banners (both still pre-Slice-2 stale),
   `forge.config.cjs` stale comment, `package.json:check` for new UI files.

## 7. Inherited constraints (unchanged)

No push without owner approval (branch is 50+ commits ahead of `main`,
origin has only `main`); never overwrite the other session's files —
check `git status` first (this tree is shared); sample-data-only-in-
`sample-data.js` badging rule; `styles.css` original-prefix rule; claim
only what was run. My prior audit: `docs/system-arch-audit.md` — its
§8 order is superseded by §6 above where they overlap.
