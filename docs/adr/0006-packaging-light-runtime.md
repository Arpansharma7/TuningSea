# ADR 0006 — Installer bundles a light runtime; heavy stack downloads on first use

- Status: Accepted (packaging spike, implemented Slice 4 era; gate hardened 2026-12-09)
- Date: 2026-12-09

## Context

A packaged app whose backend needs a separately installed Python fails
non-technical users. Bundling torch (~GBs) in the installer makes the setup
multi-GB; downloading everything on first run makes offline install painful.
The chosen middle path must also be *reproducible*: what ships must be what
`uv.lock` says.

## Decision

- The installer bundles embeddable CPython **3.13.15** (SHA-256-pinned
  download), the **light locked closure** (fastapi/uvicorn/psutil/openpyxl +
  transitives, exported from `uv.lock` with the heavy stack pruned), and the
  LlamaFactory package itself (pinned commit, pure Python).
- Forge hooks fail packaging unless the runtime is **complete** and the
  bundled interpreter reports exactly 3.13.15.
- Heavy deps (torch trio per detected driver, bitsandbytes,
  transformers/peft/trl/datasets/accelerate closure) download on first use
  into managed app-data from `runtime_manifest.json` — generated from
  `uv.lock`/indexes, sha256-pinned, marker-filtered to cp313.15/win_amd64 —
  after size consent, resumably, surviving updates via a sha256 marker.
- The one legitimate off-lock wheel (MarkupSafe cp313 fallback) is
  explicitly allowlisted with provenance in the manifest.

## Consequences

- Setup ≈146 MiB; first training-capable run downloads the heavy closure
  once. Clean-machine proof and code signing remain Slice 8 work (TD items in
  `CODEBASE_AUDIT.md` §6) — dev-machine packaging success is not claimed as
  clean-machine evidence.
