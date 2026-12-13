# Gradient-checkpointing crash (RTX 2050, Qwen 0.5B, Guided) — cause and fix

Reported failure (installed build, step 0):

```
TypeError: _gradient_checkpointing_enable() got an unexpected keyword argument 'every_n_layers'
  transformers/trainer.py:1468  (…\TuningSea\runtime\site-packages)
  llamafactory/train/sft/workflow.py:121  (…\app-0.1.0\resources\runtime)
```

## 1. Cause, with evidence from the reporter's machine

Versions on that machine (`%LOCALAPPDATA%\TuningSea\runtime\site-packages\*.dist-info`,
vs `runtime/installed.json`, vs `app/uv.lock`, vs
`app/ts_backend/config/runtime_manifest.json`) for every package in the
selected cu128 variant:

| package | installed (dist-info) | installed.json marker | runtime_manifest.json | uv.lock (target env) |
|---|---|---|---|---|
| torch (+cu128) | 2.11.0+cu128 | 2.11.0+cu128 | 2.11.0+cu128 | 2.11.0+cu128 |
| torchvision (+cu128) | 0.26.0+cu128 | 0.26.0+cu128 | 0.26.0+cu128 | 0.26.0+cu128 |
| torchaudio (+cu128) | 2.11.0+cu128 | 2.11.0+cu128 | 2.11.0+cu128 | 2.11.0+cu128 |
| bitsandbytes | 0.50.2 | 0.50.2 | 0.50.2 | 0.50.2 |
| accelerate | 1.11.0 | 1.11.0 | 1.11.0 | 1.11.0 |
| datasets | 4.0.0 | 4.0.0 | 4.0.0 | 4.0.0 |
| peft | 0.18.1 | 0.18.1 | 0.18.1 | 0.18.1 |
| transformers | **5.17.0** | **5.17.0** | **5.17.0** | **5.17.0** |
| trl | 0.24.0 | 0.24.0 | 0.24.0 | 0.24.0 |
| tokenizers / huggingface-hub | 0.23.3 / 1.33.0 | same | same | same |
| torchdata | **missing** | **missing** | 0.11.0 | 0.11.0 |

All other manifest packages likewise match dist-info == marker == manifest
== lock (the lock's target-split versions, e.g. numpy 2.5.5, contourpy 1.4.0;
`markupsafe` is the documented PyPI-fallback exception). The cu126/CPU torch
variants are absent by design (driver is 616.92 → cu128 selected).

So the mismatch is **not** installer drift — the installed runtime faithfully
matches the manifest and the lock. The mismatch is between the lock contents
themselves and the bundled engine:

- Bundled LlamaFactory is pinned by commit
  `1dd33bae0f560f05549a9fd9a9492348ee2589a6` (`app/pyproject.toml`, uv.lock
  `llamafactory 0.9.6.dev0`). Its real upstream dependency range at that
  commit is `transformers>=4.55.0,<=5.17.0,!=4.57.0,!=5.6.0`.
- LlamaFactory replaces gradient-checkpointing activation with its own
  monkey-patch (`llamafactory/model/model_utils/checkpointing.py`):
  `_gradient_checkpointing_enable(self, gradient_checkpointing_kwargs=None,
  use_unsloth_gc=False)`, installed as `model.gradient_checkpointing_enable`
  by `prepare_model_for_training`.
- transformers **5.16.0** changed `Trainer.train()` to call
  `model.gradient_checkpointing_enable(gradient_checkpointing_kwargs=…,
  every_n_layers=…, offload=…)` (5.17.0, trainer.py:1468). Verified by
  inspecting the published wheels: 5.15.1 still calls only
  `gradient_checkpointing_kwargs=…`; 5.16.0 adds `every_n_layers`; 5.17.0
  adds `offload` as well.
- TuningSea's Guided/low/medium presets set `gradient_checkpointing: true`
  in TrainingArguments (`ts_backend/training/jobs.py: build_train_args`), so
  the Trainer replays the call through the monkey-patch → `TypeError` naming
  `_gradient_checkpointing_enable` (the partial wraps that function) at step 0.

How it happened, step by step:

1. `app/pyproject.toml` deliberately did **not** pin transformers directly;
   it arrived via LlamaFactory's lock closure (comment in pyproject).
   `uv lock` therefore resolved LlamaFactory's `<=5.17.0` range to the
   newest allowed release, **5.17.0** (initial lock, commit `3bec1b2`).
2. `scripts/build_runtime.ps1` copied that LlamaFactory package from
   `.venv` into the bundled `app/runtime/llamafactory` shipped in the
   installer, and exported the light deps from the same lock.
3. `scripts/update_runtime_manifest.py` generated `runtime_manifest.json`
   from the lock closure, faithfully recording transformers 5.17.0
   (sha256-pinned). The drift test only proves manifest == lock; it never
   checks API compatibility with the monkey-patch.
4. First run: `runtime_setup._run` downloaded the manifest wheels
   (torch trio cu128 → bitsandbytes → sorted training closure; marker
   timestamps 2026-12-12T18:03–18:05Z), verified each *wheel file's*
   sha256, extracted it, and wrote `installed.json`. It never verified the
   extracted dist-info version, and `_is_installed` trusted the marker, so
   nothing could notice a manifest/lock incompatibility. (It also silently
   skipped `torchdata`: `_training_package_names` excluded every name
   starting with `torch`.)
5. Training then failed only on the one path the earlier checks never took:
   - the packaged spike (`runtime_setup._spike_yaml`) sets **no**
     `gradient_checkpointing: true`, so `Trainer.train()` never replays the call;
   - the slow tiny-model integration test uses the `unsupported` preset
     (`gradient_checkpointing: False`);
   - the packaged-app e2e seeds a fake completed run and never trains;
   - unit tests assert the `build_train_args` dict / stub `_spawn`.

Fix: pin transformers to **5.15.1** — the last release in LlamaFactory's
declared range whose Trainer call matches the monkey-patch signature
(5.15.1 still satisfies trl>=4.56.1, peft 0.18.1, accelerate 1.11.0) — plus
installer verification/repair against dist-info, a post-install smoke train
with gradient checkpointing on, and plain, checkpoint-honest errors.

## Verification on the reporter's machine (RTX 2050, driver 616.92)

- Installer verification against the new manifest reported exactly three
  repairs needed — `transformers 5.17.0→5.15.1`, `tokenizers 0.23.3→0.22.2`,
  `torchdata missing→0.11.0` — with the other 57 planned packages OK.
  Repair re-downloaded only those three wheels, removed stale files via
  each old RECORD, then passed the 2-step gradient-checkpointing smoke
  train (`smoke.json: ok=true, transformers_version=5.15.1`, losses
  3.082 → 3.084). All 60 planned packages verify OK afterwards.
- Real run through the Guided-equivalent backend path (`jobs.start_job`,
  low tier: 4-bit, fp16, gradient checkpointing on, cutoff 256):
  Qwen2.5-0.5B-Instruct on a 300-row dataset (`verify300`), 75/75 steps
  completed in ~2m15s of trainer time, final loss 1.199.
  Saved adapter: `runs/4/output/adapter_model.safetensors` (17,640,136
  bytes) + `adapter_config.json`, plus `checkpoint-75/trainer_state.json`.
