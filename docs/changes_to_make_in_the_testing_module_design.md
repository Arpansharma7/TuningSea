# TuningSea — Hybrid Testing Design (production grade)

Status: **design only — not implemented.** No code, CI, or test changes are
proposed for immediate landing; this document specifies a future testing
system to be built in phases (§14) after owner approval.
Date: 2026-12-09. Companion documents: `docs/DESIGN.md` (product/API
contracts — the spec source), `docs/TECHNICAL_DEBT.md` (the one debt list),
`README.md` (current gates).

---

## 1. Context and problem

TuningSea ships to **non-technical users** on their own Windows machines:
first-run runtime download with consent, Guided data → goal → train → try →
save flow, plain-language Simple mode. Two failure classes therefore matter
equally, and no single test style covers both:

1. **Correctness failures** — wrong status/error envelopes, auth bypass,
   corrupt state machines, orphan processes, non-idempotent exports.
   Detectable by deterministic automated tests.
2. **Comprehension/trust failures** — a user who cannot tell what a download
   will cost, fears losing data, or stalls on jargon. Detectable only by
   real non-tech users attempting real tasks.

Current state (verified in-repo):

- `npm run test:node` (`app/tests/backend.test.cjs`) boots the real Python
  backend in a temp data dir on a random port with a test token, waits for
  `TS_READY <port>`, and asserts live HTTP behaviour; plus static
  source-guard tests (no `Math.random`, no hard-coded GPU/metrics, CSP copies
  agree, token only in main, Simple strings free of jargon).
- `npm run test:python` (pytest, `app/tests/python/`) calls services
  directly; an autouse `conftest` guard forces `TS_DATA_DIR` into each
  test's temp dir so the real user database is never touched; hardware,
  disk and process probes are faked with `monkeypatch`.
- `npm run check` (`node --check` on Electron/UI sources) and
  `npm run lint:python` (ruff) complete the four manual gates.
  **There is no CI gate yet** (README, DESIGN §8): all four are run by hand.
- Manual/application testing is currently done by the developer — a
  technical user testing their own app. This is the weakest oracle for
  failure class 2 and a biased one for class 1.

This design adds two things without weakening what exists: (a) **diverse,
isolated LLM-generated expectations judged by execution**, to broaden and
de-bias automated coverage; and (b) a **structured non-tech user-testing
track**, whose findings are converted back into contracts and automated
guards. LLMs never verify themselves, and automated tests never substitute
for real users.

## 2. Goals and non-goals

Goals:

- G1. Every automated expectation traces to a contract in `DESIGN.md` (or a
  user-research finding promoted into it), never to the implementation.
- G2. Test expectations are produced blind to the implementation, by at
  least two model families, and locked before execution.
- G3. Verdicts come from deterministic execution evidence (test run,
  coverage, mutation, properties), with humans adjudicating disagreements
  only.
- G4. Each release is validated for non-tech usability by task-based
  testing with real non-tech participants, with pass thresholds (§10).
- G5. The deterministic suite remains the blocking gate; LLM stages are
  asynchronous and can never silently merge test changes.
- G6. Full audit trail: contract → expectation → test → evidence →
  decision, reproducible from recorded artifacts.

Non-goals:

- NG1. No LLM in the required PR path (cost, latency, non-determinism).
- NG2. No auto-merge or auto-rewrite of expectations to match code.
  Changing an expectation requires adjudication (§6.5); changing code to
  match an expectation is the normal path.
- NG3. No simulated/persona users as a substitute for real participants.
  LLM-drafted task scripts are allowed; LLM "users" are not evidence.
- NG4. No real user data, HF tokens, or launch tokens ever sent to a model.
- NG5. No replacement of the existing Node/Python suites; this system
  feeds and audits them.

## 3. Principles

1. **Oracle independence.** Expected behaviour is derived from the spec,
   never from reading the code under test. Implementation-derived
   expectations are bugs in the testing system.
2. **Evidence hierarchy.** Deterministic execution > property invariants >
   coverage/mutation strength > cross-model agreement > single-model
   opinion. Only the top three may gate a release (§9).
3. **Isolation before diversity.** A second model helps only if it cannot
   see the first model's reasoning or the implementation (§6, §7).
4. **Disagreement is the signal.** Agreement between blind parties is
   weak evidence; disagreement is routed to a human with full evidence.
5. **Nothing fakes success** (existing repo ethos). A skipped, quarantined
   or LLM-approved check is reported as such, never as a pass.
6. **Users are the usability oracle.** Comprehension, trust and task
   completion are measured on people, then hardened into automated guards.

## 4. Roles and separation of duties

| Role | May see | Must not see | Output |
|---|---|---|---|
| Contract author (human) | `DESIGN.md`, user findings | — | Versioned contracts (§11) |
| Generator A (LLM, family 1) | Contract pack only | Implementation, B's output | Structured expectations |
| Oracle B (LLM, family 2, different provider) | Contract pack only | Implementation, A's output | Independent expectations |
| Auditor C (LLM, optional, family 3) | Contract + locked A/B expectations + coverage/mutant reports | Generator reasoning | Gap list: untested contracts, surviving mutants |
| Executor harness (deterministic code) | Locked expectations, codebase | Prompts, model reasoning | Run/coverage/mutation reports |
| Test synthesizer (LLM or human) | Locked expectations + test style guide | Freedom to alter expectations | Draft tests in `tests/` style |
| Adjudicator (human) | Spec, expectations, execution evidence | — | Recorded ruling: fix code / fix spec / reject expectation |
| User researcher (human) | Task scripts, app | Automated verdicts (avoid bias) | Findings register (§10) |
| Release gatekeeper (human) | All gate reports | — | Release decision |

No role both writes an expectation and adjudicates it. The synthesizer
translates locked expectations into tests; any expectation change after
locking voids the lock and restarts adjudication.

## 5. Pipeline

```text
DESIGN.md contracts ──► contract pack (versioned, hashed)
                              │
              ┌───────────────┴───────────────┐
        Generator A                    Oracle B        (blind, isolated)
              └───────────────┬───────────────┘
                     hash-lock expectations
                              │
                    synthesizer drafts tests
                              │
              deterministic execution (pytest / node)
                    │            │              │
               coverage      mutation     property/fuzz
                              │
                    disagreement queue ──► human adjudication
                              │                    │
                              └────► contracts/tests updated, re-locked
Non-tech user rounds ──► findings ──► contracts ──► automated guards (loop)
```

Stages:

- **S0 Contract freeze.** Extract testable contracts from `DESIGN.md`:
  routes + auth rules, error codes, state-machine transitions, storage
  invariants (schema version vs health, idempotent exports, no orphan
  processes), Simple-mode language rules. Each contract gets a stable ID
  (`CTL-AUTH-01`, …) and is versioned with the spec.
- **S1 Blind generation.** A and B independently emit structured
  expectations (§11 schema) from the contract pack only. Decoding pinned
  (temperature 0 where supported; model snapshot IDs and prompt versions
  recorded).
- **S2 Lock.** Expectation sets are hashed (SHA-256 manifest) and stored
  before any implementation access or execution. Post-lock edits are
  detectable by hash mismatch.
- **S3 Synthesis.** Draft tests are produced against the locked
  expectations, following existing suite conventions (Node: spawn real
  backend, temp `TS_DATA_DIR`, `TS_READY` wait, `finally` tree-kill and
  temp-dir delete; Python: `tmp_path` + `monkeypatch` fakes). Drafts land
  in quarantine, never directly on a branch.
- **S4 Execution.** Deterministic harness runs the full existing gates
  plus new tests in the sandbox (ephemeral runner, no network except
  explicitly-fixtured localhost; synthetic data only).
- **S5 Strength measurement.** Branch coverage on critical modules and
  mutation testing (proposed: `mutmut` for Python services, Stryker-style
  for JS where practical). Surviving mutants generate Auditor-C gap tasks.
- **S6 Adjudication.** A-vs-B expectation diffs, test failures, and
  surviving mutants enter a disagreement queue. Humans rule; rulings are
  appended to contracts so the same dispute cannot recur silently.
- **S7 User track (parallel).** §10 rounds run per release candidate;
  severity-1/2 findings (§10.4) block release until fixed or explicitly
  waived by the owner with rationale recorded.
- **S8 Promotion.** Adjudicated expectations become permanent suite tests;
  the manifest (contract ID, model snapshots, prompt versions, hashes,
  evidence links) is committed alongside.

## 6. Isolation controls (implementation requirements)

1. **Context packs.** Generators receive a generated, read-only pack:
   relevant `DESIGN.md` sections, API contract (§3 of DESIGN), error-code
   table, and the expectation schema. No source files, no repo-wide
   browsing, no test files.
2. **Workspace separation.** Generation runs in a sandbox directory with
   only the pack mounted; implementation access is technically absent,
   not merely discouraged by prompt.
3. **Provider/account separation.** A and B use different providers (and
   different API accounts/keys) so neither can observe the other's
   artifacts; outputs are collected by the harness, not shared peer-to-peer.
4. **Hash-locking.** §5-S2 manifest is committed (or immutably logged)
   before S3; the executor verifies hashes before running.
5. **No expectation editing after lock.** Disagreement goes to S6;
   synthesizer and auditor may annotate, never rewrite expectations.
6. **Prompt-injection defence.** Repo content is untrusted input to every
   model stage: packs are generated by deterministic code from tracked
   contracts, model outputs are treated as data (schema-validated,
   size-capped), and nothing model-produced executes without the S4
   sandbox + human promotion.
7. **Secrets and privacy.** Synthetic tokens/data only; real HF tokens,
   launch tokens, user datasets, screenshots with personal content, and
   session recordings never enter a context pack. User-test recordings
   stay in the research store (§10.5), separate from model infrastructure.

## 7. Diversity matrix

Diversity is required along at least three axes per cycle; families alone
are insufficient (§3).

| Axis | Options (rotate per cycle) |
|---|---|
| Model family/provider | Two distinct frontier families minimum; third for Auditor C |
| Context diet | Spec-only (A, B) vs spec+evidence reports (C, post-lock only) |
| Task framing | A: "derive expectations"; B: "derive expectations adversarially — assume the spec will be violated" |
| Evidence channel | HTTP integration (Node), direct service (Python), properties/fuzz, packaged-app smoke, user tasks |
| Participant pool | Non-tech users screened per §10.2; never developers/ML practitioners |

## 8. What the LLMs must never do

- Approve their own or each other's tests (no LLM verdict gates anything).
- Read the implementation before lock, or read user recordings at any time.
- Loosen an expectation to make a failing test pass.
- Invent contracts: expectations without a contract ID are rejected by
  schema validation at S2.
- Access network, credentials, or the developer's real app-data dir; all
  execution inherits the existing temp-dir guards.

## 9. Gates and thresholds (proposed defaults; owner sign-off required)

| Gate | Scope | Threshold | Blocking? |
|---|---|---|---|
| Existing four | Every PR | `npm run check`, `lint:python`, `test:node`, `test:python` all pass | Yes |
| New-expectation execution | Nightly + pre-release | 100% of locked expectations executed; failures adjudicated, not deleted | Yes (release) |
| Branch coverage, critical modules (auth, HTTP transport, storage, training state machine, exports) | Nightly | ≥ 85% and never decreasing vs baseline without adjudication | Yes (release) |
| Mutation score, critical Python services | Nightly | ≥ 80% killed; passage requires ≥ 75% | Yes (release) |
| Flakiness | Rolling 7 days | < 1% of tests flaky; flaky tests quarantined with owner + expiry, reported as such | Yes |
| Cross-model agreement | Per generation cycle | Measured and trended; low agreement triggers contract-quality review — never used alone to pass/fail code | No |
| User track | Per release candidate | §10.3 thresholds met or waived in writing | Yes (release) |
| Packaged smoke | Per release candidate | §10 tasks pass on the packaged installer (clean-machine checklist, DESIGN Slice 8) | Yes |

LLM generation/mutation stages run **nightly or on demand**, not per-PR:
the PR gate stays the deterministic suite (fast, free, reproducible).

## 10. Non-tech user testing track

### 10.1 Purpose
Measure whether a first-time, non-technical Windows user can complete the
Guided flow unaided, understand costs/risks shown to them, and recover
from errors — the failures automation cannot see.

### 10.2 Participants
5–8 per round, screened *in*: no professional software/IT/ML background, no
prior TuningSea exposure, uses a computer weekly. Screen *out*: developers,
data scientists, and anyone who has seen the app. Recruit from general
user channels; pay a fixed session fee; record consent. One round per
release candidate minimum; re-test after any severity-1/2 fix.

### 10.3 Core tasks (mapped to Guided flow)
1. React to the computer-check verdict; decide whether to download missing
   parts after seeing size/time (quit-or-continue choice is data, not failure).
2. Add the example dataset; state back what will be trained on.
3. Pick a model/goal; predict download size and wait/cancel correctly.
4. Start training; pause; resume; say what progress means.
5. Ask the tuned model a question in Try-it; find the saved export and
   its path in Save/Library.
6. Recover: go offline mid-download; use Resume; relaunch the app and
   confirm data/models/settings persisted.

### 10.4 Metrics and thresholds
- Unaided task completion ≥ 80% per task across the round; zero
  severity-1 failures (data loss, wrong-model training, unrecoverable stall).
- Mean assists per task ≤ 1; Single Ease Question ≥ 5.5/7 per task;
  System Usability Scale ≥ 75 per round.
- Teach-back: after tasks 1–3, participant correctly restates download
  size/cost, what data is used, and where the result is saved (≥ 85%).
- Severity taxonomy: S1 blocks release; S2 blocks release unless waived
  in writing; S3 fixes scheduled; S4 backlog. Every S1/S2 becomes a
  contract + automated guard where mechanizable (e.g. forbidden-jargon
  list, consent-screen contents, persisted-state checks).

### 10.5 Ethics and data handling
Informed consent, right to stop, fixed fee not contingent on completion,
recordings stored separately from model infrastructure with a retention
limit (proposed: delete raw recordings 90 days after release; keep
anonymized findings register permanently).

## 11. Contracts and expectation schema

Each expectation is one record (JSON, schema-validated at lock):

```json
{
  "id": "EXP-AUTH-014",
  "contract_ref": "CTL-AUTH-01",
  "source": {"model": "provider/model-snapshot", "prompt_version": "gen-v3", "digest": "sha256:…"},
  "given": "backend running, no Authorization header",
  "when": "POST /v1/system/training/start {}",
  "then": {"status": 401, "error_code": "unauthorized"},
  "invariants": ["no run row created", "no process spawned"],
  "locked_at": "2026-…", "manifest": "MAN-2026-…"
}
```

Adjudication record (appended at S6): expectation IDs in dispute, evidence
links (run report, coverage, mutant), ruling (fix code / fix spec /
reject expectation), contract change (if any), adjudicator, date.

## 12. CI/CD integration (design)

- **PR job (deterministic, blocking):** the four existing gates on an
  ephemeral Windows runner; uploads JUnit + coverage artifacts. No LLMs.
- **Nightly job:** mutation + coverage trend, locked-expectation
  regression run, packaged build + smoke (installer launch, first-run
  screens, temp data dir), failure → issue with evidence attached.
- **On-demand diversity cycle:** S1–S6 run by a maintainer action;
  outputs enter quarantine for human promotion (S8). Provider outages
  degrade to "deterministic suite only" — never to waived gates.
- **Release job:** requires §9 release gates + §10 user-round sign-off
  recorded in the release checklist; unsigned-build/SmartScreen state
  reported plainly (existing Slice 8 position).

## 13. Failure modes and mitigations

| Failure mode | Mitigation |
|---|---|
| Correlated model error (both wrong the same way) | Execution + mutation + properties as judges; contract-quality review on suspiciously perfect agreement |
| Spec ambiguity silently resolved by models | Ambiguity → S6 queue; ruling appended to contract before re-lock |
| Expectations rebaked to match buggy code | Hash-lock (§6.4); expectation edits forbidden post-lock (§6.5) |
| Tests gaming static guards (asserting strings, not behaviour) | Auditor C + mutation: string-only tests kill no mutants and are flagged |
| Flaky async/polling tests | Bounded waits (existing patterns), quarantine with owner/expiry, flake budget (§9) |
| Cost/runaway generation | Nightly cadence, schema size caps, per-cycle token budget with alerting |
| Provider outage / model deprecation | Snapshot pinning, deterministic-suite fallback, diversity rotation |
| Prompt injection via repo/spec content | Deterministic pack generation, output treated as data, sandbox execution (§6.6) |
| Privacy leak via context packs | Synthetic data only, pack allowlist review, recordings segregated (§6.7, §10.5) |

## 14. Rollout phases

- **Phase 0 — Baseline (1 wk):** measure current coverage/flake/gate
  times; adopt §9 thresholds as tracked (non-blocking) metrics.
- **Phase 1 — Contract extraction pilot:** contracts for two verticals
  only (auth/error envelope; dataset import), expectation schema + lock
  manifest implemented as harness scripts.
- **Phase 2 — Blind generation pilot:** one A/B cycle on the pilot
  contracts; success = adjudicated expectations, measured precision
  (fraction surviving adjudication + execution), cost per validated
  expectation reported to owner.
- **Phase 3 — Strength gates:** coverage + mutation wired nightly;
  Auditor-C gap loop operational.
- **Phase 4 — User track:** first non-tech round on the packaged build;
  findings → contracts → guards; §10.4 thresholds baselined.
- **Phase 5 — Release integration:** §12 jobs live; release checklist
  requires §9 + §10 sign-off. Re-evaluate thresholds quarterly.

## 15. Operating cadence and cost controls

Per-PR: deterministic gates only. Nightly: strength + regression.
Per cycle (≤ monthly): one diversity generation round. Per release
candidate: packaged smoke + one user round. Weekly: 30-min adjudication
review (owner + maintainer). Budgets: generation token cap per cycle,
mutation compute cap per night; both alarmed, both owner-visible.

## 16. Metrics for the testing system itself

Defect escape rate (S1/S2 found post-release), adjudication disagreement
rate, expectation survival rate, mutant kill rate trend, flake rate,
user-task completion trend, cost per validated expectation, time from
contract change → locked expectation → permanent test. Reviewed quarterly;
a testing stage that cannot show escapes prevented is cut.

## 17. Definition of done (for implementing this design)

1. §9 release gates enforced in CI with recorded waivers only.
2. One full A/B blind cycle completed on ≥ 2 contract verticals with
   hash-locked manifest committed.
3. Mutation + coverage reports published nightly with trends.
4. One §10 user round completed; findings register exists; every S1/S2
   has a linked contract/guard or written waiver.
5. Audit query answers, from artifacts alone: "why does this test exist,
   what contract, which models proposed it, what evidence passed it,
   who adjudicated disputes."

## 18. Open decisions for the owner

1. Approve §9 thresholds (coverage 85%, mutation 80/75%, SUS ≥ 75,
   completion ≥ 80%) or set alternatives.
2. Model providers for A/B/C and monthly generation budget.
3. User-panel recruitment channel and session fee; remote-moderated vs
   in-person.
4. Recording retention (§10.5 proposes 90 days raw / permanent findings).
5. Whether mutation runs on the dev machine or CI (compute cost).

---

*Design only. Implementation, thresholds, and provider choices require
owner approval (§18) before any phase in §14 begins.*
