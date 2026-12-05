# TuningSea

TuningSea is a local-first desktop workspace for preparing data, choosing a model,
running fine-tuning jobs, comparing results, and managing saved models in one place.

This repository is an early working prototype: the Electron shell, the local API,
the Status screen (backend health + Machine Sense computer check) and the
Settings screen (storage location) are wired end to end. The other product
screens exist in the interface but stay hidden until their slice lands — see
`docs/DESIGN.md` for the architecture and the slice plan.

## Requirements

- Node.js 22 or newer
- [uv](https://docs.astral.sh/uv/) (Python package and environment manager)
- Python 3.11+ as a floor; the verified interpreter is **CPython 3.13.15**, which
  `uv sync` downloads automatically if it is not installed
- An NVIDIA GPU with CUDA for training: the verified stack is `torch 2.11.0+cu128`
  (a CPU-only build also resolves, but training is GPU-targeted)

## Setup

```powershell
cd app
uv sync --locked --python 3.13.15   # creates app\.venv from uv.lock
npm ci
```

`app\pyproject.toml` + `app\uv.lock` pin every dependency. LlamaFactory — the
training engine — is pinned by **git commit**, never a version string or a local
path, and is never modified.

## Run the desktop app

```powershell
cd app
npm start
```

The app starts a local API bound to `127.0.0.1` in a separate process and opens the
Status screen. The renderer never sees the auth token: Electron main proxies every
request over IPC.

## Tests

```powershell
cd app
npm test            # Node integration suite + Python unit suite (uv run pytest)
npm run test:node   # Node only: boots the real backend, exercises the HTTP API
npm run test:python # Python only: auth/settings/storage/machine-sense units
npm run lint:python # ruff over ts_backend + tests/python
npm run check       # node --check on the Electron/UI sources
```

## Build the Windows installer

```powershell
cd app
npm run make
```

Installers are written to `app\out\make` (`out\` is generated and git-ignored).

One packaging limitation is known and tracked as the Slice-8 spike in
`docs/DESIGN.md`: Forge ships `ts_backend\` next to the app (`extraResource`),
but the package does not bundle a Python interpreter or its dependencies yet.
On a clean machine the packaged app needs `TS_PYTHON` (or a system Python with
the locked deps installed — `pyproject.toml`/`uv.lock` ship alongside for
`uv sync`). `npm start` from a `uv sync`-ed `app\` always works.

## Python environment notes

- The backend interpreter is `app\.venv` (created from the lockfile). Override with
  the `TS_PYTHON` environment variable if needed.
- `python -m ts_backend` starts the API; no manual steps beyond `uv sync`.

## Layout

- `app/` — Electron main, preload, UI source (`app/ui/`), Python backend
  (`app/ts_backend/`), tests (`app/tests/`)
- `docs/DESIGN.md` — architecture and slice plan (source of truth)

Legacy pre-cleanup generations are kept outside this repo at
`D:\07_development\TuningSea-archive\` (and remain recoverable from git history).

TuningSea is a work in progress. Feedback and ideas are welcome.
