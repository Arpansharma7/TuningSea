"""Structured JSON logging. Never log tokens or dataset contents."""

from __future__ import annotations

import json
import logging
import re
import sys
from typing import Any

_REDACT_KEYS = {
    "token",
    "authorization",
    "hf_hub_token",
    "hf_token",
    "secret",
    "password",
    "api_key",
    "ts_token",
}


def _redact(value: Any) -> Any:
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for key, val in value.items():
            out[key] = "***" if key.lower() in _REDACT_KEYS else _redact(val)
        return out
    if isinstance(value, list):
        return [_redact(v) for v in value]
    return value


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:  # noqa: A003
        payload: dict[str, Any] = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        extra = getattr(record, "extra", None)
        if isinstance(extra, dict):
            payload["data"] = _redact(extra)
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False)


def configure_logging(level: int = logging.INFO) -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.setLevel(level)
    # Quiet noisy servers; we still emit our own structured logs.
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)


def get_logger(name: str) -> logging.Logger:
    return logging.getLogger(name)

_EXCEPTION_LINE_RE = re.compile(
    r"^(?:[A-Za-z_][\w.]*?(?:Error|Exception|Interrupt|Timeout|Failure|KeyboardInterrupt))(?::\s*.*)?$"
)


def last_exception_line(text: str) -> str | None:
    """Last line of `text` that looks like a Python exception headline, or None.

    Used to surface the real failure reason (e.g. the final ``TypeError: …``
    of a traceback) instead of a generic crash message. Truncated to 300
    characters; callers pass the result through their log redaction.
    """
    if not text:
        return None
    for line in reversed(str(text).splitlines()):
        stripped = line.strip()
        if stripped and _EXCEPTION_LINE_RE.match(stripped):
            return stripped[:300]
    return None


def contains_traceback(text: str) -> bool:
    return "Traceback (most recent call last):" in (text or "")
