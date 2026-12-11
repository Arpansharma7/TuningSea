# TuningSea — Testing Plan (approved scope, 2026-12-12)

Owner-approved subset of the hybrid testing design. Contracts live in
`docs/DESIGN.md` (“Contract IDs”); debt in `docs/TECHNICAL_DEBT.md`.
The full original design (389 lines) is in git history (`677ec7c`).

## Approved and implemented

1. **CI (GitHub Actions, windows-latest):** `npm run check`, `lint:python`,
   `test:python` (non-slow), `test:node`; uv cached; logs uploaded on failure.
2. **UI click-tests in-repo:** `app/tests/e2e/packaged_app_clicks.cjs`
   (`npm run e2e` packaged, `e2e:dev` dev) — drag-drop import, mode switch,
   Guided flow, history + diagnostics. Synthetic data, temp app-data only.
3. **Coverage (informational, no threshold):** `npm run test:coverage` over
   auth / storage / training / exports. Baseline 2026-12-12: auth 95%,
   storage 92%, training jobs 62% / presets 81%, exports 69% (scoped total 69%).
4. **Property tests:** Hypothesis invariants for dataset import
   (cleaning accounting, split partition, original untouched) and auth
   (token / host / origin) — `tests/python/test_properties.py`.
5. **Contract IDs:** `CTL-*` in DESIGN, referenced in test names
   (`pytest -k CTL`).

## User-testing track (approved, not yet run)

Real non-technical Windows users (5–8/round, no dev/ML background, never seen
the app), task-based on the packaged build, findings converted into DESIGN
contracts + automated guards. **Six tasks:**

1. React to the computer-check verdict; decide on the first-run download
   after seeing size/time.
2. Add the example dataset; say back what will be trained on.
3. Pick a model/goal; predict download size; start/cancel correctly.
4. Start training; pause; resume; explain what progress means.
5. Ask the tuned model in Try-it; find the saved export and its path.
6. Recover: go offline mid-download, resume; relaunch and confirm
   data/models/settings persisted.

**Severity scale:** S1 data loss / wrong-model training / unrecoverable stall
(blocks release) · S2 blocks release unless waived in writing · S3 scheduled
fix · S4 backlog. Suggested round thresholds (owner to confirm): ≥80% unaided
completion per task, zero S1, teach-back (size/data/saved-where) ≥85%.

---

## Appendix — deferred (approved later only, do not implement now)

- **Multi-model blind generation (§14 Phases 1–2 of the original):**
  two LLM families generate expectations from contracts only, sight-unseen.
- **Hash-lock manifests:** SHA-256 locking of generated expectation sets
  before execution; adjudication queue and nine-role separation of duties
  (contract author, generators A/B, auditor C, executor, synthesizer,
  adjudicator, user researcher, gatekeeper).
- **Mutation testing** (mutmut/Stryker) and coverage *gates* — deferred
  until the informational baseline has trended; §9 thresholds (85% coverage,
  80/75% mutation) were proposals, not adopted.
- **Nightly/release jobs** beyond the PR workflow (packaged smoke nightly,
  trend reports, cost caps) — the packaged click-test exists in-repo and can
  be scheduled later without redesign.
