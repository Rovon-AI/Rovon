"""Shared atomic file-write and stale-fingerprint pruning utilities for disk caches."""

from __future__ import annotations

import os
import tempfile
from contextlib import suppress
from pathlib import Path


def write_block_atomically(
    block_dir: Path,
    block_index: int,
    target_path: Path,
    payload: bytes,
    *,
    suffix: str,
) -> None:
    """Persist a block cache payload via atomic rename and prune superseded fingerprints."""
    normalized_suffix = suffix if suffix.startswith(".") else f".{suffix}"
    block_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(block_dir),
        prefix=f".tmp_block_{block_index:05d}_",
        suffix=normalized_suffix,
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
        os.replace(tmp_path, target_path)
    except BaseException:
        with suppress(OSError):
            tmp_path.unlink()
        raise

    for stale in block_dir.glob(f"block_{block_index:05d}_*"):
        if stale != target_path:
            with suppress(OSError):
                stale.unlink()
