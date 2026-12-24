"""Lightweight virtual directory view materializing S3 objects via ``ExitStack`` symlinks."""

from __future__ import annotations

import os
import tempfile
from collections.abc import Iterable, Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path

from .storage_backend import join_storage_key, normalize_relative_key
from .storage_s3 import S3StorageBackend


@contextmanager
def materialize_s3_virtual_root(
    backend: S3StorageBackend,
    root_key: str,
    rel_paths: Iterable[str],
    *,
    use_cache: bool = True,
) -> Iterator[Path]:
    """Mount selected S3 objects at ``<temp_dir>/<rel_path>`` via symlinks to pinned local files.

    Why symlinks over copying: keeps memory/disk overhead near zero while reusing the
    existing PyArrow/PyAV reader functions without duplicating their logic. Every target
    file remains pinned inside ``backend.object_cache`` for the full lifetime of the context.
    """
    unique_rels = sorted({normalize_relative_key(p) for p in rel_paths if p and p.strip()})
    with tempfile.TemporaryDirectory(prefix="rovon_s3_view_") as tmp_dir, ExitStack() as stack:
        view_root = Path(tmp_dir).resolve()
        for rel in unique_rels:
            full_key = join_storage_key(root_key, rel)
            local_path = stack.enter_context(
                backend.materialize_local_path(full_key, use_cache=use_cache)
            )
            link_path = Path(os.path.normpath(view_root / rel))
            if not link_path.is_relative_to(view_root):
                continue
            link_path.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(local_path, link_path)
        yield view_root
