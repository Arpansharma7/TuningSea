"""Filesystem artifact helpers shared by training, evaluation, and exports.

An adapter artifact is the portable allowlist of files in a run output
directory (never checkpoints/optimizer state). Digests are computed over
sorted relative paths + per-file sha256 values, so a changed adapter or
exported directory is detectable without trusting file timestamps.
"""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

from .storage.db import resolve_data_dir
from .system.settings import get_settings

ADAPTER_REQUIRED_FILES = ("adapter_config.json", "adapter_model.safetensors")
ADAPTER_OPTIONAL_FILES = (
    "tokenizer.json",
    "tokenizer_config.json",
    "special_tokens_map.json",
    "chat_template.jinja",
    "generation_config.json",
    "README.md",
)
MERGED_REQUIRED_ANY = ("model.safetensors",)


def runs_roots() -> tuple[Path, ...]:
    """Runs directories that may legitimately hold run outputs/logs.

    New runs live under the settings ``data_directory``; older runs may live
    under the managed app-data root. Both are accepted, everything else is
    treated as a tampered/out-of-tree DB path and never read.
    """
    bases = [resolve_data_dir()]
    try:
        bases.append(Path(str(get_settings()["data_directory"])))
    except Exception:  # noqa: BLE001 - fall back to the managed root only
        pass
    roots: list[Path] = []
    for base in bases:
        root = (base / "runs").resolve()
        if root not in roots:
            roots.append(root)
    return tuple(roots)


def contained_run_path(raw: Any) -> Path | None:
    """Resolve a DB-stored run path only when it stays under a runs root."""
    if not isinstance(raw, str) or not raw:
        return None
    try:
        resolved = Path(raw).resolve()
    except (OSError, RuntimeError):
        return None
    return resolved if any(resolved.is_relative_to(root) for root in runs_roots()) else None


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def adapter_files(root: Path) -> list[Path]:
    """Present adapter artifact files (required first, then optional)."""
    return [root / name for name in (*ADAPTER_REQUIRED_FILES, *ADAPTER_OPTIONAL_FILES) if (root / name).is_file()]


def adapter_is_complete(root: Path) -> bool:
    return all((root / name).is_file() for name in ADAPTER_REQUIRED_FILES)


def merged_is_complete(root: Path) -> bool:
    if not (root / "config.json").is_file():
        return False
    if any((root / name).is_file() for name in MERGED_REQUIRED_ANY):
        return True
    index = root / "model.safetensors.index.json"
    return index.is_file() and any(root.glob("model-*.safetensors"))


def directory_digest(root: Path, files: list[Path]) -> tuple[int, str]:
    """(total size, manifest sha256) for an explicit file list under root."""
    digest = hashlib.sha256()
    total = 0
    for path in sorted(files, key=lambda p: str(p.relative_to(root))):
        relative = path.relative_to(root).as_posix()
        size = path.stat().st_size
        total += size
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update(str(size).encode("ascii"))
        digest.update(b"\0")
        digest.update(file_sha256(path).encode("ascii"))
        digest.update(b"\n")
    return total, digest.hexdigest()
