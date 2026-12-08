# ADR 0004 — All heavy work in subprocesses with secret-free environments

- Status: Accepted (Slices 3–6)
- Date: 2026-12-08

## Context

Training/inference load torch-class stacks that can OOM, hang, or crash the
host process; model files and datasets are untrusted-ish inputs; the backend
process holds both auth tokens. `trust_remote_code` must never be enabled.

## Decision

- Training (`run_exp`), evaluation inference, merged export and the runtime
  spike each run as a separate Python subprocess executing a generated runner
  script with a JSON payload file.
- Every runner is spawned through `system/subprocess_env.runner_env`, which
  strips all `PYTHON*`/`TS_*` variables and sets only `PYTHONUTF8`,
  `PYTHONPATH`, `TS_RUNNER_PATHS`.
- `trust_remote_code=False` is explicit at every loader call; model files are
  data. LlamaFactory stays pinned by git commit and unmodified.
- Stop/pause reaches training through a stop file watched by
  `StopFileCallback` (`should_save` + `should_training_stop` +
  `should_epoch_stop` on step and substep end). Process-tree kill is only a
  shutdown fallback.

## Consequences

- Backend stays responsive; GPU memory frees between calls; a runner crash
  reconciles to a persisted failure instead of taking the app down.
- Runner `sys.path` construction is duplicated today (TD-02) — extract
  verbatim, do not “fix” precedence without a packaged proof.
