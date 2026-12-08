# ADR 0005 — Projects are derived from runs; no projects schema (Slice 7)

- Status: Accepted (Slice 7, 2026-12-09)
- Date: 2026-12-09

## Context

Slice 7 needed Projects/history/diagnostics without inventing a parallel
entity model. Runs already carry `dataset_stem`, scores, artifacts and
exports; a projects table would need migration, backfill and sync rules for
no user-visible gain at this scale.

## Decision

- **Projects are derived** by grouping runs on `dataset_stem`
  (`history/projects_summary`): run counts by status, latest run, best
  succeeded-validation pass rate + run, sorted model list.
- Run history is a filtered/paginated read view (`started_at DESC, id DESC`)
  enriched per page from scores/artifacts/exports/lineage and the on-disk
  trainer log. Detail adds capped losses (200), a redacted 40-line log tail,
  numeric checkpoints, and an honest `hardware_snapshot: null` (none is
  stored per-run today).
- **Best-validation selection reads validation scores of completed runs
  only**; held-out is never consulted (that would leak the held-out split).
- Diagnostics bundles are aggregate-only (stem hashed, hardware allowlisted,
  logs redacted/capped, settings basename-only) — no rows, prompts, dataset
  contents, absolute paths or secrets.
- Stored presets are revalidated strictly on read everywhere
  (`preset_valid` flags the exceptions instead of projecting them).

## Consequences

- Zero schema change for Slice 7; history is consistent with runs by
  construction. Cost: per-call trainer-log/dataset-row reads (fine locally;
  revisit only with evidence) and a deliberate mirror of training progress
  math (TD-12).
