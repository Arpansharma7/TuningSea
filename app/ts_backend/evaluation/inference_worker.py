"""Persistent local-inference worker for Evaluation and Library chat.

Why this exists (2026-12-30): every question used to spawn a fresh Python
process that imported torch + transformers (~12 s), loaded the base model
(~4-6 s in 4-bit) and the adapter again before generating anything — and on a
small GPU the 4-bit path was also the slowest way to generate (~2 tok/s vs
~8-12 tok/s in fp16 with the LoRA merged). One "ask both models" therefore
took up to three minutes.

This worker is launched once by ``evaluation.compare`` and kept warm between
questions:
  * the base model is loaded once per (model_dir, quantization) pair;
  * the LoRA adapter is attached once per adapter path and merged into the
    base weights for generation (unmerged only for the base-model answer);
  * quantized loading is used only when fp16 would not fit in the GPU's
    memory, so small models run in fp16 on CUDA;
  * the process exits on an idle timer (the parent kills it) to release VRAM.

Protocol: one JSON object per line on stdin, one per line on stdout.
  request  {"id": 1, "payload": {"mode": "ask"|"chat"|"score", ...}}
  progress {"id": 1, "progress": "loading_model" | "generating_base" | "generating_tuned"}
  result   {"id": 1, "ok": true, "result": {...}}  or  {"id": 1, "ok": false, "error": "..."}

This file is run as a script (``python -X utf8 inference_worker.py``); it must
not import the backend package. Heavy imports happen on first use, after the
runner bootstrap has put the runtime paths on sys.path.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

MAX_NEW_TOKENS = 128
# fp16 is used when the weights take at most this share of VRAM.
FP16_VRAM_SHARE = 0.55


def _bootstrap() -> None:
    try:
        paths = json.loads(os.environ.get("TS_RUNNER_PATHS", "[]"))
    except ValueError:
        paths = []
    for p in paths:
        if p not in sys.path:
            sys.path.insert(0, p)


_bootstrap()

_state: dict = {
    "model_dir": None,
    "quant": None,
    "tok": None,
    "model": None,      # base model object (PeftModel wraps it in place)
    "peft": None,
    "adapter_dir": None,
    "merged": False,
    "cuda": None,
}


def _weights_bytes(model_dir: str) -> int:
    total = 0
    for pattern in ("*.safetensors", "*.bin"):
        for f in Path(model_dir).glob(pattern):
            try:
                total += f.stat().st_size
            except OSError:
                pass
    return total


def _use_fp16(quant: str | int | None) -> bool:
    """True when the model fits comfortably in fp16 on this GPU."""
    import torch

    if not torch.cuda.is_available():
        return False
    try:
        total = torch.cuda.get_device_properties(0).total_memory
    except Exception:  # noqa: BLE001 - unknown device: stay conservative
        return False
    weights = _weights_bytes(_state["model_dir"] or "")
    return bool(weights and weights <= total * FP16_VRAM_SHARE)


def _load_model(model_dir: str, quant):  # noqa: ANN001
    if _state["model_dir"] == model_dir and _state["quant"] == quant and _state["model"] is not None:
        return
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

    cuda = torch.cuda.is_available()
    _state["cuda"] = cuda
    _state.update(model_dir=model_dir, quant=quant, peft=None, adapter_dir=None, merged=False)

    tok = AutoTokenizer.from_pretrained(model_dir, trust_remote_code=False)
    quant_config = None
    dtype = None
    if cuda and not _use_fp16(quant):
        if quant == 4:
            quant_config = BitsAndBytesConfig(
                load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.float16
            )
        elif quant == 8:
            quant_config = BitsAndBytesConfig(load_in_8bit=True)
    elif cuda:
        dtype = torch.float16

    kwargs: dict = {"trust_remote_code": False}
    if quant_config is not None:
        kwargs["quantization_config"] = quant_config
    elif dtype is not None:
        kwargs["dtype"] = dtype
    if cuda:
        kwargs["device_map"] = {"": 0}
    model = AutoModelForCausalLM.from_pretrained(model_dir, **kwargs)
    model.eval()
    _state["tok"] = tok
    _state["model"] = model


def _load_adapter(adapter_dir: str) -> None:
    """Attach the LoRA adapter and merge it for fast generation."""
    if _state["adapter_dir"] == adapter_dir and _state["peft"] is not None:
        return
    from peft import PeftModel

    model = _state["model"]
    if _state["peft"] is not None:
        # Detach a previously attached adapter without reloading the base.
        try:
            if _state["merged"]:
                _state["peft"].unmerge_adapter()
            _state["peft"].unload()
        except Exception:  # noqa: BLE001 - fall back to a clean PeftModel wrapper
            pass
        _state["peft"] = None
        _state["merged"] = False
        _state["adapter_dir"] = None
    peft_model = PeftModel.from_pretrained(model, adapter_dir, trust_remote_code=False)
    peft_model.eval()
    _state["peft"] = peft_model
    _state["adapter_dir"] = adapter_dir
    _state["model"] = peft_model
    _merge(True)


def _merge(on: bool) -> None:
    peft = _state.get("peft")
    if peft is None:
        return
    if on and not _state["merged"]:
        peft.merge_adapter()
        _state["merged"] = True
    elif not on and _state["merged"]:
        peft.unmerge_adapter()
        _state["merged"] = False


def _generate(prompt_text: str) -> str:
    import torch

    tok = _state["tok"]
    model = _state["model"]
    if getattr(tok, "chat_template", None):
        messages = [{"role": "user", "content": prompt_text}]
        try:
            text = tok.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
        except Exception:  # noqa: BLE001 - plain prompt is fine
            text = prompt_text
    else:
        text = prompt_text
    inputs = tok(text, return_tensors="pt")
    if _state["cuda"]:
        inputs = {k: v.to("cuda") for k, v in inputs.items()}
    with torch.inference_mode():
        out = model.generate(
            **inputs,
            max_new_tokens=MAX_NEW_TOKENS,
            do_sample=False,
            pad_token_id=tok.eos_token_id,
        )
    generated = out[0][inputs["input_ids"].shape[1]:]
    return tok.decode(generated, skip_special_tokens=True).strip()


def _send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def _progress(req_id, stage: str) -> None:
    _send({"id": req_id, "progress": stage})


def _handle(req_id, payload: dict) -> dict:
    _load_model(payload["model_dir"], payload.get("quantization_bit"))
    mode = payload.get("mode")
    if mode == "ask":
        _load_adapter(payload["adapter_dir"])
        # Tuned answer: the LoRA delta folded into the weights (fast path).
        _progress(req_id, "generating_tuned")
        _merge(True)
        tuned = _generate(payload["prompt"])
        # Base answer: undo the in-weight merge AND bypass the LoRA layers.
        # Unmerging alone restores the base weights but leaves the adapter
        # enabled, so generating through this PeftModel re-applies the delta
        # and returns the tuned answer a second time (the identical-lanes bug
        # reported 2026-12-31). disable_adapter() is what actually runs the
        # untouched starting model; verified against run #3's adapter.
        _progress(req_id, "generating_base")
        _merge(False)
        peft = _state.get("peft")
        if peft is not None and hasattr(peft, "disable_adapter"):
            with peft.disable_adapter():
                base = _generate(payload["prompt"])
        else:
            base = _generate(payload["prompt"])
        # Return the warm worker to its fast merged state for the next ask.
        _merge(True)
        return {"base_answer": base, "tuned_answer": tuned}
    if mode == "chat":
        _load_adapter(payload["adapter_dir"])
        _merge(True)
        _progress(req_id, "generating_tuned")
        return {"answer": _generate(payload["prompt"])}
    if mode == "score":
        _load_adapter(payload["adapter_dir"])
        _merge(True)
        answers = []
        for row in payload["rows"]:
            answers.append(
                {
                    "instruction": row["instruction"],
                    "expected": row["expected"],
                    "got": _generate(row["instruction"]),
                }
            )
        return {"answers": answers}
    raise ValueError(f"unknown mode {mode!r}")


def main() -> int:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        cmd = msg.get("cmd")
        if cmd == "shutdown":
            return 0
        if cmd == "ping":
            _send({"id": msg.get("id"), "ok": True, "result": {"pong": True}})
            continue
        req_id = msg.get("id")
        try:
            _progress(req_id, "loading_model")
            result = _handle(req_id, msg.get("payload") or {})
            _send({"id": req_id, "ok": True, "result": result})
        except Exception as exc:  # noqa: BLE001 - report, keep the worker alive
            _send({"id": req_id, "ok": False, "error": f"{type(exc).__name__}: {exc}"[:400]})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
