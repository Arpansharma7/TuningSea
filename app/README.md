# TuningSea Desktop

All desktop-specific source, dependencies, and build output live in this folder.

## Run

Requires Node.js 22+ and a Python environment with `ts_backend` dependencies
(`fastapi`, `uvicorn`), e.g. `D:\07_development\TuningSea\.venv-lf` (auto-detected;
override with the `TS_PYTHON` environment variable).

```powershell
npm start
```

## Tests

```powershell
npm test
```

## Build the Windows installer

```powershell
npm run make
```

The interface is built into `ui/` before every run or build by
`scripts/sync-ui.cjs`: design system from `WEB/`, shell and app from `slice0/`
(atomic swap; sources are never modified; `ui/` is generated and git-ignored).
Installers are written to `out/make`.

## Layout

- `slice0/` — Slice 0 walking-skeleton UI (renders real backend health; no mock data)
- `ts_backend/` — local API on `127.0.0.1` (`python -m ts_backend`); no training in this process
- `tests/` — slice tests (`node --test`)
- `another/` — pinned LlamaFactory checkout; git-ignored, never packaged
