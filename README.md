<div align="center">

<img src="docs/images/logo.png" alt="TuningSea Studio" width="96" />

# TuningSea Studio

**Train an AI model on your own data. On your own PC. No terminal.**

TuningSea Studio is a Windows desktop app that guides you from a spreadsheet of examples to a fine-tuned language model. Everything runs locally, so your data never leaves your machine.

[Download](#download) · [How it works](#how-it-works) · [Features](#features) · [FAQ](#faq) · [For developers](#for-developers)

<img src="docs/images/hero.png" alt="TuningSea Studio" width="860" />

</div>

---

## Why TuningSea

Fine-tuning a language model today means installing Python, matching CUDA and library versions, writing config files and reading training logs. Most people who have good data never get past the setup.

TuningSea replaces that with one installer and a guided flow:

- **Your data stays with you.** Training, testing and export all happen on your computer. There is no account, no telemetry and no upload.
- **Made for non-technical people.** Plain language throughout. No error codes, no jargon in the guided path.
- **Fits your hardware.** The app measures your graphics card and memory, then picks safe settings. If your machine can't run a job, it says so before you start, not after an hour.
- **Honest results.** Your tuned model is compared with the original on examples it has never seen, and the final test set is scored only once.

## How it works

| | Step | What happens |
|---|---|---|
| 1 | **Check your computer** | Detects your GPU and memory and tells you what to expect. |
| 2 | **Add your examples** | Import a CSV, JSON, JSONL or Excel file with a question column and an answer column. TuningSea cleans duplicates and splits the data for you. |
| 3 | **Pick a goal and a model** | Answer questions, match a style, extract fields or summarise. The recommended model downloads with progress you can pause. |
| 4 | **Train** | Live progress and time left. Pause, resume or stop at any point without losing work. |
| 5 | **Compare** | Ask the original and the tuned model the same question and see the difference, with scores on held-out examples. |
| 6 | **Save** | Export the result as an adapter or a merged model. |

<p align="center">
  <img src="docs/images/guided-data.png" alt="Adding examples" width="48%" />
  <img src="docs/images/guided-train.png" alt="Training progress" width="48%" />
</p>
<p align="center">
  <img src="docs/images/compare.png" alt="Comparing the original and tuned model" width="48%" />
  <img src="docs/images/library.png" alt="Library of saved models" width="48%" />
</p>

## Features

**Guided and Advanced**
A step-by-step path for everyone, and full controls (models, presets, quantization, run history) for people who want them. Both use the same projects and data.

**Machine Sense**
Hardware-aware presets. A stronger GPU gets higher-quality settings, a smaller one gets lighter settings, and an unsupported machine gets a clear explanation.

**Projects**
Each project keeps one goal, one dataset and all of its runs, evaluations and exports together.

**Reliable training**
LoRA and QLoRA fine-tuning built on [LlamaFactory](https://github.com/hiyouga/LlamaFactory). Pause, resume from a saved checkpoint, and recover after a crash or restart.

**Evaluation**
Base model versus tuned model, similarity scoring, and an optional structured-output check (valid JSON with the required fields).

**Storage you control**
See what uses disk space, move your data to another drive, delete individual models, runs and exports, and choose whether uninstalling keeps or removes your models.

**Easy install**
One installer. The heavy GPU components download on first launch, with resumable and verified downloads.

## Download

> **Status: early access.** TuningSea Studio is under active development. Expect rough edges, and please report them.

1. Go to the [Releases](https://github.com/Arpansharma7/TuningSea/releases) page and download `TuningSea-Studio-Setup.exe`.
2. Run it. The installer is not code-signed yet, so Windows SmartScreen will warn you. Choose **More info**, then **Run anyway**.
3. Open TuningSea Studio and follow the guided setup. The first launch downloads several GB of GPU components. You can pause and resume.

### Requirements

| | |
|---|---|
| OS | Windows 11, 64-bit |
| GPU | NVIDIA graphics card with up to date drivers (needed for training) |
| Memory | 8 GB RAM recommended |
| Disk | Several GB free for components, plus space for models |
| Internet | Needed for first-time setup and model downloads. Training and use work offline afterwards. |

More graphics memory means larger models and faster runs. As a reference point, fine-tuning Qwen2.5-0.5B on 300 examples took about 2 minutes 15 seconds on a laptop RTX 2050 with 4 GB of graphics memory. Settings for other hardware are estimates until they are measured.

## FAQ

**Does my data leave my computer?**
No. Training, testing and export run locally. The only network use is downloading components and models you choose, and optionally a Hugging Face token for gated models, which is stored with Windows encryption.

**Which models can I tune?**
Qwen2.5 Instruct (0.5B, 1.5B, 3B, 7B) and Mistral-7B-Instruct-v0.3. What fits depends on your graphics memory, and the app tells you before you start.

**What data format do I need?**
A CSV, JSON, JSONL or Excel file with two columns: `question` and `answer` (`instruction` and `output` also work). A template and an example dataset are built in.

**Can I train without an NVIDIA GPU?**
Not yet. You can still explore the app and prepare data.

**Is there a Mac or Linux version?**
Not currently. Windows only.

**What does it cost?**
It is free and open source under Apache-2.0.

## Roadmap

Planned work includes GGUF, Ollama and local API export, GPU usage and temperature readouts, saved-dataset management, installer code signing and broader hardware measurements. Details are in [docs/ROADMAP.md](docs/ROADMAP.md).

## For developers

TuningSea Studio is an Electron app with a local FastAPI backend, SQLite storage and training jobs that run in separate processes. The training engine is LlamaFactory, pinned to a specific commit and never modified.

```
Renderer (UI) -> preload -> Electron main (allowlist, token) -> FastAPI -> services -> SQLite + files
                                                                         \-> training / evaluation / export subprocesses
```

Requirements: Node.js 22+, [uv](https://docs.astral.sh/uv/), Python 3.13.15 (managed by uv), and an NVIDIA GPU for training.

```bash
cd app
npm install
uv sync --locked --python 3.13.15
npm start
```

Checks:

```bash
npm run check          # syntax and static checks
npm run test:node      # Node tests
npm run test:python    # backend tests
npm run lint:python
npm run e2e:dev        # end-to-end tests against the dev build
npm run e2e:packaged   # end-to-end tests against the installer build
```

Start with [AGENTS.md](AGENTS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Other documents: [DESIGN](docs/DESIGN.md), [ROADMAP](docs/ROADMAP.md), [TECHNICAL_DEBT](docs/TECHNICAL_DEBT.md), [UI_SPEC](docs/UI_SPEC.md).

## Contributing

Issues and pull requests are welcome. Please read [AGENTS.md](AGENTS.md) first, because it lists the project's rules and the commands that must pass.

## License

Apache-2.0. See [LICENSE](LICENSE). Third-party licenses are listed in `app/NOTICE.txt`. TuningSea Studio uses [LlamaFactory](https://github.com/hiyouga/LlamaFactory) (Apache-2.0).
