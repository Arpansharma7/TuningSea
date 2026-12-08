"""Slice 3 models: catalog integrity vs LlamaFactory, recommendations, downloads.

The catalog is generated from llamafactory's SUPPORTED_MODELS + the HF API
(scripts/build_model_catalog.py). Downloads run against a real local HTTP
server (range/resume/skip), never the network.
"""

from __future__ import annotations

import http.server
import threading
import time
from pathlib import Path

import pytest

from ts_backend.models import catalog as catalog_mod
from ts_backend.models import download as dl


def test_catalog_matches_llamafactory_supported_models() -> None:
    from llamafactory.extras.constants import DEFAULT_TEMPLATE, SUPPORTED_MODELS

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
