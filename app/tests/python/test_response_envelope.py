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


def test_failure_body_carries_only_ok_and_error() -> None:
    # A failure with stray top-level fields (FastAPI's detail, debug keys)
    # is rebuilt to exactly {ok, error} - the same shape the main-process
    # chokepoint produces, so neither net can leak internals.
    original = JSONResponse(
        status_code=404,
        content={"detail": "no such run", "error": {"code": "x", "message": "Gone."}, "debug": "trace"},
    )
    enforced = enforce(original)
    payload = payload_of(enforced)
    assert set(payload) == {"ok", "error"}
    assert payload["ok"] is False
    assert payload["error"] == {"code": "x", "message": "Gone."}


def test_success_status_with_failure_body_is_a_fault() -> None:
    # 200 + ok:false is a contradiction; both nets repair it to a 500
    # failure instead of disagreeing about what the body means.
    original = JSONResponse(status_code=200, content={"ok": False, "error": {"message": "nope"}})
    enforced = enforce(original)
    assert enforced.status_code == 500
    payload = payload_of(enforced)
    assert payload["ok"] is False
    assert payload["error"]["message"]


def test_fuzz_enforce_envelope_keeps_the_contract() -> None:
    import random

    rng = random.Random(20261221)
    statuses = [200, 201, 204, 301, 400, 401, 403, 404, 413, 422, 429, 500, 502, 503, 504, 599]
    fixed = [
        b"", b"null", b"true", b"42", b'"str"', b"[]", b"[1,2]", b"{}",
        b'{"ok":true}', b'{"ok":false}', b'{"error":{}}',
        b'{"error":{"message":"m"}}', b'{"detail":"x"}', b'{"detail":[1,2]}',
        b'{"ok":false,"error":{"message":"m","code":"c"},"detail":"leak"}',
        b'{"ok":true,"projects":[]}', b"<html>proxy</html>", b"not json",
        b'{"ok":false,"error":{"message":"m","blockers":[{"a":"b"}]}}',
        "unicode \u2713 \U0001f600".encode(), b'{"ok": ', b"{}{}",
        b'{"ok":true,"error":{"message":"m"}}',
    ]
    for i in range(400):
        status = rng.choice(statuses)
        if rng.random() < 0.3:
            body = bytes(rng.randrange(256) for _ in range(rng.randrange(0, 40)))
        else:
            body = rng.choice(fixed)
        out = enforce(Response(content=body, media_type="application/json", status_code=status))
        payload = payload_of(out)
        assert isinstance(payload.get("ok"), bool), f"case {i}: ok is a boolean"
        if out.status_code < 400:
            assert payload["ok"] is True, f"case {i}: success status carries ok:true"
        if payload["ok"] is False:
            error = payload["error"]
            assert isinstance(error, dict), f"case {i}: failure has an error object"
            assert isinstance(error.get("message"), str) and error["message"], f"case {i}: readable message"
            assert set(payload) <= {"ok", "error"}, f"case {i}: failure carries only ok+error, got {set(payload)}"

def test_sse_stream_is_not_buffered_or_rewritten() -> None:
    # Streaming/SSE endpoints must not be drained by the envelope (would
    # buffer forever / spike memory). Non-JSON content-types are exempt.
    from starlette.responses import StreamingResponse

    chunks = [b"event: ping\n", b"data: {}\n\n"]

    async def gen():
        for c in chunks:
            yield c

    original = StreamingResponse(gen(), media_type="text/event-stream")
    out = enforce(original)
    assert out is original, "SSE stream must pass through untouched (not buffered)"

    async def collect(resp):
        got = []
        async for part in resp.body_iterator:
            got.append(part)
        return got

    out2 = enforce(StreamingResponse(gen(), media_type="text/event-stream"))
    assert asyncio.run(collect(out2)) == chunks


def test_octet_stream_download_is_not_buffered() -> None:
    # A large binary/zip download must not be buffered into memory/JSON.
    from starlette.responses import StreamingResponse

    payload = b"x" * (2 * 1024 * 1024)  # 2MB

    async def gen():
        yield payload

    original = StreamingResponse(gen(), media_type="application/octet-stream")
    out = enforce(original)
    assert out is original
