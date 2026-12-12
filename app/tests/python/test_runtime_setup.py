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
import json
import threading
import time
import zipfile
from pathlib import Path

import pytest

from ts_backend.system import runtime_setup as rs


def make_wheel(value: str = "42") -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("fake_pkg/__init__.py", f"VALUE = {value}\n")
        archive.writestr("fake_pkg-1.0.dist-info/METADATA", "Name: fake-pkg\nVersion: 1.0\n")
    return buffer.getvalue()


class WheelHandler(http.server.BaseHTTPRequestHandler):
    data = b""
    fail_requests = 0
    delay_seconds = 0.0
    seen_ranges: list[str | None] = []

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        cls = type(self)
        cls.seen_ranges.append(self.headers.get("Range"))
        if cls.delay_seconds:
            time.sleep(cls.delay_seconds)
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
    WheelHandler.delay_seconds = 0.0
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
        if state["state"] in {"ready", "error", "offline", "no_disk", "smoke_failed"}:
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
    assert state["downloaded"] == len(server), "resumed bytes count toward progress"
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


def test_torch_variant_follows_detected_driver() -> None:
    # Uses the real manifest: newest CUDA build the driver can run.
    assert rs.select_torch_variant(False, None)["packages"][0] == "torch_cpu"
    assert rs.select_torch_variant(True, "572.83")["packages"] == [
        "torch_cuda", "torchvision_cuda", "torchaudio_cuda",
    ]
    assert rs.select_torch_variant(True, "565.10")["packages"] == [
        "torch_cu126", "torchvision_cu126", "torchaudio_cu126",
    ]


def test_old_driver_is_reported_not_silently_downgraded_to_cpu() -> None:
    choice = rs.select_torch_variant(True, "550.54")
    assert choice["blocked"] is True
    assert choice["packages"] == []  # never a silent CPU fallback
    assert "570 or newer" in choice["message"]
    assert "550.54" in choice["message"]


def test_no_gpu_message_is_plain() -> None:
    message = rs.select_torch_variant(False, None)["message"]
    assert "No NVIDIA graphics card" in message
    assert "CPU-only" in message


def test_install_refuses_when_driver_is_too_old(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(rs, "_gpu_present", lambda: True)
    monkeypatch.setattr(rs, "_driver_cached", lambda: "550.54")
    rs._reset_for_tests()
    state = rs.install(["bitsandbytes"])
    assert state["state"] == "driver_too_old"
    assert "570 or newer" in state["message"]


def test_changed_manifest_redownloads_only_the_changed_piece(server: bytes, monkeypatch) -> None:
    # Both fake packages installed and current: an app update re-downloads nothing.
    fake2 = {"label": "Fake 2", "version": "1.0", "url": rs.PACKAGES["fake"]["url"],
             "sha256": rs.PACKAGES["fake"]["sha256"], "size_bytes": len(server)}
    monkeypatch.setitem(rs.PACKAGES, "fake2", fake2)
    rs.install(["fake", "fake2"])
    assert wait_for_terminal()["state"] == "ready"
    WheelHandler.seen_ranges.clear()

    rs.install(["fake", "fake2"])
    time.sleep(0.3)
    assert WheelHandler.seen_ranges == [], "unchanged runtime must not re-download"

    # The lock/manifest changes ONE wheel: only that piece downloads again.
    other = make_wheel("43")
    WheelHandler.data = other
    monkeypatch.setitem(rs.PACKAGES["fake"], "sha256", hashlib.sha256(other).hexdigest())
    rs.install(["fake", "fake2"])
    assert wait_for_terminal()["state"] == "ready"
    assert len(WheelHandler.seen_ranges) == 1, "only the changed piece re-downloads"
    assert (rs.site_packages_dir() / "fake_pkg" / "__init__.py").read_text(encoding="utf-8") == "VALUE = 43\n"


def test_legacy_marker_without_sha_is_migrated_not_redownloaded(server: bytes) -> None:
    # Install once, then strip sha256 from the marker (the pre-sha format).
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"
    marker = rs._marker_path()
    data = json.loads(marker.read_text(encoding="utf-8"))
    data["fake"].pop("sha256")
    marker.write_text(json.dumps(data), encoding="utf-8")
    WheelHandler.seen_ranges.clear()

    rs.install(["fake"])
    time.sleep(0.3)
    assert WheelHandler.seen_ranges == [], "a legacy marker must not trigger a re-download"
    migrated = json.loads(marker.read_text(encoding="utf-8"))
    assert migrated["fake"]["sha256"] == rs.PACKAGES["fake"]["sha256"]


def test_install_clears_cached_torch_probe(server: bytes, monkeypatch) -> None:
    from ts_backend.system import hardware

    hardware.collect_torch.cache_clear()
    monkeypatch.setattr(hardware, "collect_torch", hardware.collect_torch)
    # prime the cache with a "torch missing" answer from a fake importer is
    # complex; instead assert the cache is emptied by a completed install.
    hardware.collect_torch()
    assert hardware.collect_torch.cache_info().currsize == 1
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"
    assert hardware.collect_torch.cache_info().currsize == 0, "install must forget the pre-install torch probe"


def test_download_runs_in_background_and_status_stays_responsive(server: bytes) -> None:
    WheelHandler.delay_seconds = 3.0
    rs.install(["fake"])
    started = time.monotonic()
    state = rs.status()
    assert time.monotonic() - started < 1.0, "status must answer while the download runs"
    assert state["state"] == "downloading"
    WheelHandler.delay_seconds = 0.0
    assert wait_for_terminal()["state"] == "ready"


def test_verify_detects_dist_info_mismatch_and_repair_redownloads_only_that_piece(server: bytes) -> None:
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"
    assert rs.verify_installed(["fake"])["fake"] == {
        "label": "Fake package",
        "expected_version": "1.0",
        "found_version": "1.0",
        "ok": True,
        "state": "ok",
    }
    assert rs.status()["verification"]["fake"]["ok"] is True

    # Simulate a stale/tampered extraction: the marker still says 1.0, but the
    # dist-info on disk carries a different version. The marker alone must not
    # count as installed — verification reports the mismatch and the plan
    # offers exactly this piece for repair.
    site = rs.site_packages_dir()
    (site / "fake_pkg-1.0.dist-info").rename(site / "fake_pkg-9.9.dist-info")
    result = rs.verify_installed(["fake"])["fake"]
    assert result["state"] == "mismatch" and result["found_version"] == "9.9" and result["ok"] is False
    assert rs._plan()["missing"] == ["fake"]

    WheelHandler.seen_ranges.clear()
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"
    assert len(WheelHandler.seen_ranges) == 1, "repair re-downloads only the mismatched piece"
    assert (site / "fake_pkg-1.0.dist-info").is_dir()
    assert not (site / "fake_pkg-9.9.dist-info").exists(), "stale dist-info must be removed on repair"
    assert rs.verify_installed(["fake"])["fake"]["ok"] is True


def test_smoke_gate_blocks_ready_until_training_check_passes(server: bytes, monkeypatch) -> None:
    # A transformers-bearing install must prove training works (GC on) before
    # the installer may say "ready".
    monkeypatch.setitem(
        rs.PACKAGES,
        "transformers",
        {"label": "transformers", "version": "1.0", "url": rs.PACKAGES["fake"]["url"],
         "sha256": rs.PACKAGES["fake"]["sha256"], "size_bytes": len(server)},
    )
    calls: list[int] = []
    monkeypatch.setattr(
        rs, "run_smoke_training", lambda: calls.append(1) or {"ok": False, "error": "TypeError: boom"}
    )
    rs.install(["transformers"])
    state = wait_for_terminal()
    assert state["state"] == "smoke_failed" and calls == [1]
    assert "TypeError: boom" in state["message"]
    assert state["smoke"]["ok"] is False

    monkeypatch.setattr(rs, "run_smoke_training", lambda: {"ok": True, "loss_lines": ["{'loss': 1.0}"]})
    rs.install(["transformers"])
    state = wait_for_terminal()
    assert state["state"] == "ready", state
    assert state["smoke"]["ok"] is True
    assert "checked" in state["message"]


def test_smoke_gate_skips_installs_without_transformers(server: bytes, monkeypatch) -> None:
    def _boom() -> dict:
        raise AssertionError("smoke must not run for a fake-only install")

    monkeypatch.setattr(rs, "run_smoke_training", _boom)
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"


def test_training_package_names_include_torchdata_but_not_torch_variants() -> None:
    # Real manifest: torchdata starts with "torch" but is a training-closure
    # package, not a torch build; it was silently dropped by a prefix filter.
    names = rs._training_package_names()
    assert "torchdata" in names
    assert "transformers" in names
    for variant_key in ("torch_cuda", "torch_cpu", "torch_cu126", "torchvision_cuda", "torchaudio_cpu"):
        assert variant_key not in names


def test_successful_install_deletes_temp_wheels(server: bytes) -> None:
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"
    downloads = rs.downloads_dir()
    leftovers = [p.name for p in downloads.iterdir()] if downloads.is_dir() else []
    assert leftovers == [], f"temp wheels must be deleted after install: {leftovers}"
    # A stray partial from an interrupted earlier attempt is swept too, and
    # the second install makes zero network requests (marker-keyed).
    downloads.mkdir(parents=True, exist_ok=True)
    (downloads / "fake-1.0.whl.part").write_bytes(b"partial")
    assert rs.cleanup_temp_files() == len(b"partial")
    assert list(downloads.iterdir()) == []
    WheelHandler.seen_ranges.clear()
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"
    assert WheelHandler.seen_ranges == [], "second install must make zero requests once wheels are gone"


def test_cancel_stops_before_download_and_retry_resumes(server: bytes) -> None:
    rs._cancel.set()
    rs._run(["fake"])  # worker sees the flag at package start
    assert rs.status()["state"] == "cancelled"
    assert WheelHandler.seen_ranges == []
    # install() clears the flag: retry continues normally
    rs.install(["fake"])
    assert wait_for_terminal()["state"] == "ready"
