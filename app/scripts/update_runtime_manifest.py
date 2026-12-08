"""Regenerate ts_backend/config/runtime_manifest.json from the package indexes.

Every wheel URL, size and sha256 in the runtime manifest comes from a machine
source - never hand-edited:

- torch/torchvision/torchaudio CUDA wheels: pinned URLs + sha256 in
  app/uv.lock (cu128) and the PyTorch cu126 index pages (older-driver
  fallback); sizes from an HTTP HEAD Content-Length (the index pages carry
  no size).
- CPU torch trio + bitsandbytes: the PyPI JSON API (url, size, sha256).
- Training dependencies (transformers, peft, trl, datasets, accelerate, ...):
  the dependency closure computed from app/uv.lock, wheels picked for
  CPython 3.13 win_amd64 (abi3 and pure wheels accepted), sha256 + size from
  the lock entries.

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

TORCH_FAMILY = ("torch", "torchvision", "torchaudio")
BITSANDBYTES_VERSION = "0.50.2"
BITSANDBYTES_PYPI = f"https://pypi.org/pypi/bitsandbytes/{BITSANDBYTES_VERSION}/json"

# Training seeds: what a LlamaFactory run_exp import chain needs beyond the
# bundled light deps and the torch trio. LlamaFactory itself is bundled in the
# installer (pure Python, ~2 MB); its web/multimodal extras (gradio, av,
# modelscope) stay out until a slice needs them.
TRAINING_SEEDS = [
    "transformers",
    "peft",
    "trl",
    "datasets",
    "accelerate",
    "bitsandbytes",
    "omegaconf",
    "sentencepiece",
    "tiktoken",
    "einops",
    "matplotlib",
    "torchdata",
    "protobuf",
    # torch (any build) runtime deps that are not part of the wheel itself
    "sympy",
    "networkx",
    "jinja2",
]
LIGHT_SEEDS = ["fastapi", "uvicorn", "psutil"]
EXCLUDED_PREFIXES = ("nvidia-", "cuda-")
EXCLUDED_NAMES = {"triton", *TORCH_FAMILY}

# The one interpreter/platform the first-run runtime targets. Lock entries
# split by resolution-markers (e.g. numpy 2.4.6 for <3.12 vs 2.5.5 for >=3.13)
# must be filtered to this environment before a wheel is picked.
TARGET_ENV = {
    "implementation_name": "cpython",
    "os_name": "nt",
    "platform_machine": "AMD64",
    "platform_python_implementation": "CPython",
    "platform_system": "Windows",
    "python_full_version": "3.13.15",
    "python_version": "3.13",
    "sys_platform": "win32",
    "extra": "",
}
# Packages whose newest CPython 3.13 wheel legitimately comes from PyPI
# because the locked version predates cp313 wheels. Provenance is preserved
# in the snapshot/manifest (`source: pypi-cp313-fallback`) and the drift test
# allowlists exactly these names instead of expecting lock equality.
PYPI_FALLBACK_ALLOWLIST = {"markupsafe"}


def _marker_matches(marker: str) -> bool:
    try:
        from packaging.markers import Marker
    except ImportError:  # pragma: no cover - packaging is in the uv-run dev env
        # Minimal fallback for the marker shapes uv writes into uv.lock.
        text = marker.replace('"', "'")
        if "sys_platform == 'win32'" in text or 'sys_platform == "win32"' in text:
            return "sys_platform != 'win32'" not in text
        if "sys_platform == 'linux'" in text:
            return False
        if "python_full_version < '3.12'" in text:
            return False
        if "python_full_version >= '3.13'" in text:
            return True
        if "python_full_version == '3.12.*'" in text:
            return False
        return True
    return bool(Marker(marker).evaluate(TARGET_ENV))


def _package_matches_target(package: dict[str, Any]) -> bool:
    markers = package.get("resolution-markers")
    if not markers:
        return True
    return any(_marker_matches(str(marker)) for marker in markers)

# Minimum NVIDIA driver branch per CUDA build (major version, an estimate to
# verify on real hardware). CPU has no driver requirement.
MIN_DRIVER_MAJOR = {"cu128": 570, "cu126": 560}
BUILD_SUFFIX = {"cu128": "cuda", "cu126": "cu126", "cpu": "cpu"}
BUILD_LABEL = {"cu128": "CUDA 12.8", "cu126": "CUDA 12.6", "cpu": "CPU only"}


def _fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": "tuningsea-manifest/1"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def _head_size(url: str) -> int:
    request = urllib.request.Request(url, method="HEAD")
    with urllib.request.urlopen(request, timeout=60) as response:
        return int(response.headers["Content-Length"])


def load_lock() -> dict[str, Any]:
    return tomllib.loads(LOCK_FILE.read_text(encoding="utf-8"))


def lock_wheel_for(package: dict[str, Any], filename_part: str) -> dict[str, str]:
    """URL + sha256 of the cp313 win_amd64 wheel containing filename_part."""
    for wheel in package.get("wheels", []):
        if filename_part in wheel["url"] and "win_amd64" in wheel["url"]:
            return {"url": wheel["url"], "sha256": str(wheel["hash"]).removeprefix("sha256:")}
    raise SystemExit(f"{package['name']} {package.get('version')}: no wheel matching {filename_part}")


def torch_cuda_from_lock(lock_text: str) -> dict[str, str]:
    """The pinned cu128 cp313 win_amd64 torch wheel URL + sha256 from uv.lock."""
    lock = tomllib.loads(lock_text)
    for package in lock["package"]:
        if package["name"] != "torch":
            continue
        for wheel in package.get("wheels", []):
            if "cp313-cp313-win_amd64" in wheel["url"] and "cu128" in wheel["url"]:
                return {"url": wheel["url"], "sha256": str(wheel["hash"]).removeprefix("sha256:")}
    raise SystemExit("torch cp313 win_amd64 cu128 wheel not found in uv.lock")


def cuda_wheel_from_index(html: str, name: str, version: str, build: str) -> dict[str, Any]:
    """Wheel URL + sha256 (href fragment) for a PyTorch index listing."""
    wheel = re.escape(f"{name}-{version}%2B{build}-cp313-cp313-win_amd64.whl")
    pattern = re.compile(r'href="(https://[^"#]*' + wheel + r')#sha256=([0-9a-f]{64})"')
    match = pattern.search(html)
    if not match:
        raise SystemExit(f"{name} {build} cp313 win_amd64 wheel not found in the index")
    return {"url": match.group(1), "sha256": match.group(2)}


def pypi_wheel(index: dict[str, Any], filename: str) -> dict[str, Any]:
    for item in index["urls"]:
        if item["filename"] == filename and "win_amd64" in item["filename"]:
            return {"url": item["url"], "sha256": item["digests"]["sha256"], "size_bytes": int(item["size"])}
    raise SystemExit(f"{filename} not found on PyPI")


def dependency_closure(lock: dict[str, Any], seeds: list[str]) -> list[str]:
    """Transitive closure over the lock's core dependencies (no extras)."""
    by_name: dict[str, list[dict[str, Any]]] = {}
    for package in lock["package"]:
        by_name.setdefault(package["name"], []).append(package)
    seen: set[str] = set()
    stack = list(seeds)
    while stack:
        name = stack.pop()
        if name in seen or name not in by_name:
            continue
        seen.add(name)
        for entry in by_name[name]:
            if not _package_matches_target(entry):
                continue
            for dep in entry.get("dependencies", []):
                if dep["name"] not in seen:
                    stack.append(dep["name"])
    return sorted(seen)


def _wheel_score(url: str) -> int:
    if "cp313-cp313-win_amd64" in url:
        return 0
    if "cp313-win_amd64" in url or "abi3-win_amd64" in url:
        return 1
    if "none-any" in url or "py3-none" in url or "py2.py3-none" in url:
        return 2
    return 99


def _pypi_fallback_wheel(name: str) -> dict[str, Any]:
    """Newest PyPI wheel for a package the lock has no cp313 wheel for.

    Happens when the locked version predates CPython 3.13 wheels (e.g.
    MarkupSafe 2.1.5). The chosen version is recorded in the snapshot and the
    manifest, so it stays pinned from then on.
    """
    index = json.loads(_fetch(f"https://pypi.org/pypi/{name}/json"))
    try:
        from packaging.version import Version
    except ImportError:  # pragma: no cover - packaging ships with the dev env
        Version = None  # type: ignore[assignment]
    if Version:
        versions = sorted(index["releases"].keys(), reverse=True, key=Version)
    else:
        versions = sorted(index["releases"], reverse=True)
    for version in versions:
        wheels = [w for w in index["releases"][version] if _wheel_score(w["url"]) < 2]
        if wheels:
            wheel = sorted(wheels, key=lambda w: _wheel_score(w["url"]))[0]
            return {
                "version": version,
                "url": wheel["url"],
                "sha256": wheel["digests"]["sha256"],
                "size_bytes": int(wheel["size"]),
                "source": "pypi-cp313-fallback",
            }
    raise SystemExit(f"no usable wheel on PyPI for {name}")


def pick_lock_wheel(lock: dict[str, Any], name: str) -> dict[str, Any]:
    """Best CPython 3.13 win_amd64 (or pure) wheel for a locked package."""
    candidates: list[tuple[int, str, dict[str, Any]]] = []
    for package in lock["package"]:
        if package["name"] != name or not _package_matches_target(package):
            continue
        for wheel in package.get("wheels", []):
            score = _wheel_score(wheel["url"])
            if score < 99:
                candidates.append((score, str(package["version"]), wheel))
    if not candidates:
        return _pypi_fallback_wheel(name)
    candidates.sort(key=lambda item: item[0])
    _, version, wheel = candidates[0]
    size = wheel.get("size")
    return {
        "version": version,
        "url": wheel["url"],
        "sha256": str(wheel["hash"]).removeprefix("sha256:"),
        "size_bytes": int(size) if size else _head_size(wheel["url"]),
    }


def collect_sources() -> dict[str, Any]:
    """Fetch every index source once; this snapshot is what gets committed."""
    lock = load_lock()
    lock_text = LOCK_FILE.read_text(encoding="utf-8")
    versions = {
        p["name"]: str(p["version"]).split("+")[0]
        for p in lock["package"]
        if p["name"] in TORCH_FAMILY
    }

    family: dict[str, dict[str, dict[str, Any]]] = {"cu128": {}, "cu126": {}, "cpu": {}}
    for name in TORCH_FAMILY:
        entry = next(p for p in lock["package"] if p["name"] == name and "+cu128" in str(p["version"]))
        wheel = lock_wheel_for(entry, "cp313-cp313-win_amd64")
        family["cu128"][name] = {**wheel, "size_bytes": _head_size(wheel["url"]), "version": versions[name]}

        html = _fetch(f"https://download-r2.pytorch.org/whl/cu126/{name}/").decode("utf-8", "replace")
        wheel126 = cuda_wheel_from_index(html, name, versions[name], "cu126")
        family["cu126"][name] = {**wheel126, "size_bytes": _head_size(wheel126["url"]), "version": versions[name]}

        index = json.loads(_fetch(f"https://pypi.org/pypi/{name}/{versions[name]}/json"))
        # torchvision/torchaudio/torch all ship a cp313-cp313 win wheel on PyPI
        filename = f"{name}-{versions[name]}-cp313-cp313-win_amd64.whl"
        family["cpu"][name] = {**pypi_wheel(index, filename), "version": versions[name]}

    bnb_index = json.loads(_fetch(BITSANDBYTES_PYPI))
    bnb = pypi_wheel(bnb_index, f"bitsandbytes-{BITSANDBYTES_VERSION}-py3-none-win_amd64.whl")

    light = set(dependency_closure(lock, LIGHT_SEEDS))
    closure = dependency_closure(lock, TRAINING_SEEDS)
    training: dict[str, dict[str, Any]] = {}
    for name in closure:
        if name in light or name in EXCLUDED_NAMES or name.startswith(EXCLUDED_PREFIXES):
            continue
        training[name] = pick_lock_wheel(lock, name)

    return {
        "uv_lock_torch": torch_cuda_from_lock(lock_text),
        "torch_family": family,
        "pypi_bitsandbytes": bnb,
        "training": training,
    }


def build_manifest(sources: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Pure function: index snapshot -> packages. Used by the script and the test."""
    packages: dict[str, dict[str, Any]] = {}
    for build in ("cu128", "cu126", "cpu"):
        suffix = BUILD_SUFFIX[build]
        torch_keys = {"cu128": "torch_cuda", "cu126": "torch_cu126", "cpu": "torch_cpu"}
        for name, wheel in sources["torch_family"][build].items():
            key = torch_keys[build] if name == "torch" else f"{name}_{suffix}"
            version = wheel["version"] if build == "cpu" else f"{wheel['version']}+{build}"
            packages[key] = {
                "label": f"{name} ({BUILD_LABEL[build]})",
                "version": version,
                "url": wheel["url"],
                "sha256": wheel["sha256"],
                "size_bytes": int(wheel["size_bytes"]),
            }
            if build in MIN_DRIVER_MAJOR:
                packages[key]["min_driver_major"] = MIN_DRIVER_MAJOR[build]
    bnb = sources["pypi_bitsandbytes"]
    packages["bitsandbytes"] = {
        "label": "4-bit support (bitsandbytes)",
        "version": BITSANDBYTES_VERSION,
        "url": bnb["url"],
        "sha256": bnb["sha256"],
        "size_bytes": int(bnb["size_bytes"]),
    }
    for name, wheel in sorted(sources["training"].items()):
        if name == "bitsandbytes":
            continue  # already present above with its PyPI entry
        packages[name] = {
            "label": name,
            "version": wheel["version"],
            "url": wheel["url"],
            "sha256": wheel["sha256"],
            "size_bytes": int(wheel["size_bytes"]),
        }
        if wheel.get("source"):
            packages[name]["source"] = wheel["source"]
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
    packages = build_manifest(sources)
    total = sum(p["size_bytes"] for p in packages.values())
    print(f"wrote {MANIFEST_FILE.relative_to(APP)} and {SNAPSHOT_FILE.relative_to(APP)}")
    print(f"{len(packages)} packages, {total / 1024**3:.2f} GiB across all variants")
    return 0


if __name__ == "__main__":
    sys.exit(main())
