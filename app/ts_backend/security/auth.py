"""Per-launch token + Host/Origin checks. Defense in depth on 127.0.0.1."""

from __future__ import annotations

import hmac
import os
from urllib.parse import urlparse

ALLOWED_HOSTS = {"127.0.0.1", "localhost"}
UNAUTHENTICATED_PATHS = {"/v1/system/health"}


def launch_token() -> str:
    token = os.environ.get("TS_TOKEN", "")
    return token


def _split_host(host_header: str) -> str:
    host_header = host_header.strip()
    # Strip optional port; ignore IPv6 brackets for our localhost-only use.
    if host_header.startswith("["):
        end = host_header.find("]")
        return host_header[1:end] if end != -1 else host_header
    if host_header.count(":") == 1:
        return host_header.split(":", 1)[0]
    return host_header


def host_ok(host_header: str | None, port: int) -> bool:
    if not host_header:
        return False
    host = _split_host(host_header).lower()
    if host not in ALLOWED_HOSTS:
        return False
    # If a port is present it must be numeric and match our bound port.
    # (A non-numeric suffix such as "127.0.0.1:abc" is rejected, not skipped.)
    h = host_header.strip()
    if ":" in h and not h.startswith("["):
        port_str = h.rsplit(":", 1)[1]
        if not port_str.isdigit() or int(port_str) != port:
            return False
    return True


def _is_local_http_url(value: str) -> bool:
    """True only for http(s) URLs whose hostname is exactly a local host.

    Exact hostname matching (via urlparse) rejects look-alikes such as
    ``http://localhost.evil.com`` that a prefix check would let through.
    """
    try:
        parsed = urlparse(value)
    except ValueError:
        return False
    if parsed.scheme.lower() not in {"http", "https"}:
        return False
    return (parsed.hostname or "").lower() in ALLOWED_HOSTS


def origin_ok(origin: str | None, referer: str | None = None) -> bool:
    # No cross-origin. Our renderer is file:// and reaches the backend only
    # through Electron main's IPC proxy (which sends no Origin/Referer); any
    # explicit Origin or Referer must point at this machine's own http(s)
    # origin. Non-http(s) values ("null", "file://", ...) are rejected.
    for value in (origin, referer):
        if value is None or value == "":
            continue
        if not _is_local_http_url(value):
            return False
    return True


def token_ok(header_value: str | None, expected: str) -> bool:
    if not expected:
        return False
    if not header_value:
        return False
    scheme, _, value = header_value.partition(" ")
    if scheme.lower() != "bearer":
        return False
    return hmac.compare_digest(value, expected)
