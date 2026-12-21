"""Response envelope contract (Phase 4b): one shape out of the backend.

Every JSON body the backend emits is an object carrying `ok`; failures
carry `error.message` in plain language. The renderer's chokepoint
(main.cjs) and every screen rely on this, so a handler that violates it is
normalized here rather than leaking a scalar/`detail` body to the UI.
"""

from __future__ import annotations

import asyncio
import json

from fastapi.responses import JSONResponse, Response

from ts_backend.app import _enforce_envelope, _error


def enforce(response: Response) -> Response:
    """The middleware path is async; drive it synchronously in tests."""
    return asyncio.run(_enforce_envelope(response))


def payload_of(response: Response) -> dict:
    body = getattr(response, "body", None)
    assert body is not None, "response must have a materialized body"
    parsed = json.loads(body)
    assert isinstance(parsed, dict), "envelope must be a JSON object, never a scalar"
    return parsed


def test_error_envelope_is_failure_shaped() -> None:
    response = _error(400, "bad_json", "Request body must be a JSON object.")
    payload = payload_of(response)
    assert payload["ok"] is False
    assert payload["error"]["code"] == "bad_json"
    assert payload["error"]["message"] == "Request body must be a JSON object."
    assert response.status_code == 400


def test_success_body_gains_the_ok_discriminator() -> None:
    original = JSONResponse(status_code=200, content={"projects": [], "active_project_id": None})
    enforced = enforce(original)
    assert enforced.status_code == 200
    assert payload_of(enforced) == {"ok": True, "projects": [], "active_project_id": None}


def test_already_canonical_success_is_passed_through_unchanged() -> None:
    original = JSONResponse(status_code=200, content={"ok": True, "status": "ok"})
    enforced = enforce(original)
    assert enforced is original


def test_error_body_without_the_envelope_is_normalized() -> None:
    # e.g. FastAPI's own {"detail": ...} shape must never reach a screen.
    original = JSONResponse(status_code=404, content={"detail": "no such run"})
    enforced = enforce(original)
    assert enforced.status_code == 404, "the HTTP status is preserved"
    payload = payload_of(enforced)
    assert payload["ok"] is False
    assert isinstance(payload["error"]["message"], str)
    assert payload["error"]["message"], "a failure always has a readable message"


def test_scalar_json_body_on_success_becomes_a_failure() -> None:
    original = JSONResponse(status_code=200, content='"not an object"')
    enforced = enforce(original)
    assert enforced.status_code == 500, "a 200 that carries no object is a server fault"
    payload = payload_of(enforced)
    assert payload["ok"] is False
    assert payload["error"]["message"]


def test_null_json_body_on_an_error_status_keeps_its_status() -> None:
    original = JSONResponse(status_code=503, content="null")
    enforced = enforce(original)
    assert enforced.status_code == 503
    payload = payload_of(enforced)
    assert payload["ok"] is False
    assert payload["error"]["message"]


def test_non_json_response_is_left_for_the_chokepoint_to_reject() -> None:
    original = Response(content="<html>proxy error</html>", media_type="text/html")
    assert enforce(original) is original


def test_enforced_response_keeps_headers_and_background() -> None:
    original = JSONResponse(
        status_code=200,
        content={"a": 1},
        headers={"x-thing": "kept"},
    )
    enforced = enforce(original)
    assert enforced.headers.get("x-thing") == "kept"
    assert enforced.headers.get("content-length") == str(len(enforced.body))
