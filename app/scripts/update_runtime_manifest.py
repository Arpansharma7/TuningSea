"""Regenerate ts_backend/config/runtime_manifest.json from the package indexes.

Every wheel URL, size and sha256 in the runtime manifest comes from a machine
source - never hand-edited:

- torch CUDA wheels: the pinned wheel URLs + sha256 recorded in app/uv.lock
  (cu128) and the PyTorch cu126 index page (older-driver fallback); sizes from
  an HTTP HEAD Content-Length.
- torch CPU + bitsandbytes: the PyPI JSON API (url, size, sha256).

The raw index data is snapshotted to tests/fixtures/runtime_index.json so
test_runtime_manifest.py can rebuild the manifest offline and fail if the
snapshot, the manifest, or uv.lock drift apart.

Usage:
    cd app
    uv run python scripts/update_runtime_manifest.py          # fetch + write
    uv run python scripts/update_runtime_manifest.py --check  # exit 1 on drift
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
import urllib.request
from pathlib import Path
from typing import Any

APP = Path(__file__).resolve().parents[1]
LOCK_FILE = APP / "uv.lock"
MANIFEST_FILE = APP / "ts_backend" / "config" / "runtime_manifest.json"
SNAPSHOT_FILE = APP / "tests" / "fixtures" / "runtime_index.json"

PYTORCH_CU126_INDEX = "https://download-r2.pytorch.org/whl/cu126/torch/"
TORCH_VERSION = "2.11.0"
TORCH_CPU_PYPI = f"https://pypi.org/pypi/torch/{TORCH_VERSION}/json"
BITSANDBYTES_VERSION = "0.50.2"
BITSANDBYTES_PYPI = f"https://pypi.org/pypi/bitsandbytes/{BITSANDBYTES_VERSION}/json"

# Minimum NVIDIA driver branch per CUDA build (major version, an estimate to
# verify on real hardware). CPU has no driver requirement.
MIN_DRIVER_MAJOR = {"cu128": 570, "cu126": 560}
LABELS = {
    "torch_cuda": "PyTorch (CUDA 12.8)",
    "torch_cu126": "PyTorch (CUDA 12.6)",
    "torch_cpu": "PyTorch (CPU only)",
    "bitsandbytes": "4-bit support (bitsandbytes)",
}


def _fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "tuningsea-manifest/1"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def _head_size(url: str) -> int:
    request = urllib.request.Request(url, method="HEAD")
    with urllib.request.urlopen(request, timeout=60) as response:
        return int(response.headers["Content-Length"])


def torch_cuda_from_lock(lock_text: str) -> dict[str, str]:
    """The pinned cu128 cp313 win_amd64 wheel URL + sha256 from uv.lock."""
    lock = tomllib.loads(lock_text)
    for package in lock["package"]:
        if package["name"] != "torch":
            continue
        for wheel in package.get("wheels", []):
            if "cp313-cp313-win_amd64" in wheel["url"] and "cu128" in wheel["url"]:
                return {"url": wheel["url"], "sha256": str(wheel["hash"]).removeprefix("sha256:")}
    raise SystemExit("torch cp313 win_amd64 cu128 wheel not found in uv.lock")


def cuda_wheel_from_index(html: str, build: str) -> dict[str, Any]:
    """Wheel URL + sha256 (href fragment) for a PyTorch index listing."""
    wheel = re.escape(f"torch-{TORCH_VERSION}%2B{build}-cp313-cp313-win_amd64.whl")
    pattern = re.compile(r'href="(https://[^"#]*' + wheel + r')#sha256=([0-9a-f]{64})"')
    match = pattern.search(html)
    if not match:
        raise SystemExit(f"torch {build} cp313 win_amd64 wheel not found in the index")
    return {"url": match.group(1), "sha256": match.group(2)}


def pypi_wheel(index: dict[str, Any], filename: str) -> dict[str, Any]:
    for item in index["urls"]:
        if item["filename"] == filename and "win_amd64" in item["filename"]:
            return {"url": item["url"], "sha256": item["digests"]["sha256"], "size_bytes": int(item["size"])}
    raise SystemExit(f"{filename} not found on PyPI")


def collect_sources() -> dict[str, Any]:
    """Fetch every index source once; this snapshot is what gets committed."""
    lock_text = LOCK_FILE.read_text(encoding="utf-8")
    cu128 = torch_cuda_from_lock(lock_text)
    cu126 = cuda_wheel_from_index(_fetch(PYTORCH_CU126_INDEX).decode("utf-8", "replace"), "cu126")
    torch_pypi = json.loads(_fetch(TORCH_CPU_PYPI))
    bnb_pypi = json.loads(_fetch(BITSANDBYTES_PYPI))
    return {
        "uv_lock_torch": cu128,
        "pytorch_index": {
            "cu128": {"url": cu128["url"], "sha256": cu128["sha256"], "size_bytes": _head_size(cu128["url"])},
            "cu126": {**cu126, "size_bytes": _head_size(cu126["url"])},
        },
        "pypi": {
            "torch": pypi_wheel(torch_pypi, f"torch-{TORCH_VERSION}-cp313-cp313-win_amd64.whl"),
            "bitsandbytes": pypi_wheel(bnb_pypi, f"bitsandbytes-{BITSANDBYTES_VERSION}-py3-none-win_amd64.whl"),
        },
    }


def build_manifest(sources: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Pure function: index snapshot -> packages. Used by the script and the test."""
    packages: dict[str, dict[str, Any]] = {}
    for key in ("cu128", "cu126"):
        wheel = sources["pytorch_index"][key]
        name = "torch_cuda" if key == "cu128" else f"torch_{key}"
        packages[name] = {
            "label": LABELS[name],
            "version": f"{TORCH_VERSION}+{key}",
            "url": wheel["url"],
            "sha256": wheel["sha256"],
            "size_bytes": int(wheel["size_bytes"]),
            "min_driver_major": MIN_DRIVER_MAJOR[key],
        }
    cpu = sources["pypi"]["torch"]
    packages["torch_cpu"] = {
        "label": LABELS["torch_cpu"],
        "version": TORCH_VERSION,
        "url": cpu["url"],
        "sha256": cpu["sha256"],
        "size_bytes": int(cpu["size_bytes"]),
    }
    bnb = sources["pypi"]["bitsandbytes"]
    packages["bitsandbytes"] = {
        "label": LABELS["bitsandbytes"],
        "version": BITSANDBYTES_VERSION,
        "url": bnb["url"],
        "sha256": bnb["sha256"],
        "size_bytes": int(bnb["size_bytes"]),
    }
    return packages


def render(sources: dict[str, Any]) -> str:
    document = {
        "generated_by": "scripts/update_runtime_manifest.py",
        "note": "Never edit by hand. Regenerate from the package indexes; tests fail on drift.",
        "packages": build_manifest(sources),
    }
    return json.dumps(document, indent=2) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="exit 1 if the committed manifest is out of date")
    args = parser.parse_args()

    sources = collect_sources()
    rendered = render(sources)
    if args.check:
        current = MANIFEST_FILE.read_text(encoding="utf-8") if MANIFEST_FILE.exists() else ""
        if current != rendered:
            print("runtime manifest is out of date - run scripts/update_runtime_manifest.py")
            return 1
        print("runtime manifest is up to date")
        return 0

    SNAPSHOT_FILE.parent.mkdir(parents=True, exist_ok=True)
    SNAPSHOT_FILE.write_text(json.dumps(sources, indent=2) + "\n", encoding="utf-8")
    MANIFEST_FILE.write_text(rendered, encoding="utf-8")
    print(f"wrote {MANIFEST_FILE.relative_to(APP)} and {SNAPSHOT_FILE.relative_to(APP)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
