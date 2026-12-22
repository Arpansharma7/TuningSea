from __future__ import annotations

from fastapi import FastAPI
from fastapi.responses import Response
from fastapi.testclient import TestClient

from ts_backend.app import _enforce_envelope


def _make_app(body, status_code=200, content_type="application/json"):
    app = FastAPI()

    @app.middleware("http")
    async def envelope(request, call_next):
        resp = await call_next(request)
        return await _enforce_envelope(resp)

    @app.get("/t")
    def t():
        if content_type is None:
            return Response(content=body, status_code=status_code)
        return Response(content=body, status_code=status_code, media_type=content_type)

    return app


def _run(status, body, content_type="application/json"):
    app = _make_app(body, status_code=status, content_type=content_type)
    client = TestClient(app, raise_server_exceptions=False)
    r = client.get("/t")
    # when non-json content-type, middleware may pass through; normalize expectation
    try:
        data = r.json()
    except Exception:
        data = None
    return r.status_code, data


def test_CTL_ENV_PY_decision_table_matches_js():
    # Mirror of CTL-ENV-14 (app/tests/response_envelope.test.cjs)
    cases = [
        # Empty/whitespace 2xx (incl. 204) -> {ok:true}
        (200, b"", 200, True, {"ok": True}),
        (204, b"", 204, True, {"ok": True}),
        (200, b"   \n ", 200, True, {"ok": True}),
        (201, b"\t", 201, True, {"ok": True}),
        # 2xx JSON object with ok:true -> pass through
        (200, b'{"ok":true,"x":1}', 200, True, None),
        # 2xx JSON object missing ok -> repair to ok:true
        (200, b'{"projects":[]}', 200, True, None),
        (201, b'{"id":"abc"}', 201, True, None),
        # 2xx JSON object with ok:false -> 500 bad_response
        (200, b'{"ok":false,"error":{"message":"m"}}', 500, False, None),
        # 2xx JSON non-object -> 500 bad_response
        (200, b"null", 500, False, None),
        (200, b"[1,2]", 500, False, None),
        (200, b'"hi"', 500, False, None),
        (200, b"42", 500, False, None),
        # 2xx unparseable non-empty -> 500 bad_response
        (200, b"<html>oops</html>", 500, False, None),
        (200, b"{broken", 500, False, None),
        # 4xx JSON object with error.message -> preserved
        (422, b'{"ok":false,"error":{"code":"x","message":"Nope"}}', 422, False, None),
        # 4xx FastAPI detail shape -> normalized
        (404, b'{"detail":"missing"}', 404, False, None),
        # 4xx unparseable/empty -> normalized fallback
        (500, b"not json", 500, False, None),
        (503, b"", 503, False, None),
    ]
    for status, body, expect_status, expect_ok, expect_data in cases:
        got_status, data = _run(status, body)
        assert got_status == expect_status, (status, body, got_status)
        assert isinstance(data, dict), (status, body, data)
        assert data.get("ok") is expect_ok, (status, body, data)
        if expect_data is not None:
            assert data == expect_data, (status, body, data)
        if expect_ok is False:
            assert isinstance(data.get("error", {}).get("message"), str)
            assert data["error"]["message"]
        if status == 200 and body == b'{"ok":false,"error":{"message":"m"}}':
            assert data["error"]["code"] == "bad_response"
        if status == 422 and body.startswith(b'{"ok":false,"error":{"code":"x"'):
            assert data["error"]["code"] == "x"
