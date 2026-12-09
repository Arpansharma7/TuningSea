# TuningSea

TuningSea is a local-first desktop workspace for preparing data, choosing a model,
running fine-tuning jobs, comparing results, and managing saved models in one place.

This repository is an early working prototype: the Electron shell, the local API,
the Guided path (computer check → add data → pick goal → train → try it → save),
and the Advanced screens (Projects, Data, Models, Runs, Evaluation, Library,
Settings) are wired end to end with real backend data. Projects shows real run
history grouped by dataset (derived from runs — there is no separate projects
entity), Library offers tuned-only chat and adapter/merged exports, and
Projects also saves privacy-safe diagnostics bundles. See `docs/DESIGN.md`
for the design and slice plan, `ARCHITECTURE.md` for the as-built system, and
`CODEBASE_AUDIT.md` for the 2026-12-09 audit evidence.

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
npm run test:python # Python only: datasets/models/training/evaluation/exports/history units
npm run lint:python # ruff over ts_backend + tests/python
npm run check       # node --check on the Electron/UI sources
```

## For developers

The frontend is the spec: every original screen/option stays visible until
its backend exists and is connected end to end — mocks stay marked **Sample**,
unbuilt actions stay disabled **Coming soon**, and nothing fakes success.
See the screen-status table and as-built summary at the top of
`docs/DESIGN.md`, and the one debt list in `docs/TECHNICAL_DEBT.md`.

Before committing, run all four gates and paste the real output into your PR
notes (there is no CI gate yet): `npm run check`, `npm run lint:python`,
`npm run test:node`, `npm run test:python`. Small logical commits; separate
refactors from behavior changes. To add a backend route: handler in
`ts_backend/app.py` → service in its feature package → `IPC_ROUTES` entry +
per-route query rule in `main.cjs` → named preload helper → `ui/api.js` →
Python + Node HTTP tests. Main-only endpoints (shutdown, HF-token push)
follow the existing direct-fetch pattern and stay out of the allowlist.
Never expose the launch/HF tokens to the renderer; heavy work belongs in
subprocesses via `runner_env` with `trust_remote_code=False`.

## Build the Windows installer

```powershell
cd app
powershell -ExecutionPolicy Bypass -File scripts\build_runtime.ps1
npm run make
```

Installers are written to `app\out\make` (`out\` is generated and git-ignored).

The installer bundles an embeddable CPython 3.13.15, the light backend
dependencies, and LlamaFactory itself (~146 MiB setup, measured 2026-12-09).
The heavy training runtime (torch/torchvision/torchaudio, bitsandbytes,
transformers/peft/trl/datasets/accelerate and their closure) downloads on
first use into the app data folder — about 2.9 GB for the CUDA build,
266 MB for CPU-only — after showing its size and asking. An offline installer
variant (the same wheels inside the setup, roughly 3.0 GB CUDA / 0.4 GB CPU)
is described in `docs/DESIGN.md` but not built yet. Packaging fails loudly
until `scripts\build_runtime.ps1` has assembled a complete `app\runtime\`.
`npm start` from a `uv sync`-ed `app\` always works for development.

## Python environment notes

- The backend interpreter is `app\.venv` (created from the lockfile). Override with
  the `TS_PYTHON` environment variable if needed.
- `python -m ts_backend` starts the API; no manual steps beyond `uv sync`.

## Layout

- `app/` — Electron main, preload, UI source (`app/ui/`), Python backend
  (`app/ts_backend/`), tests (`app/tests/`)
- `docs/DESIGN.md` — design and slice plan (source of truth)
- `ARCHITECTURE.md` — as-built architecture; `CONTRIBUTING.md` — dev workflow;
  `CODEBASE_AUDIT.md` — 2026-12-09 audit; `docs/adr/` — decision records;
  `docs/TECHNICAL_DEBT.md` — prioritized debt register

Legacy pre-cleanup generations are kept outside this repo at
`D:\07_development\TuningSea-archive\` (and remain recoverable from git history).

TuningSea is a work in progress. Feedback and ideas are welcome.
