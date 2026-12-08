# ADR 0003 — Split storage roots: managed app-data vs user artifacts

- Status: Accepted (Slice 6 storage decision, `ddc0973` lineage)
- Date: 2026-12-08

## Context

The Settings UI promises a user-chosen folder for datasets/outputs, while the
database, downloaded models and first-run runtime must survive reinstalls and
stay out of user-managed folders. Training preflight once measured disk on
the wrong root.

## Decision

- **Managed root** (`resolve_data_dir()`): DB, settings, snapshots, models,
  downloaded runtime.
- **User root** (settings `data_directory`): datasets, new run outputs,
  exports, diagnostics bundles.
- Legacy absolute run paths under either root remain valid forever; paths are
  never rewritten. Containment checks accept exactly these two roots.
- Preflight disk checks measure the root that will actually receive the run.

## Consequences

- Users can relocate/ back up their work without touching app state.
- Every path consumer must accept both roots; `artifacts.contained_run_path`
  is the shared implementation for read paths.
