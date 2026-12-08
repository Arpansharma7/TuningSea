"""Filesystem artifact helpers shared by training, evaluation, and exports.

An adapter artifact is the portable allowlist of files in a run output
directory (never checkpoints/optimizer state). Digests are computed over
sorted relative paths + per-file sha256 values, so a changed adapter or
exported directory is detectable without trusting file timestamps.
"""

from __future__ import annotations

import hashlib
from pathlib import Path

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
    if (root / "model.safetensors").is_file():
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
