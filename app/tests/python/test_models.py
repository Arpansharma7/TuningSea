"""Slice 3 models: catalog integrity vs LlamaFactory, recommendations, downloads.

The catalog is generated from llamafactory's SUPPORTED_MODELS + the HF API
(scripts/build_model_catalog.py). Downloads run against a real local HTTP
server (range/resume/skip), never the network.
"""

from __future__ import annotations

import hashlib
import http.server
import json
import sys
import threading
import time
from pathlib import Path

import pytest

from ts_backend.models import catalog as catalog_mod
from ts_backend.models import download as dl

APP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(APP / "scripts"))

import build_model_catalog as catalog_gen  # noqa: E402


def test_catalog_matches_llamafactory_supported_models() -> None:
    try:
        from llamafactory.extras.constants import DEFAULT_TEMPLATE, SUPPORTED_MODELS
    except ImportError:
        pytest.skip("llamafactory is not installed in this environment")

    hf_ids = {
        path
        for entry in SUPPORTED_MODELS.values()
        for source, path in entry.items()
        if str(getattr(source, "value", source)) == "hf"
    }
    for model in catalog_mod.load_catalog():
        assert model["id"] in hf_ids, f"{model['id']} is not in SUPPORTED_MODELS"
        assert model["template"] == DEFAULT_TEMPLATE[model["display_name"]]
        assert model["license"]
        assert model["size_bytes"] > 0
        assert model["est_4bit_gb"] > 0
        assert isinstance(model["gated"], bool)
        for file_info in model["files"]:
            if "sha256" in file_info:
                assert len(file_info["sha256"]) == 64 and int(file_info["sha256"], 16) >= 0, file_info


def test_catalog_rebuilds_from_the_committed_model_snapshot() -> None:
    # Mirrors test_runtime_manifest.py: the catalog is a pure rendering of the
    # committed HF snapshot, so neither file can be hand-edited alone.
    snapshot = json.loads(catalog_gen.SNAPSHOT_FILE.read_text(encoding="utf-8"))
    assert catalog_gen.render(snapshot) == catalog_gen.CATALOG_FILE.read_text(encoding="utf-8"), (
        "catalog.json or tests/fixtures/model_index.json changed alone - "
        "regenerate with scripts/build_model_catalog.py"
    )
    catalog = json.loads(catalog_gen.CATALOG_FILE.read_text(encoding="utf-8"))
    assert snapshot["models"] == catalog["models"]


def test_catalog_mistral_weights_not_double_counted() -> None:
    mistral = next(m for m in catalog_mod.load_catalog() if m["id"] == "mistralai/Mistral-7B-Instruct-v0.3")
    paths = [f["path"] for f in mistral["files"]]
    # HF serves both consolidated.safetensors and the shards transformers
    # loads; counting both would roughly double size_bytes / est_4bit_gb.
    assert "consolidated.safetensors" not in paths
    assert sum(1 for p in paths if p.startswith("model-") and p.endswith(".safetensors")) == 3
    for model in catalog_mod.load_catalog():
        assert model["size_bytes"] == sum(f["size_bytes"] for f in model["files"]), model["id"]
        assert model["weights_bytes"] == sum(
            f["size_bytes"] for f in model["files"] if f["path"].endswith(".safetensors")
        ), model["id"]
    # Every weight shard is an LFS file, so HF provides a sha256 for each.
    assert all(f.get("sha256") for f in mistral["files"] if f["path"].endswith(".safetensors"))


def test_build_files_excludes_consolidated_duplicate_when_shards_present() -> None:
    siblings = [
        {"rfilename": "consolidated.safetensors", "size": 100, "lfs": {"sha256": "a" * 64}},
        {"rfilename": "model-00001-of-00002.safetensors", "size": 60, "lfs": {"sha256": "b" * 64}},
        {"rfilename": "model-00002-of-00002.safetensors", "size": 40},
        {"rfilename": "config.json", "size": 3},
    ]
    files = catalog_gen.build_files(siblings)
    assert [f["path"] for f in files] == [
        "model-00001-of-00002.safetensors",
        "model-00002-of-00002.safetensors",
        "config.json",
    ]
    assert files[0]["sha256"] == "b" * 64
    assert "sha256" not in files[1]  # HF gave no LFS hash: key omitted, not invented


def test_build_files_keeps_consolidated_without_shards() -> None:
    siblings = [{"rfilename": "consolidated.safetensors", "size": 100}]
    assert catalog_gen.build_files(siblings) == [{"path": "consolidated.safetensors", "size_bytes": 100}]


def test_recommend_uses_measured_tier_and_stays_estimated() -> None:
    low = catalog_mod.recommend(4.0, "low")
    assert low["recommended_id"] == "Qwen/Qwen2.5-1.5B-Instruct"
    assert low["fits"]["Qwen/Qwen2.5-3B-Instruct"] is False
    assert low["estimated"] is True  # tiers unverified: never claim certainty

    medium = catalog_mod.recommend(8.0, "medium")
    assert medium["recommended_id"] == "Qwen/Qwen2.5-7B-Instruct"

    tiny = catalog_mod.recommend(2.0, "unsupported")
    assert tiny["recommended_id"] is None

    none = catalog_mod.recommend(None, None)
    assert none["recommended_id"] is None


class FileHandler(http.server.BaseHTTPRequestHandler):
    files: dict[str, bytes] = {}
    hits = 0

    def do_GET(self) -> None:  # noqa: N802
        cls = type(self)
        cls.hits += 1
        name = self.path.rsplit("/", 1)[-1]
        data = cls.files.get(name)
        if data is None:
            self.send_response(404)
            self.end_headers()
            return
        rng = self.headers.get("Range")
        start = int(rng.split("=")[1].split("-")[0]) if rng else 0
        body = data[start:]
        self.send_response(206 if rng else 200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        pass


FAKE_MODEL = {
    "id": "TestOrg/tiny-test",
    "display_name": "tiny-test",
    "params_b": 0.1,
    "license": "apache-2.0",
    "gated": False,
    "revision": "abc123",
    "template": "qwen",
    "size_bytes": 300,
    "weights_bytes": 200,
    "est_4bit_gb": 0.1,
    "files": [
        {"path": "config.json", "size_bytes": 100},
        {"path": "model.safetensors", "size_bytes": 200},
    ],
}


@pytest.fixture()
def model_server(monkeypatch, tmp_path: Path):
    FileHandler.files = {
        "config.json": b"x" * 100,
        "model.safetensors": b"y" * 200,
    }
    FileHandler.hits = 0
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FileHandler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.delenv("TS_HF_TOKEN", raising=False)
    monkeypatch.setattr(dl, "HF_BASE_URL", f"http://127.0.0.1:{httpd.server_address[1]}")
    monkeypatch.setattr(dl, "get_model", lambda repo_id: FAKE_MODEL if repo_id == FAKE_MODEL["id"] else None)
    monkeypatch.setattr(dl, "check_internet", lambda *a, **k: {"online": True})
    dl._reset_for_tests()
    yield httpd
    httpd.shutdown()
    httpd.server_close()


def wait_terminal(timeout: float = 10.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        state = dl.status()
        if state["state"] in {"ready", "error", "offline", "no_disk", "needs_token", "cancelled"}:
            return state
        time.sleep(0.02)
    raise AssertionError(f"download did not finish: {dl.status()}")


def test_download_installs_and_skips_on_second_run(model_server) -> None:
    dl.start_download(FAKE_MODEL["id"], "4bit")
    state = wait_terminal()
    assert state["state"] == "ready", state
    root = dl.models_dir() / "TestOrg" / "tiny-test"
    assert (root / "config.json").stat().st_size == 100
    assert (root / "model.safetensors").stat().st_size == 200
    assert dl.installed_models()[FAKE_MODEL["id"]]["downloaded"] is True

    hits = FileHandler.hits
    dl.start_download(FAKE_MODEL["id"], "4bit")
    assert wait_terminal()["state"] == "ready"
    assert FileHandler.hits == hits, "cached files must not re-download"


def _hashed_model() -> dict:
    """FAKE_MODEL with the sha256 of the bytes model_server actually serves."""
    return {
        **FAKE_MODEL,
        "files": [
            {"path": "config.json", "size_bytes": 100, "sha256": hashlib.sha256(b"x" * 100).hexdigest()},
            {
                "path": "model.safetensors",
                "size_bytes": 200,
                "sha256": hashlib.sha256(b"y" * 200).hexdigest(),
            },
        ],
    }


def test_download_rejects_same_size_corrupt_bytes(monkeypatch, model_server) -> None:
    hashed = _hashed_model()
    monkeypatch.setattr(dl, "get_model", lambda repo_id: hashed if repo_id == hashed["id"] else None)
    # Same size, wrong bytes: size alone would accept this, the hash must not.
    FileHandler.files["model.safetensors"] = b"z" * 200
    dl.start_download(hashed["id"], "4bit")
    state = wait_terminal()
    assert state["state"] == "error", state
    assert "sha256 mismatch" in state["message"]
    root = dl.models_dir() / "TestOrg" / "tiny-test"
    assert not (root / "model.safetensors").exists(), "corrupt file must not be left installed"
    assert dl.installed_models()[hashed["id"]]["downloaded"] is False


def test_present_file_with_wrong_hash_is_not_skipped(monkeypatch, model_server) -> None:
    hashed = _hashed_model()
    monkeypatch.setattr(dl, "get_model", lambda repo_id: hashed if repo_id == hashed["id"] else None)
    dl.start_download(hashed["id"], "4bit")
    assert wait_terminal()["state"] == "ready"
    root = dl.models_dir() / "TestOrg" / "tiny-test"
    (root / "model.safetensors").write_bytes(b"z" * 200)  # same-size corruption on disk
    assert dl.installed_models()[hashed["id"]]["downloaded"] is False

    hits = FileHandler.hits
    dl.start_download(hashed["id"], "4bit")
    assert wait_terminal()["state"] == "ready"
    assert (root / "model.safetensors").read_bytes() == b"y" * 200
    assert FileHandler.hits == hits + 1, "only the corrupt file must re-download"


def test_legacy_catalog_entry_without_sha256_falls_back_to_size(model_server) -> None:
    # FAKE_MODEL carries no sha256 (legacy catalog shape): size-only remains
    # sufficient, for backward compatibility with pre-hash catalogs.
    dl.start_download(FAKE_MODEL["id"], "4bit")
    assert wait_terminal()["state"] == "ready"
    root = dl.models_dir() / "TestOrg" / "tiny-test"
    (root / "model.safetensors").write_bytes(b"z" * 200)
    assert dl.installed_models()[FAKE_MODEL["id"]]["downloaded"] is True


def test_unknown_model_and_disk_and_offline_and_gated(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(dl, "get_model", lambda repo_id: FAKE_MODEL if repo_id == FAKE_MODEL["id"] else None)
    monkeypatch.setattr(dl, "check_internet", lambda *a, **k: {"online": True})
    dl._reset_for_tests()

    with pytest.raises(ValueError):
        dl.start_download("Nobody/not-approved")

    monkeypatch.setattr(dl, "_disk_free", lambda: 0)
    state = dl.start_download(FAKE_MODEL["id"])
    assert state["state"] == "no_disk"

    monkeypatch.setattr(dl, "_disk_free", lambda: 10**12)
    monkeypatch.setattr(dl, "check_internet", lambda *a, **k: {"online": False})
    state = dl.start_download(FAKE_MODEL["id"])
    assert state["state"] == "offline"
    assert "No internet connection" in state["message"]

    gated = {**FAKE_MODEL, "gated": True}
    monkeypatch.setattr(dl, "get_model", lambda repo_id: gated)
    monkeypatch.setattr(dl, "check_internet", lambda *a, **k: {"online": True})
    monkeypatch.delenv("TS_HF_TOKEN", raising=False)
    state = dl.start_download(FAKE_MODEL["id"])
    assert state["state"] == "needs_token"
    assert "huggingface.co/settings/tokens" in state["message"]


def test_live_hf_token_override_wins_over_spawn_env(monkeypatch) -> None:
    dl._reset_for_tests()
    monkeypatch.delenv("TS_HF_TOKEN", raising=False)
    assert dl._hf_token() == ""
    assert dl.set_hf_token("  hf_live_override  ") is True
    assert dl._hf_token() == "hf_live_override"
    monkeypatch.setenv("TS_HF_TOKEN", "hf_spawn_env")
    assert dl._hf_token() == "hf_live_override", "a Settings save must reach the running backend"
    dl._reset_for_tests()
    assert dl._hf_token() == "hf_spawn_env"
    assert dl.set_hf_token("   ") is False
    assert dl._hf_token() == "hf_spawn_env"
