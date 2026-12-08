# ADR 0002 — Persisted state machines with compare-and-swap transitions

- Status: Accepted (Slices 4–6; reaffirmed Slice 7)
- Date: 2026-12-08

## Context

Training runs, evaluation scores/runs and exports can be interrupted by app
crashes, backend restarts, or a killed subprocess. UI-held state would lie;
in-place mutation would destroy auditability (notably: held-out must be
scored exactly once, resume must not rewrite history).

## Decision

- All lifecycle state lives in SQLite (schema v4). Legal transitions are
  declared per subsystem and applied with compare-and-swap
  (`UPDATE … WHERE id=? AND status IN (…)`), with `BEGIN IMMEDIATE` where
  check-then-insert atomicity matters (run start, score claim, export claim).
- Resume creates a **new run row** linked by `resume_of`; rows are never
  mutated back to life.
- Boot reconciliation settles leftovers honestly (running training →
  interrupted + resumable, stale score claims → failed/retryable, in-flight
  exports → failed, queued exports resume) and terminates verified orphan
  runners only on an exact argv identity match.
- Held-out scoring claims its row atomically before inference; the persisted
  result is returned thereafter. Best-run selection reads validation only.

## Consequences

- Crash recovery is deterministic and testable at the row level.
- Migration atomicity is the known weak seam (TD-07: land test-first).
