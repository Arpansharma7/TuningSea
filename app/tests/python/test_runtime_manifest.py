"""The runtime wheel manifest never drifts from its sources.

runtime_manifest.json is generated from the package indexes by
scripts/update_runtime_manifest.py. These tests rebuild it offline from the
committed index snapshot, cross-check the CUDA wheel against uv.lock, and pin
that the backend actually uses the manifest - so a hand edit, a lockfile bump
or a stale snapshot fails here.
"""

from __future__ import annotations

import json
import sys
import tomllib
from pathlib import Path

from ts_backend.system import runtime_setup as rs

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP / "scripts"))

import update_runtime_manifest as gen  # noqa: E402


def test_manifest_rebuilds_from_the_committed_index_snapshot() -> None:
    snapshot = json.loads(gen.SNAPSHOT_FILE.read_text(encoding="utf-8"))
    manifest = json.loads(gen.MANIFEST_FILE.read_text(encoding="utf-8"))["packages"]
    assert gen.build_manifest(snapshot) == manifest, (
        "runtime_manifest.json or tests/fixtures/runtime_index.json changed alone - "
        "regenerate with scripts/update_runtime_manifest.py"
    )


def test_manifest_torch_cuda_matches_uv_lock() -> None:
    lock_text = gen.LOCK_FILE.read_text(encoding="utf-8")
    tomllib.loads(lock_text)  # the lock is valid TOML
    entry = gen.torch_cuda_from_lock(lock_text)
    assert entry["url"] == rs.PACKAGES["torch_cuda"]["url"]
    assert entry["sha256"] == rs.PACKAGES["torch_cuda"]["sha256"]


def test_backend_uses_the_manifest() -> None:
    manifest = json.loads(gen.MANIFEST_FILE.read_text(encoding="utf-8"))["packages"]
    assert rs.PACKAGES == manifest


def test_manifest_training_entries_match_uv_lock_for_target() -> None:
    lock = gen.load_lock()
    snapshot = json.loads(gen.SNAPSHOT_FILE.read_text(encoding="utf-8"))
    manifest = json.loads(gen.MANIFEST_FILE.read_text(encoding="utf-8"))["packages"]
    lock_names = {package["name"] for package in lock["package"]}
    assert set(gen.TRAINING_SEEDS) <= lock_names, "training seeds must exist in uv.lock"
    assert set(gen.LIGHT_SEEDS) <= lock_names, "light seeds must exist in uv.lock"
    for name, entry in snapshot["training"].items():
        if entry.get("source") == "pypi-cp313-fallback" or name in gen.PYPI_FALLBACK_ALLOWLIST:
            assert manifest[name].get("source") == "pypi-cp313-fallback", name
            continue
        picked = gen.pick_lock_wheel(lock, name)
        assert picked.get("source") != "pypi-cp313-fallback", f"{name} unexpectedly needs a PyPI fallback"
        assert entry["version"] == picked["version"], name
        assert entry["url"] == picked["url"], name
        assert entry["sha256"] == picked["sha256"], name


def test_transformers_pin_matches_manifest_lock_and_trainer_signature() -> None:
    # Regression for the gradient-checkpointing crash (see DESIGN decisions):
    # LlamaFactory at the pinned commit monkey-patches gradient_checkpointing_enable without
    # every_n_layers/offload; transformers >=5.16 Trainer passes those kwargs
    # and crash-loops at step 0 on every gradient-checkpointing preset. The
    # direct pin, the lock and the downloaded-runtime manifest must therefore
    # agree on a <5.16 transformers, or this test fails.
    project = tomllib.loads((APP / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    declared = [dep for dep in project["dependencies"] if dep.startswith("transformers==")]
    assert declared == ["transformers==5.15.1"]
    pinned = declared[0].split("==", 1)[1]
    major, minor = (int(part) for part in pinned.split(".")[:2])
    assert (major, minor) < (5, 16), "transformers >=5.16 breaks LlamaFactory's GC monkey-patch"
    assert rs.PACKAGES["transformers"]["version"] == pinned
    lock = gen.load_lock()
    locked = {str(p["version"]) for p in lock["package"] if p["name"] == "transformers"}
    assert locked == {pinned}


def test_bitsandbytes_version_matches_pyproject() -> None:
    project = tomllib.loads((APP / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    declared = [dep for dep in project["dependencies"] if dep.startswith("bitsandbytes==")]
    assert declared == [f"bitsandbytes=={gen.BITSANDBYTES_VERSION}"]
    assert rs.PACKAGES["bitsandbytes"]["version"] == gen.BITSANDBYTES_VERSION


def test_manifest_entries_are_https_with_sha256_and_size() -> None:
    for name, package in rs.PACKAGES.items():
        assert package["url"].startswith("https://"), name
        assert len(package["sha256"]) == 64 and int(package["sha256"], 16) >= 0, name
        assert isinstance(package["size_bytes"], int) and package["size_bytes"] > 0, name
    assert rs.PACKAGES["torch_cuda"]["min_driver_major"] > rs.PACKAGES["torch_cu126"]["min_driver_major"]
