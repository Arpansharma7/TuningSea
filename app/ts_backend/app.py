"""FastAPI app factory for ts_backend. 127.0.0.1 only; token + Host/Origin."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool

from .datasets.analysis import analyze_dataset, delete_dataset, list_datasets
from .datasets.import_data import DatasetImportError, import_file
from .evaluation.compare import EvaluationError, ask_question, chat_with_run, list_scores, reconcile_scores, score_split
from .exports.service import (
    ExportError,
    cancel_export,
    library_items,
    list_exports,
    reconcile_exports,
    start_export,
)
from .exports.service import ensure_worker as ensure_export_worker
from .history.diagnostics import DiagnosticsError, build_diagnostics_bundle
from .history.service import HistoryError, projects_summary, run_detail, run_history
from .models.catalog import get_model, public_models, recommend
from .models.download import cancel as cancel_model_download
from .models.download import set_hf_token
from .models.download import start_download as start_model_download
from .models.download import status as model_download_status
from .observability.logging import get_logger
from .projects.service import (
    ProjectError,
    apply_imported_dataset,
    create_project,
    delete_project,
    list_projects,
    project_detail,
    rename_project,
    set_archived,
    set_dataset_stem,
)
from .security.auth import (
    UNAUTHENTICATED_PATHS,
    host_ok,
    launch_token,
    origin_ok,
    token_ok,
)
from .storage.db import apply_cache_env, initialize
from .system.hardware import collect_hardware, save_snapshot
from .system.health import APP_VERSION, health
from .system.machine_sense import run_preflight
from .system.runtime_setup import cancel as cancel_runtime
from .system.runtime_setup import ensure_runtime_path
from .system.runtime_setup import install as install_runtime
from .system.runtime_setup import status as runtime_status
from .system.settings import get_settings, update_settings
from .system.storage_ops import (
    StorageError,
    delete_export,
    delete_model,
    delete_old_backups,
    delete_run,
    disk_check,
    overview,
    set_location,
)
from .training.jobs import (
    JobError,
    detailed_job,
    list_jobs,
    request_stop,
    resume_job,
    start_job,
    terminate_current_for_shutdown,
    training_estimate,
)
from .training.jobs import reconcile as reconcile_jobs
from .training.presets import GOAL_PRESETS

logger = get_logger("ts_backend")


def _error(
    status: int,
    code: str,
    message: str,
    blockers: list[dict[str, str]] | None = None,
) -> JSONResponse:
    error: dict[str, Any] = {"code": code, "message": message}
    if blockers:
        error["blockers"] = blockers
    return JSONResponse(status_code=status, content={"ok": False, "error": error})


def _rebuild(response: Response, status: int, payload: dict[str, Any]) -> JSONResponse:
    """Same response, new body: headers preserved (content-length recomputed)."""
    headers = {k: v for k, v in response.headers.items() if k.lower() != "content-length"}
    return JSONResponse(status_code=status, content=payload, headers=headers, background=response.background)


async def _enforce_envelope(response: Response) -> Response:
    """Response-shape check (Phase 4b): every JSON body is an object that
    carries `ok`; failures carry a plain-language `error.message`.

    This is the backend's side of the contract the renderer's chokepoint
    relies on (see app/response_envelope.cjs). A handler that returns a
    scalar, `null` or a bare `{"detail": ...}` is repaired here and logged -
    never passed on to a screen that would dereference a missing shape.
    """
    if not response.headers.get("content-type", "").startswith("application/json"):
        # An empty 2xx with no JSON content type is treated as an empty
        # success (e.g. 204) so both nets agree (envelope decision table).
        if 200 <= response.status_code < 300:
            body = getattr(response, "body", None) or b""
            if not body.strip():
                return response
        return response
    # call_next yields a streaming response; drain it once (an exhausted
    # iterator must not be handed back, so a streamed response is rebuilt).
    streamed = False
    body = getattr(response, "body", None) or b""
    body_iterator = getattr(response, "body_iterator", None)
    if not body and body_iterator is not None:
        streamed = True
        chunks: list[bytes] = []
        async for chunk in body_iterator:
            chunks.append(chunk)
        body = b"".join(chunks)
    status = response.status_code
    is_empty = not body.strip()
    parse_failed = False
    try:
        original: Any = None if is_empty else json.loads(body)
    except ValueError:
        original = None
        parse_failed = True
    payload = original
    if isinstance(payload, dict):
        if status >= 400:
            error = payload.get("error")
            if not (isinstance(error, dict) and isinstance(error.get("message"), str)):
                logger.warning("error response without an envelope", extra={"extra": {"status": status}})
                payload = {
                    "ok": False,
                    "error": {"code": "request_failed", "message": "The request could not be completed."},
                }
            elif payload.get("ok") is not False or set(payload) - {"ok", "error"}:
                # A failure body is exactly {ok, error}: stray top-level
                # fields (FastAPI's detail, ...) are dropped here the same
                # way the main-process chokepoint drops them.
                payload = {"ok": False, "error": error}
        elif payload.get("ok") is False:
            # A success status carrying a failure flag is a producer bug:
            # the same fault the main-process chokepoint downgrades, so
            # both nets agree on the repair.
            logger.warning("success status with failure body", extra={"extra": {"status": status}})
            status = 500
            payload = {
                "ok": False,
                "error": {"code": "bad_response", "message": "The local service returned an unreadable response."},
            }
        elif payload.get("ok") is not True:
            payload = {**payload, "ok": True}
    else:
        # Empty/whitespace 2xx (incl. 204) -> {ok:true} (decision table).
        if 200 <= status < 300 and is_empty and not parse_failed:
            payload = {"ok": True}
        else:
            logger.warning("non-object JSON response", extra={"extra": {"status": status}})
            status = status if status >= 400 else 500
            payload = {
                "ok": False,
                "error": {"code": "bad_response", "message": "The local service returned an unreadable response."},
            }
    if not streamed and payload == original and status == response.status_code:
        return response
    return _rebuild(response, status, payload)


async def _json_object(request: Request) -> dict[str, Any] | JSONResponse:
    """Parse a required JSON-object body, or the standard 400 envelope."""
    try:
        payload = await request.json()
    except ValueError:  # malformed JSON, not a crash
        payload = None
    if not isinstance(payload, dict):
        return _error(400, "bad_json", "Request body must be a JSON object.")
    return payload


def _payload_int(payload: dict[str, Any], key: str) -> int | None:
    """Strict integer body field (JSON true must not masquerade as id 1)."""
    value = payload.get(key)
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def _query_id(raw: str) -> int | None:
    if not raw or not raw.isascii() or not raw.isdigit():
        return None
    return int(raw)


async def _exit_after_response(on_shutdown: Callable[[], None]) -> None:
    # Let the shutdown response flush before asking the server to exit.
    await asyncio.sleep(0.05)
    on_shutdown()


def create_app(
    port: int,
    on_shutdown: Callable[[], None] | None = None,
    lifespan: Callable[[FastAPI], AbstractAsyncContextManager[None]] | None = None,
) -> FastAPI:
    # Storage comes up with the API (DESIGN §4: schema added per slice; slice 1 =
    # App/settings + HardwareSnapshot). Failure to init aborts boot (no silent skip).
    apply_cache_env()  # HF/torch caches follow the chosen data root, not C: defaults
    initialize(app_version=APP_VERSION)
    ensure_runtime_path()  # downloaded runtime from a previous launch, if any
    reconcile_jobs()  # runs left "running" by a closed app become interrupted
    reconcile_scores()  # scoring claims left "running" become failed (retryable)
    reconcile_exports()  # in-flight exports become failed; queued exports resume below
    ensure_export_worker()
    app = FastAPI(
        title="TuningSea backend",
        version=APP_VERSION,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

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
            return await _enforce_envelope(await call_next(request))
        except Exception:  # noqa: BLE001 - never leak stack traces
            logger.exception("unhandled error", extra={"extra": {"path": path}})
            return _error(500, "internal_error", "Something went wrong. Details are in local logs.")

    @app.get("/v1/system/health")
    async def get_health() -> dict[str, Any]:
        return health()

    # Sync handlers: FastAPI runs them in a threadpool, so the blocking
    # measurement work (nvidia-smi subprocess, socket probe, SQLite) never
    # stalls the event loop (health checks stay responsive during a scan).

    @app.get("/v1/system/hardware")
    def get_hardware() -> dict[str, Any]:
        # Real detection + append-only snapshot of this check (DESIGN §3.1/§4).
        payload = collect_hardware()
        save_snapshot(payload)
        return payload

    @app.get("/v1/system/preflight")
    def get_preflight() -> dict[str, Any]:
        # "Check readiness now": a fresh measurement, then hardware-only checks.
        payload = collect_hardware()
        save_snapshot(payload)
        return run_preflight(payload)

    @app.get("/v1/system/settings")
    def read_settings() -> dict[str, Any]:
        return get_settings()

    # response_model=None: returns either settings or the JSON error envelope (union
    # of dict + JSONResponse isn't a Pydantic field; FastAPI's own hint says to do this).
    @app.put("/v1/system/settings", response_model=None)
    async def write_settings(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return update_settings(payload)
        except ValueError as exc:
            # Validation failure with the standard error envelope (DESIGN §5).
            return _error(422, "invalid_settings", str(exc))

    # Storage screen (Settings): per-category sizes, disk-space check for a
    # candidate location, choose/move the data folder, guarded deletes.
    def _storage_error(exc: StorageError) -> JSONResponse:
        status = {
            "invalid_path": 422,
            "model_not_found": 404,
            "run_not_found": 404,
            "export_not_found": 404,
            "corrupt_run": 422,
            "corrupt_export": 422,
            "corrupt_model": 422,
            "move_failed": 500,
            "move_verify_failed": 500,
            "migration_running": 409,
            "backup_delete_failed": 500,
        }.get(exc.code, 409)
        return _error(status, exc.code, exc.message)

    @app.get("/v1/system/storage")
    def read_storage() -> dict[str, Any]:
        return overview()

    @app.post("/v1/system/storage/disk-check", response_model=None)
    async def check_storage_disk(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return disk_check(payload.get("path"))
        except StorageError as exc:
            return _storage_error(exc)

    @app.post("/v1/system/storage/location", response_model=None)
    async def choose_storage_location(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return await run_in_threadpool(set_location, payload.get("path"))
        except StorageError as exc:
            return _storage_error(exc)

    @app.post("/v1/system/storage/delete-model", response_model=None)
    async def delete_model_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return delete_model(payload.get("repo_id"))
        except StorageError as exc:
            return _storage_error(exc)

    @app.post("/v1/system/storage/delete-run", response_model=None)
    async def delete_run_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return await run_in_threadpool(delete_run, _payload_int(payload, "run_id"))
        except StorageError as exc:
            return _storage_error(exc)

    @app.post("/v1/system/storage/delete-export", response_model=None)
    async def delete_export_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return await run_in_threadpool(delete_export, _payload_int(payload, "export_id"))
        except StorageError as exc:
            return _storage_error(exc)

    @app.post("/v1/system/storage/delete-old-backups", response_model=None)
    async def delete_old_backups_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return delete_old_backups()
        except StorageError as exc:
            return _storage_error(exc)

    # Main-only live HF token update: Electron main pushes a newly saved token
    # here so the already-running backend can use it without a restart. This
    # route is deliberately NOT in main's IPC_ROUTES and has no preload helper.
    @app.post("/v1/system/hf-token", response_model=None)
    async def write_hf_token(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        token = payload.get("token")
        if not isinstance(token, str) or not token.strip() or len(token) > 4096:
            return _error(422, "invalid_token", "Paste a Hugging Face token, then try again.")
        set_hf_token(token)
        return {"saved": True, "has_token": True}

    @app.get("/v1/system/runtime")
    def read_runtime() -> dict[str, Any]:
        # Packaging spike: heavy first-run downloads (torch, bitsandbytes).
        return runtime_status()

    @app.post("/v1/system/runtime/install", response_model=None)
    async def start_runtime_install(request: Request) -> dict[str, Any] | JSONResponse:
        try:
            payload = await request.json()
        except ValueError:  # optional body
            payload = {}
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            return _error(400, "bad_json", "Request body must be a JSON object.")
        names = payload.get("packages")
        if names is not None and (not isinstance(names, list) or not all(isinstance(n, str) for n in names)):
            return _error(422, "invalid_packages", "packages must be a list of package names.")
        try:
            return install_runtime(names)
        except ValueError as exc:
            return _error(422, "invalid_packages", str(exc))

    @app.post("/v1/system/runtime/cancel")
    def stop_runtime_install() -> dict[str, Any]:
        # Stops an in-flight download; the partial file is kept for resume.
        return cancel_runtime()

    def _with_project_binding(result: dict[str, Any]) -> dict[str, Any]:
        """Bind the imported dataset to the active project (A1/A2).

        Auto-creates a project when none is active, sets an empty project's
        dataset, and reports a conflict (changing nothing) when the active
        project already has results on a different dataset. A binding
        failure never fails the import itself — the files are already saved.
        """
        from pathlib import Path as _Path

        stem = _Path(str(result.get("output_path") or "")).stem
        if not stem:
            return result
        try:
            result["project_binding"] = apply_imported_dataset(stem)
        except Exception:  # noqa: BLE001 - import succeeded; binding is advisory here
            logger.warning("project binding after import failed", extra={"extra": {"stage": "import"}})
            result["project_binding"] = {"action": "error", "project": None, "conflict": None}
        return result

    @app.post("/v1/system/datasets/import", response_model=None)
    async def import_dataset(request: Request) -> dict[str, Any] | JSONResponse:
        # Parse async, run the file work in the threadpool so health checks
        # stay responsive during a large import.
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        path = payload.get("path")
        if not isinstance(path, str) or not path.strip():
            return _error(422, "invalid_path", "Choose a file first, then try again.")
        try:
            result = await run_in_threadpool(import_file, path)
            return _with_project_binding(result)
        except DatasetImportError as exc:
            return _error(422, exc.code, exc.message)

    @app.get("/v1/system/datasets")
    def saved_datasets() -> dict[str, Any]:
        # Saved-datasets registry (R-027): the Data screen lists real files.
        return {"datasets": list_datasets()}

    @app.post("/v1/system/datasets/stats", response_model=None)
    async def dataset_stats(request: Request) -> dict[str, Any] | JSONResponse:
        # One dataset measured in the threadpool (file reading is blocking).
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        stem = payload.get("stem")
        if not isinstance(stem, str) or not stem.strip():
            return _error(422, "invalid_stem", "Choose a dataset first, then try again.")
        try:
            return await run_in_threadpool(analyze_dataset, stem)
        except DatasetImportError as exc:
            return _error(422, exc.code, exc.message)

    @app.post("/v1/system/datasets/delete", response_model=None)
    async def delete_dataset_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        stem = payload.get("stem")
        if not isinstance(stem, str) or not stem.strip():
            return _error(422, "invalid_stem", "Choose a dataset first, then try again.")
        try:
            return await run_in_threadpool(delete_dataset, stem)
        except DatasetImportError as exc:
            status = 404 if exc.code == "not_found" else 422
            return _error(status, exc.code, exc.message)

    @app.get("/v1/system/models")
    def list_models() -> dict[str, Any]:
        return {"models": public_models()}

    @app.post("/v1/system/models/recommend", response_model=None)
    async def recommend_model(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        vram = payload.get("vram_gb")
        tier = payload.get("tier")
        if vram is not None and (not isinstance(vram, (int, float)) or isinstance(vram, bool)):
            return _error(422, "invalid_vram", "vram_gb must be a number or null.")
        result = recommend(float(vram) if vram is not None else None, tier if isinstance(tier, str) else None)
        return {**result, "goal_presets": GOAL_PRESETS}

    @app.post("/v1/system/models/download", response_model=None)
    async def download_model(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        repo_id = payload.get("repo_id")
        if not isinstance(repo_id, str) or get_model(repo_id) is None:
            return _error(422, "unknown_model", "That model is not in the approved list.")
        quantization = payload.get("quantization") or "4bit"
        if quantization not in {"4bit", "8bit", "none"}:
            return _error(422, "invalid_quantization", "Quantization must be 4bit, 8bit, or none.")
        return await run_in_threadpool(start_model_download, repo_id, quantization)

    @app.get("/v1/system/models/download")
    def read_model_download() -> dict[str, Any]:
        return model_download_status()

    @app.post("/v1/system/models/download/cancel")
    def stop_model_download() -> dict[str, Any]:
        return cancel_model_download()

    @app.post("/v1/system/training/start", response_model=None)
    async def start_training(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return await run_in_threadpool(start_job, payload)
        except JobError as exc:
            return _error(422, exc.code, exc.message, exc.blockers)

    @app.post("/v1/system/training/estimate", response_model=None)
    async def estimate_training(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return training_estimate(
                payload.get("repo_id"),
                payload.get("dataset_stem"),
                payload.get("tier") or "low",
                payload.get("overrides"),
                payload.get("sample_rows"),
            )
        except JobError as exc:
            return _error(422, exc.code, exc.message, exc.blockers)

    @app.get("/v1/system/training/jobs", response_model=None)
    def read_jobs(project_id: str = "") -> dict[str, Any] | JSONResponse:
        if not project_id:
            return {"jobs": list_jobs()}
        parsed = _query_id(project_id)
        if parsed is None:
            return _error(400, "invalid_id", "Choose a project first, then try again.")
        try:
            return {"jobs": list_jobs(project_id=parsed)}
        except JobError as exc:
            return _error(404 if exc.code == "project_not_found" else 422, exc.code, exc.message, exc.blockers)

    @app.get("/v1/system/training/job", response_model=None)
    def read_job(id: str = "") -> dict[str, Any] | JSONResponse:
        job_id = _query_id(id)
        if job_id is None:
            return _error(400, "invalid_id", "Choose a training run first, then try again.")
        job = detailed_job(job_id)
        if job is None:
            return _error(404, "job_not_found", "We couldn't find that training run.")
        return job

    @app.post("/v1/system/training/stop", response_model=None)
    async def stop_training(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        job_id = _payload_int(payload, "job_id")
        if job_id is None:
            return _error(400, "bad_json", "Request body must include a numeric job_id.")
        try:
            return await run_in_threadpool(request_stop, job_id, bool(payload.get("pause")))
        except JobError as exc:
            return _error(404 if exc.code == "job_not_found" else 422, exc.code, exc.message, exc.blockers)

    @app.post("/v1/system/training/resume", response_model=None)
    async def resume_training(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        job_id = _payload_int(payload, "job_id")
        if job_id is None:
            return _error(400, "bad_json", "Request body must include a numeric job_id.")
        try:
            return await run_in_threadpool(resume_job, job_id)
        except JobError as exc:
            return _error(404 if exc.code == "job_not_found" else 422, exc.code, exc.message, exc.blockers)

    @app.post("/v1/system/evaluation/ask", response_model=None)
    async def evaluation_ask(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        run_id = _payload_int(payload, "run_id")
        if run_id is None:
            return _error(400, "bad_json", "Request body must include a numeric run_id.")
        prompt = payload.get("prompt")
        if not isinstance(prompt, str):
            return _error(422, "invalid_prompt", "Type a question first, then ask.")
        try:
            return await run_in_threadpool(ask_question, run_id, prompt)
        except EvaluationError as exc:
            return _error(404 if exc.code == "job_not_found" else 422, exc.code, exc.message)

    @app.post("/v1/system/evaluation/score", response_model=None)
    async def evaluation_score(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        run_id = _payload_int(payload, "run_id")
        if run_id is None:
            return _error(400, "bad_json", "Request body must include a numeric run_id.")
        try:
            return await run_in_threadpool(
                score_split, run_id, str(payload.get("split") or ""), str(payload.get("metric") or "similarity")
            )
        except EvaluationError as exc:
            return _error(404 if exc.code == "job_not_found" else 422, exc.code, exc.message)

    @app.post("/v1/system/evaluation/chat", response_model=None)
    async def evaluation_chat(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        run_id = _payload_int(payload, "run_id")
        if run_id is None:
            return _error(400, "bad_json", "Request body must include a numeric run_id.")
        prompt = payload.get("prompt")
        if not isinstance(prompt, str):
            return _error(422, "invalid_prompt", "Type a question first, then ask.")
        try:
            return await run_in_threadpool(chat_with_run, run_id, prompt)
        except EvaluationError as exc:
            return _error(404 if exc.code == "job_not_found" else 422, exc.code, exc.message)

    @app.get("/v1/system/evaluation/scores", response_model=None)
    def evaluation_scores(id: str = "") -> dict[str, Any] | JSONResponse:
        score_id = _query_id(id)
        if score_id is None:
            return _error(400, "invalid_id", "Choose a training run first, then try again.")
        try:
            return list_scores(score_id)
        except EvaluationError as exc:
            return _error(404 if exc.code == "job_not_found" else 422, exc.code, exc.message)

    @app.get("/v1/system/library", response_model=None)
    def read_library(project_id: str = "") -> dict[str, Any] | JSONResponse:
        if not project_id:
            return {"items": library_items()}
        parsed = _query_id(project_id)
        if parsed is None:
            return _error(400, "invalid_id", "Choose a project first, then try again.")
        try:
            return {"items": library_items(project_id=parsed)}
        except ExportError as exc:
            return _error(404 if exc.code == "project_not_found" else 422, exc.code, exc.message, exc.blockers)

    @app.post("/v1/system/exports/start", response_model=None)
    async def start_export_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return await run_in_threadpool(
                start_export,
                _payload_int(payload, "run_id"),
                payload.get("kind"),
                payload.get("idempotency_key"),
            )
        except ExportError as exc:
            status = 404 if exc.code in {"job_not_found", "export_not_found"} else 422
            return _error(status, exc.code, exc.message, exc.blockers)

    @app.get("/v1/system/exports", response_model=None)
    def read_exports(run_id: str = "") -> dict[str, Any] | JSONResponse:
        if run_id == "":
            return {"exports": list_exports()}
        parsed = _query_id(run_id)
        if parsed is None:
            return _error(400, "invalid_id", "Choose a training run first, then try again.")
        return {"exports": list_exports(parsed)}

    @app.post("/v1/system/exports/cancel", response_model=None)
    async def cancel_export_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        export_id = _payload_int(payload, "export_id")
        if export_id is None:
            return _error(400, "bad_json", "Request body must include a numeric export_id.")
        try:
            return await run_in_threadpool(cancel_export, export_id)
        except ExportError as exc:
            status = 404 if exc.code == "export_not_found" else 422
            return _error(status, exc.code, exc.message, exc.blockers)

    @app.get("/v1/system/history/runs", response_model=None)
    def read_history_runs(
        limit: str = "50",
        offset: str = "0",
        status: str = "",
        tier: str = "",
        repo_id: str = "",
        dataset_stem: str = "",
        query: str = "",
        project_id: str = "",
    ) -> dict[str, Any] | JSONResponse:
        parsed_limit = _query_id(limit)
        parsed_offset = _query_id(offset)
        if parsed_limit is None or parsed_offset is None:
            return _error(400, "invalid_id", "Those history filters are invalid. Try again.")
        parsed_project = _query_id(project_id) if project_id else None
        if project_id and parsed_project is None:
            return _error(400, "invalid_id", "Those history filters are invalid. Try again.")
        try:
            return run_history(
                limit=parsed_limit,
                offset=parsed_offset,
                status=status or None,
                tier=tier or None,
                repo_id=repo_id or None,
                dataset_stem=dataset_stem or None,
                query=query or None,
                project_id=parsed_project,
            )
        except HistoryError as exc:
            return _error(422, exc.code, exc.message, exc.blockers)

    @app.get("/v1/system/history/runs/item", response_model=None)
    def read_history_run(id: str = "") -> dict[str, Any] | JSONResponse:
        parsed = _query_id(id)
        if parsed is None:
            return _error(400, "invalid_id", "Choose a training run first, then try again.")
        try:
            return run_detail(parsed)
        except HistoryError as exc:
            return _error(404 if exc.code == "job_not_found" else 422, exc.code, exc.message, exc.blockers)

    @app.get("/v1/system/history/projects", response_model=None)
    def read_history_projects() -> dict[str, Any]:
        return {"projects": projects_summary()}

    # Real projects (schema v5): list/create/get/rename/archive/delete.
    def _project_error(exc: ProjectError) -> JSONResponse:
        status = {
            "project_not_found": 404,
            "name_taken": 409,
            "project_active": 409,
            "project_archived": 409,
        }.get(exc.code, 422)
        return _error(status, exc.code, exc.message)

    @app.get("/v1/system/projects", response_model=None)
    def read_projects(archived: str = "0") -> dict[str, Any] | JSONResponse:
        if archived not in {"0", "1", "all"}:
            return _error(422, "invalid_filter", "Those project filters are invalid. Try again.")
        try:
            return list_projects(archived=archived)
        except ProjectError as exc:
            return _project_error(exc)

    @app.post("/v1/system/projects", response_model=None)
    async def create_project_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return create_project(payload.get("name"), payload.get("goal") or "", payload.get("dataset_stem"))
        except ProjectError as exc:
            return _project_error(exc)

    @app.get("/v1/system/projects/item", response_model=None)
    def read_project_item(id: str = "") -> dict[str, Any] | JSONResponse:
        parsed = _query_id(id)
        if parsed is None:
            return _error(400, "invalid_id", "Choose a project first, then try again.")
        try:
            return project_detail(parsed)
        except ProjectError as exc:
            return _project_error(exc)

    @app.post("/v1/system/projects/rename", response_model=None)
    async def rename_project_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return rename_project(_payload_int(payload, "id"), payload.get("name"))
        except ProjectError as exc:
            return _project_error(exc)

    @app.post("/v1/system/projects/archive", response_model=None)
    async def archive_project_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return set_archived(_payload_int(payload, "id"), payload.get("archived"))
        except ProjectError as exc:
            return _project_error(exc)

    @app.post("/v1/system/projects/set-dataset", response_model=None)
    async def set_project_dataset_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return set_dataset_stem(_payload_int(payload, "id"), payload.get("dataset_stem"))
        except ProjectError as exc:
            return _project_error(exc)

    @app.post("/v1/system/projects/delete", response_model=None)
    async def delete_project_route(request: Request) -> dict[str, Any] | JSONResponse:
        payload = await _json_object(request)
        if isinstance(payload, JSONResponse):
            return payload
        try:
            return await run_in_threadpool(
                delete_project, _payload_int(payload, "id"), payload.get("mode")
            )
        except ProjectError as exc:
            return _project_error(exc)

    @app.post("/v1/system/diagnostics", response_model=None)
    def save_diagnostics() -> dict[str, Any] | JSONResponse:
        try:
            return build_diagnostics_bundle()
        except DiagnosticsError as exc:
            return _error(500, exc.code, exc.message)

    @app.post("/v1/system/shutdown")
    async def shutdown() -> dict[str, Any]:
        # Electron main owns process lifecycle and tree-kills as a fallback;
        # this asks the server itself to exit gracefully (see __main__).
        # Shutdown segment only: kill any tracked training subprocess first
        # so it is not orphaned until the next boot's reconcile.
        logger.info("shutdown requested", extra={"extra": {}})
        try:
            await run_in_threadpool(terminate_current_for_shutdown)
        except Exception:  # noqa: BLE001 - shutdown must proceed regardless
            logger.exception("training termination during shutdown failed", extra={"extra": {}})
        try:
            from .evaluation.compare import release_inference_worker

            await run_in_threadpool(release_inference_worker)
        except Exception:  # noqa: BLE001 - shutdown must proceed regardless
            logger.exception("inference worker release during shutdown failed", extra={"extra": {}})
        if on_shutdown is not None:
            asyncio.get_running_loop().create_task(_exit_after_response(on_shutdown))
        return {"status": "shutting_down"}

    return app
