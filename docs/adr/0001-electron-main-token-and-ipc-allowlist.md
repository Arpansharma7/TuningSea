# ADR 0001 — Electron main owns the token; explicit IPC allowlist

- Status: Accepted (Slice 0; sender/query hardening added 2026-12-09)
- Date: 2026-12-08 (hardened 2026-12-09)

## Context

The renderer must never see the backend’s per-launch auth token, and a
compromised/buggy renderer must not reach arbitrary backend routes. The
Hugging Face token has the same property: it must never reach the renderer
after save, nor subprocess runners.

## Decision

- Electron **main** generates a 256-bit per-launch token at startup, holds it
  in memory only, and adds it as `Authorization: Bearer …` when proxying.
- Preload exposes **named helpers only** (no generic `request()`).
- Main enforces an exact method+path allowlist (`IPC_ROUTES`) with
  **per-route query validation** (history filters only on the history route;
  single numeric id elsewhere; no queries elsewhere), body shape/size caps,
  and a trusted-sender check (main-frame `index.html` only) on every handler.
- Shutdown and the HF-token push are **main-only** direct authenticated
  fetches, absent from the allowlist/preload.
- The HF token is encrypted with `safeStorage`, loaded into main’s env before
  spawn, and pushed live to the running backend via the main-only endpoint.
  Runner subprocesses strip all `TS_*` variables.

## Consequences

- Adding a route touches four places (backend, allowlist, preload, api.js);
  `CONTRIBUTING.md` carries the checklist. This friction is intentional.
- A future subframe/webview/XSS inherits no ambient authority beyond the
  main frame’s own calls.
