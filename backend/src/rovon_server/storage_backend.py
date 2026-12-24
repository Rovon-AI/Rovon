"""Storage backend abstraction, portable relative key helpers, and safety guards."""

from __future__ import annotations

import os
import threading
from contextlib import AbstractContextManager
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol

from .database import get_datasets_dir

STORAGE_BACKEND_ENV = "ROVON_STORAGE_BACKEND"

StorageBackendName = Literal["local", "s3"]
MediaDeliveryMode = Literal["local", "presigned", "proxy"]


class StorageBackendError(RuntimeError):
    """Base exception for storage backend failures."""


class StorageConfigurationError(StorageBackendError):
    """Raised when storage backend configuration is invalid or unsupported."""


class StorageKeyError(ValueError):
    """Raised when a storage key or prefix is malformed, escapes root, or is unsafe to delete."""


@dataclass(frozen=True, slots=True)
class ObjectStat:
    """Storage-agnostic metadata for one object or file."""

    size: int
    mtime_ns: int | None = None
    etag: str | None = None
    content_type: str | None = None


@dataclass(frozen=True, slots=True)
class MediaAccessTarget:
    """Resolved media target returned by a storage backend for streaming endpoints."""

    mode: MediaDeliveryMode
    local_path: Path | None = None
    url: str | None = None
    key: str | None = None
    content_type: str = "video/mp4"


def _validate_posix_segments(raw_value: str, *, allow_empty: bool, label: str) -> str:
    """Normalize a POSIX relative key or prefix and reject unsafe traversal segments."""
    if not isinstance(raw_value, str):
        raise StorageKeyError(f"Invalid {label}: expected string.")
    if "\x00" in raw_value:
        raise StorageKeyError(f"Invalid {label}: NUL byte is not allowed.")
    if "\\" in raw_value:
        raise StorageKeyError(f"Invalid {label}: backslash is not allowed.")

    stripped = raw_value.strip().strip("/")
    if not stripped:
        if allow_empty:
            return ""
        raise StorageKeyError(f"Invalid {label}: must not be empty.")

    raw_segments = stripped.split("/")
    normalized_segments: list[str] = []
    for segment in raw_segments:
        if not segment:
            continue
        if segment in (".", ".."):
            raise StorageKeyError(f"Invalid {label}: path traversal segment '{segment}' is not allowed.")
        normalized_segments.append(segment)

    if not normalized_segments:
        if allow_empty:
            return ""
        raise StorageKeyError(f"Invalid {label}: must not be empty.")

    return "/".join(normalized_segments)


def normalize_prefix(prefix: str | None) -> str:
    """Normalize an optional storage prefix, stripping leading/trailing slashes."""
    if prefix is None:
        return ""
    return _validate_posix_segments(prefix, allow_empty=True, label="storage prefix")


def normalize_relative_key(key: str) -> str:
    """Normalize a non-empty POSIX relative storage key (no leading/trailing slashes)."""
    return _validate_posix_segments(key, allow_empty=False, label="storage key")


def join_storage_key(*parts: str) -> str:
    """Join one or more relative storage key parts with a single POSIX slash."""
    normalized_parts: list[str] = []
    for part in parts:
        cleaned = _validate_posix_segments(part, allow_empty=True, label="storage key part")
        if cleaned:
            normalized_parts.append(cleaned)
    if not normalized_parts:
        raise StorageKeyError("Joined storage key must not be empty.")
    return "/".join(normalized_parts)


def normalize_dataset_root_key(
    stored_root_path: str,
    *,
    datasets_dir: Path | None = None,
) -> str:
    """Normalize a DB ``datasets.root_path`` value into a portable POSIX relative key.

    Supports:
    - Relative team-scoped keys (``"<team_id>/<dataset_id>"``)
    - Legacy flat relative keys (``"<dataset_id>"``)
    - Legacy absolute paths inside ``datasets_dir`` (stripped to relative key)
    - Legacy absolute paths outside ``datasets_dir`` (falls back to ``stored.name``,
      matching ``database.resolve_dataset_root``)
    """
    if not isinstance(stored_root_path, str):
        raise StorageKeyError("Invalid dataset root path: expected string.")
    if "\x00" in stored_root_path:
        raise StorageKeyError("Invalid dataset root path: NUL byte is not allowed.")
    if "\\" in stored_root_path:
        raise StorageKeyError("Invalid dataset root path: backslash is not allowed.")

    raw = stored_root_path.strip()
    if not raw:
        raise StorageKeyError("Invalid dataset root path: must not be empty.")

    if raw.startswith("/"):
        configured_base = datasets_dir or get_datasets_dir()
        base_dir = configured_base.resolve()
        stored_abs = Path(os.path.normpath(raw))
        # Check raw absolute, normpath, and resolved base_dir so symlinked temp/parent dirs match cleanly.
        for candidate_base in (
            Path(os.path.abspath(configured_base)),
            Path(os.path.abspath(base_dir)),
            base_dir,
        ):
            if stored_abs.is_relative_to(candidate_base) and stored_abs != candidate_base:
                rel = stored_abs.relative_to(candidate_base).as_posix()
                return normalize_relative_key(rel)
        # Fallback for moved repositories holding legacy absolute paths.
        name = stored_abs.name
        if not name or name in (".", ".."):
            raise StorageKeyError(f"Invalid legacy dataset root path: {stored_root_path}")
        return normalize_relative_key(name)

    return normalize_relative_key(raw)


def validate_deletable_prefix(prefix: str, *, root_prefix: str = "") -> str:
    """Validate that ``prefix`` is safe to delete and cannot wipe the root or bucket."""
    if not isinstance(prefix, str) or not prefix.strip() or prefix.strip() == "/":
        raise StorageKeyError("Refusing to delete empty or root storage prefix.")

    normalized_prefix = normalize_relative_key(prefix)
    normalized_root = normalize_prefix(root_prefix)
    if normalized_root and normalized_prefix == normalized_root:
        raise StorageKeyError(
            f"Refusing to delete storage root prefix '{normalized_root}' directly."
        )
    return normalized_prefix


class StorageBackend(Protocol):
    """Unified interface for local filesystem and S3-compatible dataset storage."""

    @property
    def backend_name(self) -> StorageBackendName: ...

    @property
    def supports_local_scan(self) -> bool: ...

    @property
    def supports_local_link(self) -> bool: ...

    def normalize_dataset_root_key(self, stored_root_path: str) -> str: ...

    def exists(self, key: str) -> bool: ...

    def stat(self, key: str) -> ObjectStat | None: ...

    def read_bytes(self, key: str) -> bytes: ...

    def write_bytes(self, key: str, data: bytes, *, content_type: str | None = None) -> None: ...

    def list_keys(self, prefix: str) -> list[str]: ...

    def upload_directory(self, local_dir: Path, prefix: str) -> int: ...

    def upload_file(
        self,
        local_path: Path,
        key: str,
        *,
        content_type: str | None = None,
    ) -> int: ...

    def delete_object(self, key: str) -> bool: ...

    def delete_prefix(self, prefix: str) -> bool: ...

    def materialize_local_path(
        self,
        key: str,
        *,
        use_cache: bool = True,
    ) -> AbstractContextManager[Path]: ...

    def resolve_media_target(
        self,
        key: str,
        *,
        content_type: str = "video/mp4",
    ) -> MediaAccessTarget: ...


def get_storage_backend_name() -> StorageBackendName:
    """Read and validate the configured storage backend name from ``ROVON_STORAGE_BACKEND``."""
    raw = os.getenv(STORAGE_BACKEND_ENV, "local").strip().lower()
    if not raw or raw == "local":
        return "local"
    if raw == "s3":
        return "s3"
    raise StorageConfigurationError(
        f"Unsupported {STORAGE_BACKEND_ENV} value '{raw}'. Expected 'local' or 's3'."
    )


_s3_backend_lock = threading.Lock()
_cached_s3_backend_key: tuple[object, ...] | None = None
_cached_s3_backend: StorageBackend | None = None


def reset_storage_backend_cache() -> None:
    """Clear the cached ``S3StorageBackend`` instance (intended for tests or config reloads)."""
    global _cached_s3_backend_key, _cached_s3_backend
    with _s3_backend_lock:
        _cached_s3_backend_key = None
        _cached_s3_backend = None


def get_storage_backend(*, datasets_dir: Path | None = None) -> StorageBackend:
    """Instantiate or reuse the active storage backend from environment configuration.

    Why cache ``S3StorageBackend`` by resolved profile + cache dir:
    - Reuses boto3 clients across requests instead of recreating TLS pools per request.
    - Shares ``LocalObjectCache`` reference-counted pins and per-key download locks
      across concurrent requests in the same process so eviction cannot delete in-use files.

    Why no caching for ``local``: backend tests override ``ROVON_DATASETS_DIR``
    dynamically per test case; ``LocalStorageBackend`` resolves ``get_datasets_dir()``
    at call time when ``datasets_dir`` is omitted.
    """
    global _cached_s3_backend_key, _cached_s3_backend
    name = get_storage_backend_name()
    if name == "local":
        from .storage_local import LocalStorageBackend

        return LocalStorageBackend(datasets_dir=datasets_dir)

    from .database import get_cache_dir
    from .storage_s3 import S3StorageBackend
    from .storage_s3_profiles import load_s3_profile_from_env

    profile = load_s3_profile_from_env()
    cache_key = (profile, str(get_cache_dir().resolve()))
    with _s3_backend_lock:
        if _cached_s3_backend is not None and _cached_s3_backend_key == cache_key:
            return _cached_s3_backend
        instance = S3StorageBackend(profile)
        _cached_s3_backend_key = cache_key
        _cached_s3_backend = instance
        return instance


def resolve_dataset_root_via_backend(
    stored_root_path: str,
    *,
    datasets_dir: Path | None = None,
) -> Path:
    """Resolve a physical dataset directory via the active ``StorageBackend`` (local mode only)."""
    backend = get_storage_backend(datasets_dir=datasets_dir)
    if backend.backend_name == "local":
        from .storage_local import LocalStorageBackend

        assert isinstance(backend, LocalStorageBackend)
        return backend.resolve_dataset_root(stored_root_path)
    raise StorageConfigurationError(
        "Direct dataset root directory access is not supported with non-local storage backends."
    )
