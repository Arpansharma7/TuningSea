"""Entry: python -m ts_backend. Binds 127.0.0.1 only. Emits TS_READY after listen."""

from __future__ import annotations

import os
import socket
import sys

import uvicorn

from .app import create_app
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

    requested = int(os.environ.get("TS_PORT", "0"))
    port = requested or _free_port()

    try:
        app = create_app(port=port)
    except Exception as exc:  # noqa: BLE001 - one-line fatal to the launcher; details in local logs
        logger.exception("backend init failed")
        print(f"TS_FATAL backend init failed: {exc}", flush=True)
        sys.exit(2)

    async def _announce() -> None:
        print(f"TS_READY {port}", flush=True)
        logger.info("backend ready", extra={"extra": {"port": port}})

    app.router.add_event_handler("startup", _announce)

    config = uvicorn.Config(app, host=HOST, port=port, log_level="warning", access_log=False, lifespan="on")
    uvicorn.Server(config).run()


if __name__ == "__main__":
    main()
