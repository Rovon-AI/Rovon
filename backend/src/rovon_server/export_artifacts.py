"""Artifact storage helpers for completed export ZIP archives (local cache or S3 ``_exports/``)."""

from __future__ import annotations

import logging
import os
import shutil
import socket
import uuid
from pathlib import Path

from .database import get_cache_dir
from .storage_backend import StorageKeyError, get_storage_backend, normalize_relative_key
from .storage_s3 import S3StorageBackend

logger = logging.getLogger(__name__)

LOCAL_EXPORTS_SUBDIR = "exports"
S3_EXPORTS_PREFIX = "_exports"


def generate_worker_id() -> str:
    """Return a unique identifier for this App server process."""
    return f"{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}"


def _safe_filename(filename: str) -> str:
    cleaned = filename.replace("\r", "").replace("\n", "").replace("/", "_").replace("\\", "_").strip()
    return cleaned or "export.zip"


def get_local_export_file_path(artifact_key: str, *, cache_dir: Path | None = None) -> Path | None:
    """Resolve a local export ZIP artifact strictly inside ``<cache_dir>/exports/``."""
    base = ((cache_dir or get_cache_dir()).resolve() / LOCAL_EXPORTS_SUBDIR).resolve()
    try:
        normalized = normalize_relative_key(artifact_key)
    except StorageKeyError:
        return None
    if normalized.startswith(f"{LOCAL_EXPORTS_SUBDIR}/"):
        rel = normalized[len(LOCAL_EXPORTS_SUBDIR) + 1 :]
    else:
        rel = normalized
    candidate = Path(os.path.normpath(base / rel))
    if not candidate.is_relative_to(base) or candidate == base:
        return None
    return candidate


def store_export_zip_artifact(
    job_id: str,
    zip_path: Path,
    download_filename: str,
    *,
    cache_dir: Path | None = None,
) -> tuple[str, str, int]:
    """Persist an exported ZIP to S3 ``_exports/`` or local cache ``exports/``.

    Returns ``(artifact_backend, artifact_key, artifact_size_bytes)``.
    """
    safe_name = _safe_filename(download_filename)
    size = int(zip_path.stat().st_size)
    backend = get_storage_backend()

    if isinstance(backend, S3StorageBackend):
        artifact_key = f"{S3_EXPORTS_PREFIX}/{job_id}/{safe_name}"
        backend.upload_file(
            zip_path,
            artifact_key,
            content_type="application/zip",
            download_filename=safe_name,
        )
        return "s3", artifact_key, size

    exports_root = (cache_dir or get_cache_dir()).resolve() / LOCAL_EXPORTS_SUBDIR
    dest_dir = exports_root / job_id
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest_path = dest_dir / safe_name
    try:
        os.replace(zip_path, dest_path)
    except OSError:
        shutil.copy2(zip_path, dest_path)
    return "local", f"{LOCAL_EXPORTS_SUBDIR}/{job_id}/{safe_name}", int(dest_path.stat().st_size)


def delete_export_artifact(
    artifact_backend: str | None,
    artifact_key: str | None,
    *,
    cache_dir: Path | None = None,
) -> bool:
    """Idempotently delete a stored export ZIP artifact from S3 or local cache."""
    if not artifact_backend or not artifact_key:
        return False

    if artifact_backend == "s3":
        try:
            backend = get_storage_backend()
            if isinstance(backend, S3StorageBackend):
                return backend.delete_object(artifact_key)
            logger.warning(
                "Skipping S3 export artifact cleanup for '%s' because active backend is '%s'.",
                artifact_key,
                backend.backend_name,
            )
            return False
        except Exception:
            logger.warning("Failed to delete S3 export artifact '%s'", artifact_key, exc_info=True)
            return False

    if artifact_backend == "local":
        file_path = get_local_export_file_path(artifact_key, cache_dir=cache_dir)
        if file_path is None:
            return False
        existed = file_path.is_file()
        file_path.unlink(missing_ok=True)
        # Best-effort removal of empty per-job directory.
        try:
            exports_root = (cache_dir or get_cache_dir()).resolve() / LOCAL_EXPORTS_SUBDIR
            if file_path.parent != exports_root and file_path.parent.is_dir():
                file_path.parent.rmdir()
        except OSError:
            pass
        return existed

    return False
