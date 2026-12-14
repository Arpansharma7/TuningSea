# TuningSea — Technical Debt Register

Prioritized 2026-12-09 from the five specialist audits (merged into
`docs/DESIGN.md` “Current status” at the time; screen status and contracts
now live in `docs/ARCHITECTURE.md`); TD-01/TD-02 fixed the same day.
Severity: **P1** fix next (risk/correctness), **P2** scheduled improvement,
**P3** hygiene. “Smallest step” is the minimal safe next change; larger
refactors explicitly deferred there must not be bundled into feature work.

| ID | Sev | Area | Issue (evidence) | Smallest safe step |
|---|---|---|---|---
| TD-03 | P2 | Validation | Strict-int idiom reimplemented ≥14× with three contracts (`app.py:_payload_int/_query_id`, `history.require_int`, inline checks) | One `validation` helper (`strict_int`/`require_int`); keep `_payload_int`/`_query_id` as delegations |
| TD-04 | P2 | UI start actions | Pause/stop/resume, advanced preflight/retry and a few start buttons still lack entry busy guards (backend single-active invariants contain impact); `package.json check` + Node test module lists are hand-enumerated (missed `history.js` twice) | Copy the library-export pattern (busy flag + disabled button); generate the check list from `ui/*.js` or assert the lists match the directory in the Node suite |
| TD-05 | P3 | Dead sample plumbing | **Update 2026-12-14:** `helpers.sample()` removed (AUDIT-09, PR #12/#13), but `sample-data.js` is still loaded by `index.html` and pinned by `package.json check` + `backend.test.cjs` while nothing reads `TS_SAMPLE` (`sampleBadge()` is used by the restored Data sample table, whose rows are hard-coded in `data.js`). Per the frontend-is-spec rule the sample datasets table stays until a datasets registry backend replaces it (TD-11) | Remove `sample-data.js` + script tag + check/test pins in a cleanup commit (roadmap R-029); the badged table itself stays until TD-11 lands |
| TD-06 | P1 | Concurrency | Training `_current_proc` assigned outside its lock and never cleared by the watcher (`jobs.py:_spawn/watch`); export cancel/active-proc registries mutated from two threads without the worker lock (`exports/service.py`) — cooperative-cancel race at completion | Assign/clear `_current_proc` under `_lock` (≈4 lines); short `_worker_lock` critical sections around registry ops, never held across `wait()`/`sleep` |
| TD-07 | P2 | Storage | **Mostly fixed by real projects (v5):** the runner is now `isolation_level=None` with one explicit `BEGIN IMMEDIATE` per version (statements one by one, `user_version` bump inside), v5 is backup-first, a forced mid-v5 failure leaves a working v4, and newer-schema DBs refuse to open unwritten. Remaining: interrupted-init proven only for v5; v1/v2/v3→current chains not parametrized | Parametrize v1/v2/v3 upgrade tests through the current version; add one interrupted-init fixture per early version if touched |
| TD-08 | P1 | Recovery tests | Reconcile covered one row per subsystem; `reconcile_scores` untested; no barrier tests for concurrent training-start/export-start; `start_job` can strand a `starting` row if `build_train_args` raises after insert | Add the three small tests from the testing audit; wrap the post-insert spawn prep so failures transition to `failed` |
| TD-09 | P2 | Quality infra | No type checker, coverage floor, or timeout plugin; `npm test` excludes lint/check and stops at the first red suite. **Update 2026-12-14:** CI now runs check/lint/test:python/test:node on Windows (R-003) | Wire `pyright` (basic, `ts_backend`), `pytest-cov` baseline/floor decision, `--strict-markers`, a `verify` aggregator script (roadmap R-035) |
| TD-10 | P3 | Packaging surface | Spike endpoint+route+preload removed (AUDIT-09); `pyproject.toml`+`uv.lock` still ship as extraResource with no runtime reader | Drop or document a consumer for the lockfiles |
| TD-11 | P2 | Feature completeness | **Update 2026-12-14:** OOM lower-preset offer now has a UI consumer (AUDIT, PR #12/#13). Remaining: `models/recommend` still trusts client tier/vram; no datasets registry table/list endpoint; no consolidated engine adapter | Slice-sized features in DESIGN order; recommend endpoint should measure server-side like training-start does (roadmap R-027/R-041) |
| TD-12 | P3 | History mirror | `_computed_total_steps`/`_progress_summary` mirror `training.jobs` with slightly different tolerance (`history/service.py` vs `jobs.py`) | Hoist pure progress math to a shared pure module (no torch import) when next touched |
| TD-13 | P2 | Dev startup | Backend cold import ≈30 s in the dev venv (transformers→torch via `training/jobs.py:117`); packaged light runtime unaffected. Node harness wait raised to 120 s; main’s `waitForBackend` stays 15 s | Evaluate a lazy `TrainerCallback` base only with a packaged-runner proof (audit §8.1 forbids the casual version) |
| TD-14 | P3 | Snapshots | `hardware_snapshot` appends on every GET hardware/preflight with no pruning (`app.py`, `system/hardware.py`) | Cap retained snapshots (e.g. keep last 20) inside `save_snapshot` |
| TD-15 | P3 | CSP | Meta/session CSPs now test-equal modulo `frame-ancestors`; neither sets `frame-src` (falls back to `default-src 'self'`; no framing path exists) | Optional: add `frame-src 'none'` to both copies with the existing test |
| TD-16 | P3 | HTTP tests | Python tests bypass `app.py` entirely (0 `TestClient` hits); history/diagnostics HTTP shapes now covered in Node, parsing edges mostly so | Add `_query_id` unit cases + a small TestClient slice for history/diagnostics when TD-01 lands |

| TD-17 | P2 | Settings backend | Privacy toggles (local-only, telemetry, recovery points, temperature) are visible but disabled Coming soon — no backend setting exists for any of them | Add validated settings keys + handlers one at a time behind the existing toggles |
| TD-18 | P3 | Hardware readouts | GPU usage/temperature rows are Coming soon; `collect_gpu` does not measure them | Extend the nvidia-smi probe when the rows are next touched; never fake values |
| TD-19 | P3 | Privacy/storage | The pre-v5 `.bak` is a byte copy of the DB, so it inherits pre-existing `evaluation_scores.metrics_json` row text (instruction/expected/got per scored row) — the only dataset-derived text the DB holds; `projects` itself stores only name/goal/stem metadata. Diagnostics still redacts all of it | Manual retention landed 2026-12-14: Settings shows backup count/size/dates with a user-confirmed “Delete old backups” (keeps the newest, refused during migration, never automatic) and a plain test-answers note; keep `projects`/settings free of dataset text |
| TD-20 | P3 | Storage move | `set_location` moves only the managed root; when `data_directory` is a separate folder, datasets/exports/runs under it stay behind (Settings copy now says exactly this) | Two-root move: copy/verify/remap both roots behind the same busy guards, with a separated-root fixture |

TD-01 (`_json_object` + blockers envelope + scores 404 alignment) and TD-02
(order-preserving `runner_paths()`/`RUNNER_BOOTSTRAP` extraction), HF-token
live push, IPC sender validation, per-route query scoping, GET-body
rejection + body cap, power-blocker cleanup on backend exit, strict stored
presets in history/diagnostics, shared stem rule, DB-path containment for
history/diagnostics, renderer sequence/poll-epoch guards, orphan-PID exact
match, Unicode `_query_id`, sha-unlink retry, dead-code removal, `__main__`
TS_FATAL import, complete-runtime Forge gate, SHA-pinned embeddable download,
lock-exported light deps, marker-filtered runtime manifest (numpy/contourpy/
networkx corrected), `forge.config.cjs`+`history.js` in `npm run check`.
Details and evidence: `docs/ARCHITECTURE.md` (as built) and `docs/DESIGN.md` (decisions).
