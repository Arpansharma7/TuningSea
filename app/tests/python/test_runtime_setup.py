"""First-run runtime downloads against a REAL local HTTP server.

Covers the packaging-spike download path without downloading gigabytes:
progress, sha256 verification, wheel extraction, resume after interruption
(HTTP Range), retry after a server error, the offline message, the disk check,
and the torch-variant choice from the detected driver.
"""

from __future__ import annotations

import hashlib
import http.server
import io
import threading
import time
import zipfile
from pathlib import Path

import pytest

from ts_backend.system import runtime_setup as rs


def make_wheel() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("fake_pkg/__init__.py", "VALUE = 42\n")
        archive.writestr("fake_pkg-1.0.dist-info/METADATA", "Name: fake-pkg\nVersion: 1.0\n")
    return buffer.getvalue()


class WheelHandler(http.server.BaseHTTPRequestHandler):
    data = b""
    fail_requests = 0
    seen_ranges: list[str | None] = []

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        cls = type(self)
        cls.seen_ranges.append(self.headers.get("Range"))
        if cls.fail_requests > 0:
            cls.fail_requests -= 1
            self.send_response(500)
            self.end_headers()
            return
        rng = self.headers.get("Range")
        start = int(rng.split("=")[1].split("-")[0]) if rng else 0
        body = cls.data[start:]
        self.send_response(206 if rng else 200)
        if rng:
            self.send_header("Content-Range", f"bytes {start}-{len(cls.data) - 1}/{len(cls.data)}")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        pass


@pytest.fixture()
def server(monkeypatch, tmp_path: Path):
    data = make_wheel()
    WheelHandler.data = data
    WheelHandler.fail_requests = 0
    WheelHandler.seen_ranges = []
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), WheelHandler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.setattr(rs, "RETRY_DELAY_SECONDS", 0.01)
    monkeypatch.setattr(rs, "check_internet", lambda *a, **k: {"online": True})
    monkeypatch.setattr(
        rs,
        "PACKAGES",
        {
            "fake": {
                "label": "Fake package",
                "version": "1.0",
                "url": f"http://127.0.0.1:{httpd.server_address[1]}/fake-1.0-win_amd64.whl",
                "sha256": hashlib.sha256(data).hexdigest(),
                "size_bytes": len(data),
            }
        },
    )
    rs._reset_for_tests()
    yield data
    httpd.shutdown()
    httpd.server_close()


def wait_for_terminal(timeout: float = 10.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        state = rs.status()
        if state["state"] in {"ready", "error", "offline", "no_disk"}:
            return state
        time.sleep(0.02)
    raise AssertionError(f"runtime install did not finish: {rs.status()}")


def test_install_downloads_verifies_and_extracts(server: bytes) -> None:
    rs.install(["fake"])
    state = wait_for_terminal()
    assert state["state"] == "ready", state
    assert state["installed"]["fake"]["version"] == "1.0"
    assert (rs.site_packages_dir() / "fake_pkg" / "__init__.py").read_text(encoding="utf-8") == "VALUE = 42\n"
    # completed wheels are kept once, not re-downloaded on a second install
    before = len(WheelHandler.seen_ranges)
    rs.install(["fake"])
    assert len(WheelHandler.seen_ranges) == before


def test_install_resumes_from_partial_file(server: bytes) -> None:
    downloads = rs.downloads_dir()
    downloads.mkdir(parents=True)
    (downloads / "fake-1.0.whl.part").write_bytes(server[:100])

    rs.install(["fake"])
    state = wait_for_terminal()
    assert state["state"] == "ready", state
    assert WheelHandler.seen_ranges[0] == "bytes=100-", "resume asks only for the missing bytes"
    assert (rs.site_packages_dir() / "fake_pkg" / "__init__.py").exists()


def test_install_retries_after_server_error(server: bytes) -> None:
    WheelHandler.fail_requests = 1
    rs.install(["fake"])
    state = wait_for_terminal()
    assert state["state"] == "ready", state
    assert len(WheelHandler.seen_ranges) >= 2, "one failed attempt, then a retry"


def test_offline_reports_plain_message_and_downloads_nothing(server: bytes, monkeypatch) -> None:
    monkeypatch.setattr(rs, "check_internet", lambda *a, **k: {"online": False})
    state = rs.install(["fake"])
    assert state["state"] == "offline"
    assert "No internet connection" in state["message"]
    assert WheelHandler.seen_ranges == []


def test_disk_check_blocks_before_download(server: bytes, monkeypatch) -> None:
    monkeypatch.setattr(rs, "_disk_free", lambda: 0)
    state = rs.install(["fake"])
    assert state["state"] == "no_disk"
    assert "Not enough disk space" in state["message"]
    assert WheelHandler.seen_ranges == []


def test_unknown_package_is_rejected() -> None:
    with pytest.raises(ValueError):
        rs.install(["does-not-exist"])


@pytest.mark.parametrize(
    ("gpu", "driver", "expected"),
    [
        (False, None, "torch_cpu"),  # no NVIDIA GPU: say so, CPU build
        (True, "572.83", "torch_cuda"),  # new enough driver: CUDA build
        (True, "550.54", "torch_cpu"),  # too old: CPU build + update message
        (True, None, "torch_cpu"),  # driver unreadable: CPU build
    ],
)
def test_torch_variant_follows_detected_driver(gpu: bool, driver: str | None, expected: str) -> None:
    choice = rs.select_torch_variant(gpu, driver)
    assert choice["package"] == expected
    assert choice["message"]


def test_no_gpu_message_is_plain() -> None:
    message = rs.select_torch_variant(False, None)["message"]
    assert "No NVIDIA graphics card" in message
    assert "CPU-only" in message
