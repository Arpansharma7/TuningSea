"""Build ts_backend/models/catalog.json from LlamaFactory + Hugging Face.

Allowlist entries are verified, never invented:
- the repo id must appear in llamafactory's SUPPORTED_MODELS (DEFAULT source)
  at the pinned commit, with its DEFAULT_TEMPLATE;
- license, gated status, per-file sizes, per-file LFS sha256 (where HF
  provides one) and the revision sha come live from the Hugging Face API
  (https://huggingface.co/api/models/<id>?blobs=true).

Usage:
    cd app
    uv run python scripts/build_model_catalog.py           # fetch + write
    uv run python scripts/build_model_catalog.py --check   # exit 1 on drift
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path
from typing import Any

APP = Path(__file__).resolve().parents[1]
CATALOG_FILE = APP / "ts_backend" / "models" / "catalog.json"
SNAPSHOT_FILE = APP / "tests" / "fixtures" / "model_index.json"
HF_API = "https://huggingface.co/api/models"

# (display name in SUPPORTED_MODELS, params in billions) - repo ids and
# templates are looked up in LlamaFactory, sizes/licenses from HF.
CANDIDATES = [
    ("Qwen2.5-0.5B-Instruct", 0.5),
    ("Qwen2.5-1.5B-Instruct", 1.5),
    ("Qwen2.5-3B-Instruct", 3),
    ("Qwen2.5-7B-Instruct", 7),
    ("Mistral-7B-Instruct-v0.3", 7),
]


_SHARD_RE = re.compile(r"^model-\d+-of-\d+\.safetensors$")


def build_files(siblings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Catalog file entries from HF siblings (path, size, LFS sha256 if any).

    Some repos (Mistral) are served with BOTH a consolidated.safetensors and
    the sharded model-*.safetensors files (+ index) that transformers actually
    loads. Counting both would double-count the weights (~2x size_bytes and
    est_4bit_gb), so the consolidated duplicate is dropped when shards are
    present; a repo with only the consolidated file keeps it. The sha256 is
    the HF LFS blob hash, present only for LFS-tracked files; entries without
    one omit the key (download.py falls back to size-only for those).
    """
    entries = [f for f in siblings if f.get("size")]
    has_shards = any(_SHARD_RE.match(str(f.get("rfilename", "")).rsplit("/", 1)[-1]) for f in entries)
    files: list[dict[str, Any]] = []
    for sibling in entries:
        path = str(sibling["rfilename"])
        if has_shards and path.rsplit("/", 1)[-1] == "consolidated.safetensors":
            continue
        entry: dict[str, Any] = {"path": path, "size_bytes": int(sibling.get("size") or 0)}
        sha256 = (sibling.get("lfs") or {}).get("sha256")
        if sha256:
            entry["sha256"] = str(sha256)
        files.append(entry)
    return files


def _fetch_json(url: str) -> dict[str, Any]:
    request = urllib.request.Request(url, headers={"User-Agent": "tuningsea-catalog/1"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.loads(response.read())


def collect() -> dict[str, Any]:
    sys.path.insert(0, str(APP))
    from llamafactory.extras.constants import DEFAULT_TEMPLATE, SUPPORTED_MODELS

    models: list[dict[str, Any]] = []
    for name, params_b in CANDIDATES:
        entry = SUPPORTED_MODELS.get(name)
        if not entry:
            raise SystemExit(f"{name} is not in LlamaFactory SUPPORTED_MODELS")
        repo_id = None
        for source, path in entry.items():
            if str(getattr(source, "value", source)) == "hf":
                repo_id = path
        if not repo_id:
            raise SystemExit(f"{name} has no Hugging Face repo id in SUPPORTED_MODELS")

        info = _fetch_json(f"{HF_API}/{repo_id}?blobs=true")
        siblings = info.get("siblings") or []
        files = build_files(siblings)
        license_id = (info.get("cardData") or {}).get("license")
        if not license_id:
            tags = [t for t in info.get("tags", []) if t.startswith("license:")]
            license_id = tags[0].removeprefix("license:") if tags else "unknown"
        weights = sum(f["size_bytes"] for f in files if f["path"].endswith(".safetensors"))
        models.append(
            {
                "id": repo_id,
                "display_name": name,
                "params_b": params_b,
                "license": license_id,
                "gated": bool(info.get("gated")),
                "revision": info.get("sha"),
                "template": DEFAULT_TEMPLATE.get(name),
                "files": files,
                "size_bytes": sum(f["size_bytes"] for f in files),
                "weights_bytes": weights,
                # 4-bit weights (~35% of fp16) + fixed training overhead
                # (activations/optimizer/CUDA context), matching the Machine
                # Sense fit-class estimates in spirit.
                "est_4bit_gb": round(weights * 0.35 / 1024**3 + 2.0, 2),
            }
        )
    return {"models": models}


def render(snapshot: dict[str, Any]) -> str:
    document = {
        "generated_by": "scripts/build_model_catalog.py",
        "note": "Allowlist verified against LlamaFactory SUPPORTED_MODELS + HF API. Regenerate; tests fail on drift.",
        "models": snapshot["models"],
    }
    return json.dumps(document, indent=2) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="exit 1 if the committed catalog is out of date")
    args = parser.parse_args()

    snapshot = collect()
    rendered = render(snapshot)
    if args.check:
        current = CATALOG_FILE.read_text(encoding="utf-8") if CATALOG_FILE.exists() else ""
        if current != rendered:
            print("model catalog is out of date - run scripts/build_model_catalog.py")
            return 1
        print("model catalog is up to date")
        return 0

    SNAPSHOT_FILE.parent.mkdir(parents=True, exist_ok=True)
    SNAPSHOT_FILE.write_text(json.dumps(snapshot, indent=2) + "\n", encoding="utf-8")
    CATALOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    CATALOG_FILE.write_text(rendered, encoding="utf-8")
    for m in snapshot["models"]:
        print(
            f"{m['id']}: {m['size_bytes'] / 1e9:.2f} GB, license={m['license']}, "
            f"gated={m['gated']}, template={m['template']}"
        )
    print(f"wrote {CATALOG_FILE.relative_to(APP)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
