# TuningSea

TuningSea is a local-first desktop workspace for preparing data, choosing a model,
running fine-tuning jobs, comparing results, and managing saved models in one place.

This repository is an early working prototype: the Electron shell, the local API and
the Status screen are wired end to end. The other product screens exist in the
interface but stay hidden until their slice lands — see `docs/DESIGN.md` for the
architecture and the slice plan.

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
npm test
```

## Build the Windows installer

```powershell
cd app
npm run make
```

Installers are written to `app\out\make` (`out\` is generated and git-ignored).

## Python environment notes

- The backend interpreter is `app\.venv` (created from the lockfile). Override with
  the `TS_PYTHON` environment variable if needed.
- `python -m ts_backend` starts the API; no manual steps beyond `uv sync`.

## Layout

- `app/` — Electron main, preload, UI source (`app/ui/`), Python backend
  (`app/ts_backend/`), tests (`app/tests/`)
- `docs/DESIGN.md` — architecture and slice plan (source of truth)

TuningSea is a work in progress. Feedback and ideas are welcome.
