"""Security middleware helpers + health/storage version consistency.

The HTTP layer itself is covered end-to-end by tests/backend.test.cjs; these
unit tests pin the exact allow/deny edges of the pure helpers in
ts_backend.security.auth (the pre-existing JS suite cannot see them).
"""

from __future__ import annotations

import pytest

from ts_backend.security.auth import host_ok, origin_ok, token_ok
from ts_backend.storage.db import SCHEMA_VERSION as DB_SCHEMA_VERSION
from ts_backend.system.health import SCHEMA_VERSION as HEALTH_SCHEMA_VERSION
from ts_backend.system.health import health

PORT = 54321


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        (f"127.0.0.1:{PORT}", True),
        ("127.0.0.1", True),
        (f"localhost:{PORT}", True),
        ("localhost", True),
        (f"127.0.0.1:{PORT + 1}", False),
        ("127.0.0.1:abc", False),  # non-numeric port must not slip through
        ("127.0.0.1:", False),
        ("evil.example", False),
        (f"127.0.0.1.evil.example:{PORT}", False),
        ("[::1]:" + str(PORT), False),  # IPv6 loopback is not an allowed host here
        ("", False),
        (None, False),
    ],
)
def test_CTL_AUTH_02_host_ok(header: str | None, expected: bool) -> None:
    assert host_ok(header, PORT) is expected


@pytest.mark.parametrize(
    ("origin", "referer", "expected"),
    [
        (None, None, True),  # Electron main's proxy sends neither
        ("", "", True),
        ("http://127.0.0.1:54321", None, True),
        ("http://localhost:54321", None, True),
        ("https://localhost", None, True),
        (None, "http://127.0.0.1:54321/ui/index.html", True),
        ("http://evil.example", None, False),
        ("http://localhost.evil.example", None, False),  # prefix look-alike
        ("http://127.0.0.1.evil.example", None, False),
        ("http://localhost@evil.example", None, False),  # userinfo look-alike (host is evil.example)
        ("http://127.0.0.1:54321", "http://evil.example/page", False),  # good Origin, bad Referer
        ("null", None, False),
        ("file://", None, False),
        (None, "http://evil.example/page", False),  # cross-origin Referer alone
    ],
)
def test_CTL_AUTH_03_origin_ok(origin: str | None, referer: str | None, expected: bool) -> None:
    assert origin_ok(origin, referer) is expected


def test_CTL_AUTH_01_token_ok() -> None:
    assert token_ok("Bearer s3cret", "s3cret") is True
    assert token_ok("bearer s3cret", "s3cret") is True
    assert token_ok("Bearer wrong", "s3cret") is False
    assert token_ok("Basic s3cret", "s3cret") is False
    assert token_ok(None, "s3cret") is False
    assert token_ok("Bearer s3cret", "") is False  # fails closed with no expected token


def test_health_schema_version_is_the_storage_one() -> None:
    # One source of truth: health must report storage.db's SCHEMA_VERSION.
    assert HEALTH_SCHEMA_VERSION == DB_SCHEMA_VERSION
    assert health()["schema_version"] == DB_SCHEMA_VERSION
