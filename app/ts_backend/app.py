"""FastAPI app factory for ts_backend. 127.0.0.1 only; token + Host/Origin."""

from __future__ import annotations

import os
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .observability.logging import get_logger
from .security.auth import (
    UNAUTHENTICATED_PATHS,
    host_ok,
    launch_token,
    origin_ok,
    token_ok,
)
from .storage.db import initialize
from .system.health import APP_VERSION, health

logger = get_logger("ts_backend")


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message}})


def create_app(port: int) -> FastAPI:
    # Storage comes up with the API (DESIGN §4: schema added per slice; slice 1 =
    # App/settings + HardwareSnapshot). Failure to init aborts boot (no silent skip).
    initialize(app_version=APP_VERSION)
    app = FastAPI(title="TuningSea backend", version=APP_VERSION, docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def security_middleware(request: Request, call_next):  # type: ignore[no-untyped-def]
        # Host check (localhost only; correct port).
        if not host_ok(request.headers.get("host"), port):
            return _error(400, "bad_host", "Host header not allowed.")
        # Origin / Referer check (no cross-origin; reject null/file://).
        if not origin_ok(request.headers.get("origin"), request.headers.get("referer")):
            return _error(403, "bad_origin", "Origin not allowed.")
        # Per-launch token (not required only for health; still localhost-only).
        path = request.url.path
        if path not in UNAUTHENTICATED_PATHS:
            auth = request.headers.get("authorization")
            if not token_ok(auth, launch_token()):
                return _error(401, "unauthorized", "Missing or invalid token.")
        try:
            return await call_next(request)
        except Exception:  # noqa: BLE001 - never leak stack traces
            logger.exception("unhandled error", extra={"extra": {"path": path}})
            return _error(500, "internal_error", "Something went wrong. Details are in local logs.")

    @app.get("/v1/system/health")
    async def get_health() -> dict[str, Any]:
        return health()

    @app.post("/v1/system/shutdown")
    async def shutdown() -> dict[str, Any]:
        # Electron main owns process lifecycle; this signals readiness to stop.
        # Actual process exit is performed by the caller killing the tree; we also
        # request uvicorn to exit via env flag handled in __main__.
        os.environ["TS_SHUTDOWN_REQUESTED"] = "1"
        logger.info("shutdown requested", extra={"extra": {}})
        return {"status": "shutting_down"}

    return app
