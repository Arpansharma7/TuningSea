"""Suite-wide guard: no test may open the real app database.

Every test runs with TS_DATA_DIR pointed at its own temporary directory.
A test (or fixture) that sets TS_DATA_DIR outside that temp dir fails
immediately, and the resolved data dir is re-checked after the test — so
the whole suite passes on a machine with no existing app data and can
never touch the developer's real %LOCALAPPDATA%\\TuningSea database.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest


@pytest.fixture(autouse=True)
def _temp_data_dir_guard(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    override = os.environ.get("TS_DATA_DIR", "").strip()
    if override:
        resolved = Path(override).resolve()
        root = tmp_path.resolve()
        if resolved != root and root not in resolved.parents:
            pytest.fail(
                f"TS_DATA_DIR={override!r} is outside the test temp dir {tmp_path}; "
                "tests must not open a database outside a temp dir"
            )
    monkeypatch.setenv("TS_DATA_DIR", str(tmp_path))
    yield
    from ts_backend.storage.db import resolve_data_dir

    resolved_after = resolve_data_dir().resolve()
    root = tmp_path.resolve()
    assert resolved_after == root or root in resolved_after.parents, (
        f"test resolved data dir {resolved_after} is outside temp dir {root}"
    )
