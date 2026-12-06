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


def test_manifest_entries_are_https_with_sha256_and_size() -> None:
    for name, package in rs.PACKAGES.items():
        assert package["url"].startswith("https://"), name
        assert len(package["sha256"]) == 64 and int(package["sha256"], 16) >= 0, name
        assert isinstance(package["size_bytes"], int) and package["size_bytes"] > 0, name
    assert rs.PACKAGES["torch_cuda"]["min_driver_major"] > rs.PACKAGES["torch_cu126"]["min_driver_major"]
