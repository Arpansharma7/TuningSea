"""Project name rules: validation, sanitising, dedupe (pure, no DB access).

One rule set for user-typed names (create/rename) and for names derived from
dataset stems (migration backfill, auto-create on first Guided import):
trimmed length 1..60, no control characters and none of ``/ \\ < > : " | ? *``,
not ``.``/``..``, no trailing dot, not a Windows reserved device name.
Non-ASCII letters, spaces, digits, ``-``, ``_``, ``'``, ``(``, ``)`` and
interior dots are allowed. Uniqueness keys are NFC-normalised then casefolded."""

from __future__ import annotations

import re
import unicodedata

MAX_NAME_LENGTH = 60
_FORBIDDEN = frozenset('/\\<>:"|?*')
_RESERVED = frozenset(
    {"CON", "PRN", "AUX", "NUL"} | {f"COM{i}" for i in range(1, 10)} | {f"LPT{i}" for i in range(1, 10)}
)
_WHITESPACE_RE = re.compile(r"\s+")


def normalize_name_key(name: str) -> str:
    """Uniqueness key: NFC-normalise, then casefold (never locale-fold)."""
    return unicodedata.normalize("NFC", name).casefold()


def _is_reserved(name: str) -> bool:
    return name.split(".", 1)[0].upper() in _RESERVED


def validate_project_name(raw: object) -> tuple[str | None, str | None]:
    """Validate a user-typed name. Returns ``(display, None)`` or ``(None, message)``.

    The display value is trimmed and NFC-normalised; inner spacing is kept.
    """
    if not isinstance(raw, str):
        return None, "Give the project a name, then try again."
    display = unicodedata.normalize("NFC", raw.strip())
    if not display:
        return None, "Give the project a name, then try again."
    if len(display) > MAX_NAME_LENGTH:
        return None, f"Keep the name to {MAX_NAME_LENGTH} characters or fewer."
    if any(ord(char) < 32 or ord(char) == 127 for char in display):
        return None, "The name has characters that can't be used. Remove them and try again."
    if any(char in _FORBIDDEN for char in display):
        return None, "The name can't contain / \\ < > : \" | ? or *. Remove them and try again."
    if display in {".", ".."} or display.startswith("."):
        return None, "That name can't be used. Choose a different name."
    if display.endswith("."):
        return None, "The name can't end with a dot. Remove it and try again."
    if _is_reserved(display):
        return None, "That name is reserved by Windows. Choose a different name."
    return display, None


def sanitize_project_name(raw: object) -> str:
    """Deterministic safe name from arbitrary text (dataset stems, file names).

    Replaces unsafe characters, collapses whitespace, truncates to the name
    limit, and falls back to ``Project`` when nothing usable remains. The
    result always passes :func:`validate_project_name`.
    """
    if not isinstance(raw, str):
        raw = str(raw or "")
    text = unicodedata.normalize("NFC", raw)
    text = "".join("-" if (char in _FORBIDDEN or ord(char) < 32 or ord(char) == 127) else char for char in text)
    text = _WHITESPACE_RE.sub(" ", text).strip()
    text = text[:MAX_NAME_LENGTH].rstrip(" .-")
    text = text.lstrip(".")
    if not text or _is_reserved(text):
        return "Project"
    return text


def dedupe_project_name(base: str, taken_keys: set[str]) -> str:
    """Return ``base`` or ``base (2)``, ``base (3)`` … (≤60 chars) not in ``taken_keys``."""
    if normalize_name_key(base) not in taken_keys:
        return base
    counter = 2
    while True:
        suffix = f" ({counter})"
        candidate = base[: MAX_NAME_LENGTH - len(suffix)].rstrip(" .-") + suffix
        if normalize_name_key(candidate) not in taken_keys:
            return candidate
        counter += 1
