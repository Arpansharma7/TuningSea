"""Entry: python -m ts_backend. Binds 127.0.0.1 only. Emits TS_READY after listen."""

from __future__ import annotations

import os
import socket
import sys
from contextlib import asynccontextmanager
from typing import Any

import uvicorn

from .observability.logging import configure_logging, get_logger

HOST = "127.0.0.1"


def _free_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind((HOST, 0))
    chosen = sock.getsockname()[1]
    sock.close()
    return chosen


def main() -> None:
    configure_logging()
    logger = get_logger("ts_backend")
    if not os.environ.get("TS_TOKEN", ""):
        print("TS_FATAL no TS_TOKEN provided", flush=True)
        sys.exit(2)

    try:
        requested = int(os.environ.get("TS_PORT", "0"))
    except ValueError:
        print(f"TS_FATAL TS_PORT is not a number: {os.environ.get('TS_PORT')!r}", flush=True)
        sys.exit(2)
    if not 0 <= requested <= 65535:
        print(f"TS_FATAL TS_PORT out of range: {requested}", flush=True)
        sys.exit(2)
    port = requested or _free_port()

    # The shutdown endpoint asks the server to exit; the holder is filled in
    # below once the server object exists (the callback fires only later).
    holder: dict[str, Any] = {}

    def _request_exit() -> None:
        server = holder.get("server")
        if server is not None:
            server.should_exit = True

    @asynccontextmanager
    async def lifespan(_app: Any):
        print(f"TS_READY {port}", flush=True)
        logger.info("backend ready", extra={"extra": {"port": port}})
        yield

    try:
        # Imported here (not at module top) so a corrupt runtime manifest or
        # other import-time failure surfaces as TS_FATAL, which Electron's
        # launcher understands, instead of a raw traceback restart loop.
        from .app import create_app

        app = create_app(port=port, on_shutdown=_request_exit, lifespan=lifespan)
    except Exception as exc:  # noqa: BLE001 - one-line fatal to the launcher; details in local logs
        logger.exception("backend init failed")
        print(f"TS_FATAL backend init failed: {exc}", flush=True)
        sys.exit(2)

    config = uvicorn.Config(app, host=HOST, port=port, log_level="warning", access_log=False, lifespan="on")
    server = uvicorn.Server(config)
    holder["server"] = server
    server.run()


if __name__ == "__main__":
    main()
