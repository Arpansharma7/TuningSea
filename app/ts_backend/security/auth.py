"""Per-launch token + Host/Origin checks. Defense in depth on 127.0.0.1."""

from __future__ import annotations

import hmac
import os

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
    # If a port is present it must match our bound port.
    h = host_header.strip()
    if ":" in h and not h.startswith("["):
        port_str = h.rsplit(":", 1)[1]
        if port_str.isdigit() and int(port_str) != port:
            return False
    return True


def origin_ok(origin: str | None, referer: str | None) -> bool:
    # No cross-origin. Our renderer is file:// and sends no Origin to a local
    # server, and main (Node) sends none; reject any explicit cross-origin.
    if origin is None or origin == "":
        return True
    if origin.lower() in {"null", "file://"}:
        return False
    # Only allow our own localhost origins.
    o = origin.lower()
    if o.startswith("http://127.0.0.1") or o.startswith("http://localhost"):
        return True
    return False


def token_ok(header_value: str | None, expected: str) -> bool:
    if not expected:
        return False
    if not header_value:
        return False
    scheme, _, value = header_value.partition(" ")
    if scheme.lower() != "bearer":
        return False
    return hmac.compare_digest(value, expected)
