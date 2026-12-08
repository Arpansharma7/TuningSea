# TuningSea — Technical Debt Register

Prioritized 2026-12-09 from the five specialist audits in `CODEBASE_AUDIT.md`.
Severity: **P1** fix next (risk/correctness), **P2** scheduled improvement,
**P3** hygiene. “Smallest step” is the minimal safe next change; larger
refactors explicitly deferred there must not be bundled into feature work.

| ID | Sev | Area | Issue (evidence) | Smallest safe step |
|---|---|---|---|---|
| TD-01 | P1 | `app.py` | ~13× JSON-body boilerplate; `_error` has no `blockers`, so stop drops them and Export/History blockers are never serialized; `list_scores` maps every `EvaluationError` to 404 (`app.py` handlers) | Extract `_json_object(request)` (narrow except to `ValueError`); add `blockers=` to `_error` and pass `exc.blockers` in typed handlers; align 404 mapping to `job_not_found` only |
| TD-02 | P1 | Runner paths | `_runner_paths` duplicated in eval/exports/jobs (+ spike variant); `sys.path.insert(0)` loop reverses intended precedence vs `PYTHONPATH` order (`compare.py:203`, `exports/service.py:779`, `jobs.py:810`, `runtime_setup.py:619`) | Extract `runner_paths()` + bootstrap into `subprocess_env.py` **preserving exact current effective order**; flip precedence only after a packaged-runner proof |
| TD-03 | P2 | Validation | Strict-int idiom reimplemented ≥14× with three contracts (`app.py:_payload_int/_query_id`, `history.require_int`, inline checks) | One `validation` helper (`strict_int`/`require_int`); keep `_payload_int`/`_query_id` as delegations |
| TD-04 | P2 | UI start actions | Pause/stop/resume, advanced preflight/retry and a few start buttons still lack entry busy guards (backend single-active invariants contain impact); `package.json check` + Node test module lists are hand-enumerated (missed `history.js` twice) | Copy the library-export pattern (busy flag + disabled button); generate the check list from `ui/*.js` or assert the lists match the directory in the Node suite |
| TD-05 | P3 | Dead sample plumbing | `sample-data.js` still loaded; `helpers.sample()/sampleBadge()` have zero callers after Projects went real (`screens.js`/`history.js`) | Remove in its own cleanup commit (index.html script, helpers, Node assertions) |
| TD-06 | P1 | Concurrency | Training `_current_proc` assigned outside its lock and never cleared by the watcher (`jobs.py:_spawn/watch`); export cancel/active-proc registries mutated from two threads without the worker lock (`exports/service.py`) — cooperative-cancel race at completion | Assign/clear `_current_proc` under `_lock` (≈4 lines); short `_worker_lock` critical sections around registry ops, never held across `wait()`/`sleep` |
| TD-07 | P1 | Storage | Migration docstring claims idempotent re-runs, but v4 `ALTER TABLE ADD COLUMN` + separate version commit can brick on a mid-migration crash; only v3→v4 tested (`storage/db.py`, `test_storage.py`) | Per-version transaction including the `user_version` bump, proven by an interrupted-init fixture; parametrize v1/v2/v3→v4 upgrade tests + downgrade guard |
| TD-08 | P1 | Recovery tests | Reconcile covered one row per subsystem; `reconcile_scores` untested; no barrier tests for concurrent training-start/export-start; `start_job` can strand a `starting` row if `build_train_args` raises after insert | Add the three small tests from the testing audit; wrap the post-insert spawn prep so failures transition to `failed` |
| TD-09 | P2 | Quality infra | No type checker, coverage floor, timeout plugin, or CI; `npm test` excludes lint/check and stops at the first red suite | Wire `pyright` (basic, `ts_backend`), `pytest-cov` baseline, `--strict-markers`, a `verify` aggregator script, then a minimal CI workflow running it |
| TD-10 | P3 | Packaging surface | `POST /runtime/spike-training` still shipped with no UI consumer; `pyproject.toml`+`uv.lock` ship as extraResource with no runtime reader | Remove spike endpoint+route+preload in one commit; drop or document a consumer for the lockfiles |
| TD-11 | P2 | Feature completeness | OOM lower-preset offer is backend-only (no UI consumer); `models/recommend` still trusts client tier/vram; no datasets registry table/list endpoint; no consolidated engine adapter | Slice-sized features in DESIGN order; recommend endpoint should measure server-side like training-start does |
| TD-12 | P3 | History mirror | `_computed_total_steps`/`_progress_summary` mirror `training.jobs` with slightly different tolerance (`history/service.py` vs `jobs.py`) | Hoist pure progress math to a shared pure module (no torch import) when next touched |
| TD-13 | P2 | Dev startup | Backend cold import ≈30 s in the dev venv (transformers→torch via `training/jobs.py:117`); packaged light runtime unaffected. Node harness wait raised to 120 s; main’s `waitForBackend` stays 15 s | Evaluate a lazy `TrainerCallback` base only with a packaged-runner proof (audit §8.1 forbids the casual version) |
| TD-14 | P3 | Snapshots | `hardware_snapshot` appends on every GET hardware/preflight with no pruning (`app.py`, `system/hardware.py`) | Cap retained snapshots (e.g. keep last 20) inside `save_snapshot` |
| TD-15 | P3 | CSP | Meta/session CSPs now test-equal modulo `frame-ancestors`; neither sets `frame-src` (falls back to `default-src 'self'`; no framing path exists) | Optional: add `frame-src 'none'` to both copies with the existing test |
| TD-16 | P3 | HTTP tests | Python tests bypass `app.py` entirely (0 `TestClient` hits); history/diagnostics HTTP shapes now covered in Node, parsing edges mostly so | Add `_query_id` unit cases + a small TestClient slice for history/diagnostics when TD-01 lands |

## Fixed during the 2026-12-09 audit (not debt)

HF-token live push, IPC sender validation, per-route query scoping, GET-body
rejection + body cap, power-blocker cleanup on backend exit, strict stored
presets in history/diagnostics, shared stem rule, DB-path containment for
history/diagnostics, renderer sequence/poll-epoch guards, orphan-PID exact
match, Unicode `_query_id`, sha-unlink retry, dead-code removal, `__main__`
TS_FATAL import, complete-runtime Forge gate, SHA-pinned embeddable download,
lock-exported light deps, marker-filtered runtime manifest (numpy/contourpy/
networkx corrected), `forge.config.cjs`+`history.js` in `npm run check`.
Details and evidence: `CODEBASE_AUDIT.md` §2.
