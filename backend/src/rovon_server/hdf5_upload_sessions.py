"""Staged chunked upload sessions for multi-file ALOHA / ACT HDF5 browser imports.

Why session-based 1-file-at-a-time chunked uploads: combining dozens of large ``.hdf5``
episodes into one multipart request hits Nginx ``client_max_body_size`` and CDN limits
(e.g. Cloudflare ~100 MiB per request). Chunking each file into <= 32 MiB PUT requests
keeps every request proxy-safe and preserves the exact user-confirmed episode order.
"""

from __future__ import annotations

import os
import shutil
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .hdf5_importer import Hdf5ImportOptions
from .hdf5_schema import MAX_HDF5_EPISODES, is_hdf5_filename
from .import_validation import (
    ImportValidationError,
    create_import_staging_dir,
    sanitize_dataset_name,
)
from .mcap_importer import McapImportOptions
from .mcap_schema import MAX_MCAP_EPISODES, is_mcap_filename

DEFAULT_HDF5_UPLOAD_CHUNK_BYTES = 32 * 1024 * 1024  # 32 MiB per PUT chunk
DEFAULT_MAX_DIRECT_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB total cumulative upload cap
DEFAULT_MAX_HDF5_UPLOAD_BYTES = DEFAULT_MAX_DIRECT_UPLOAD_BYTES
HDF5_UPLOAD_SESSION_TTL_SECONDS = 3600.0
UPLOADS_SUBDIR_NAME = "uploads"
MAX_UPLOAD_SESSION_FILES = MAX_HDF5_EPISODES


def _parse_non_negative_env_bytes(name: str) -> int | None:
    raw = os.getenv(name, "").strip()
    if not raw:
        return None
    try:
        parsed = int(raw)
    except ValueError:
        return None
    return max(0, parsed)


def get_max_direct_upload_bytes() -> int:
    """Return ``ROVON_MAX_DIRECT_UPLOAD_BYTES`` (fallback: ``ROVON_MAX_HDF5_UPLOAD_BYTES``, default ``2 GiB``)."""
    direct = _parse_non_negative_env_bytes("ROVON_MAX_DIRECT_UPLOAD_BYTES")
    if direct is not None:
        return direct
    legacy = _parse_non_negative_env_bytes("ROVON_MAX_HDF5_UPLOAD_BYTES")
    if legacy is not None:
        return legacy
    return DEFAULT_MAX_DIRECT_UPLOAD_BYTES


def get_max_hdf5_upload_bytes() -> int:
    """Backward-compatible alias for ``get_max_direct_upload_bytes()``."""
    return get_max_direct_upload_bytes()


def _format_bytes_human(value: int) -> str:
    gib = 1024 ** 3
    mib = 1024 ** 2
    if value >= gib:
        return f"{value / gib:.2f} GiB"
    if value >= mib:
        return f"{value / mib:.1f} MiB"
    return f"{value} B"


class UploadSessionNotFoundError(LookupError):
    """Raised when an HDF5 upload session does not exist or belongs to another user."""


class UploadSessionSizeLimitError(ValueError):
    """Raised when declared or received HDF5 upload bytes exceed configured limits."""


@dataclass
class _SessionFileState:
    file_index: int
    original_filename: str
    declared_size: int
    target_path: Path
    bytes_written: int = 0
    received_chunks: set[int] = field(default_factory=set)
    chunk_offsets: dict[int, int] = field(default_factory=dict)


@dataclass
class _UploadSession:
    session_id: str
    team_id: uuid.UUID
    user_id: uuid.UUID
    dataset_name: str
    options: Hdf5ImportOptions
    staging_dir: Path
    uploads_dir: Path
    files: list[_SessionFileState]
    total_declared_bytes: int
    max_upload_bytes: int
    created_monotonic: float
    total_written_bytes: int = 0
    committed: bool = False


class Hdf5UploadSessionManager:
    """Thread-safe manager for staged multi-file chunked HDF5 browser uploads.

    Note: In multi-App-server deployments using local staging disks, chunk PUT requests
    must be routed to the same server (sticky sessions) or share ``ROVON_DATASETS_DIR``.
    """

    def __init__(
        self,
        *,
        format_label: str = "HDF5",
        extension_checker=is_hdf5_filename,
        extension_hint: str = ".hdf5 or .h5",
        max_files: int = MAX_UPLOAD_SESSION_FILES,
    ) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, _UploadSession] = {}
        self._format_label = format_label
        self._extension_checker = extension_checker
        self._extension_hint = extension_hint
        self._max_files = max_files

    def _purge_expired_locked(self) -> list[Path]:
        now = time.monotonic()
        expired_ids = [
            sid
            for sid, sess in self._sessions.items()
            if not sess.committed and (now - sess.created_monotonic) > HDF5_UPLOAD_SESSION_TTL_SECONDS
        ]
        dirs: list[Path] = []
        for sid in expired_ids:
            removed = self._sessions.pop(sid)
            dirs.append(removed.staging_dir)
        return dirs

    def cleanup_expired_sessions(self) -> int:
        with self._lock:
            dirs = self._purge_expired_locked()
        for path in dirs:
            shutil.rmtree(path, ignore_errors=True)
        return len(dirs)

    def create_session(
        self,
        *,
        team_id: uuid.UUID,
        user_id: uuid.UUID,
        dataset_name: str | None,
        files_manifest: list[dict[str, Any]],
        options: Hdf5ImportOptions,
        datasets_dir: Path | None = None,
    ) -> dict[str, Any]:
        """Validate file manifest and allocate a staging directory for chunked HDF5 uploads."""
        if not files_manifest:
            raise ImportValidationError(f"At least one {self._extension_hint} file is required.")
        if len(files_manifest) > self._max_files:
            raise ImportValidationError(
                f"Too many {self._format_label} files ({len(files_manifest)}); maximum is {self._max_files}."
            )

        max_upload_bytes = get_max_direct_upload_bytes()
        total_declared = 0
        cleaned_manifest: list[tuple[str, int]] = []
        for idx, item in enumerate(files_manifest):
            raw_name = str(item.get("filename") or "").strip()
            safe_name = Path(raw_name).name
            if not safe_name or not self._extension_checker(safe_name):
                raise ImportValidationError(
                    f"File #{idx} ('{raw_name}') must have an {self._extension_hint} extension."
                )
            raw_size = int(item.get("size_bytes", 0))
            if raw_size <= 0:
                raise ImportValidationError(f"File '{safe_name}' is empty (0 bytes).")
            total_declared += raw_size
            cleaned_manifest.append((safe_name, raw_size))

        if max_upload_bytes > 0 and total_declared > max_upload_bytes:
            raise UploadSessionSizeLimitError(
                f"Selected {self._format_label} files total {_format_bytes_human(total_declared)}, exceeding the "
                f"browser upload limit ({_format_bytes_human(max_upload_bytes)}). "
                "Use local path import (import-local) for large datasets or raise ROVON_MAX_DIRECT_UPLOAD_BYTES "
                "(set 0 for unlimited) on self-hosted instances."
            )

        fallback_stem = Path(cleaned_manifest[0][0]).stem
        final_name = sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else fallback_stem
        )

        _, staging_dir = create_import_staging_dir(datasets_dir)
        uploads_dir = staging_dir / UPLOADS_SUBDIR_NAME
        uploads_dir.mkdir(parents=True, exist_ok=True)
        session_id = uuid.uuid4().hex

        file_states: list[_SessionFileState] = []
        for idx, (safe_name, size_bytes) in enumerate(cleaned_manifest):
            target = uploads_dir / f"{idx:06d}_{safe_name}"
            file_states.append(
                _SessionFileState(
                    file_index=idx,
                    original_filename=safe_name,
                    declared_size=size_bytes,
                    target_path=target,
                )
            )

        sess = _UploadSession(
            session_id=session_id,
            team_id=team_id,
            user_id=user_id,
            dataset_name=final_name,
            options=options,
            staging_dir=staging_dir,
            uploads_dir=uploads_dir,
            files=file_states,
            total_declared_bytes=total_declared,
            max_upload_bytes=max_upload_bytes,
            created_monotonic=time.monotonic(),
        )
        with self._lock:
            expired_dirs = self._purge_expired_locked()
            self._sessions[session_id] = sess
        for path in expired_dirs:
            shutil.rmtree(path, ignore_errors=True)

        return {
            "session_id": session_id,
            "dataset_name": final_name,
            "file_count": len(file_states),
            "chunk_size_bytes": DEFAULT_HDF5_UPLOAD_CHUNK_BYTES,
            "max_upload_bytes": max_upload_bytes,
        }

    def write_chunk(
        self,
        *,
        session_id: str,
        user_id: uuid.UUID,
        file_index: int,
        chunk_index: int,
        chunk_bytes: bytes,
    ) -> dict[str, Any]:
        """Append one <= 32 MiB chunk for ``file_index`` preserving exact episode ordering."""
        if not chunk_bytes:
            raise ImportValidationError("Uploaded chunk body cannot be empty.")
        if len(chunk_bytes) > DEFAULT_HDF5_UPLOAD_CHUNK_BYTES:
            raise UploadSessionSizeLimitError(
                f"Chunk size {len(chunk_bytes)} exceeds maximum {DEFAULT_HDF5_UPLOAD_CHUNK_BYTES} bytes."
            )
        if chunk_index < 0:
            raise ImportValidationError("chunk_index must be >= 0.")

        with self._lock:
            sess = self._sessions.get(session_id)
            if sess is None or sess.committed or sess.user_id != user_id:
                raise UploadSessionNotFoundError(f"HDF5 upload session '{session_id}' not found.")
            if file_index < 0 or file_index >= len(sess.files):
                raise ImportValidationError(f"Invalid file_index: {file_index}")
            fstate = sess.files[file_index]

            if chunk_index in fstate.received_chunks:
                # Idempotent retry for the same chunk index.
                return {
                    "session_id": session_id,
                    "file_index": file_index,
                    "chunk_index": chunk_index,
                    "bytes_written": fstate.bytes_written,
                    "total_written_bytes": sess.total_written_bytes,
                }

            expected_next = len(fstate.received_chunks)
            if chunk_index != expected_next:
                raise ImportValidationError(
                    f"Out-of-order chunk {chunk_index} for file #{file_index}; expected {expected_next}."
                )

            if sess.max_upload_bytes > 0 and (sess.total_written_bytes + len(chunk_bytes)) > sess.max_upload_bytes:
                raise UploadSessionSizeLimitError(
                    f"Upload exceeded maximum allowed size ({_format_bytes_human(sess.max_upload_bytes)}). "
                    "Use local path import (import-local) for large datasets or raise ROVON_MAX_DIRECT_UPLOAD_BYTES."
                )

            # Enforce per-file cap (allow slight slack only if client sent declared_size accurately).
            if fstate.bytes_written + len(chunk_bytes) > fstate.declared_size:
                raise UploadSessionSizeLimitError(
                    f"Received bytes for '{fstate.original_filename}' exceed declared size ({fstate.declared_size})."
                )

            offset = fstate.bytes_written
            target_path = fstate.target_path
            target_path.parent.mkdir(parents=True, exist_ok=True)
            mode = "r+b" if target_path.exists() else "wb"
            with target_path.open(mode) as fp:
                fp.seek(offset)
                fp.write(chunk_bytes)

            fstate.received_chunks.add(chunk_index)
            fstate.chunk_offsets[chunk_index] = offset
            fstate.bytes_written += len(chunk_bytes)
            sess.total_written_bytes += len(chunk_bytes)

            return {
                "session_id": session_id,
                "file_index": file_index,
                "chunk_index": chunk_index,
                "bytes_written": fstate.bytes_written,
                "total_written_bytes": sess.total_written_bytes,
            }

    def get_first_staged_file(self, *, session_id: str, user_id: uuid.UUID) -> Path:
        """Return the path of the first uploaded file in an uncommitted session for inspection."""
        with self._lock:
            sess = self._sessions.get(session_id)
            if sess is None or sess.committed or sess.user_id != user_id:
                raise UploadSessionNotFoundError(
                    f"{self._format_label} upload session '{session_id}' not found."
                )
            first = sess.files[0]
            if first.bytes_written != first.declared_size or not first.target_path.is_file():
                raise ImportValidationError(
                    f"File '{first.original_filename}' has not finished uploading yet."
                )
            return first.target_path

    def commit_session(
        self,
        *,
        session_id: str,
        user_id: uuid.UUID,
        options_override: Any | None = None,
    ) -> tuple[Path, list[Path], str, uuid.UUID, Any]:
        """Finalize upload session and hand ownership of ``staging_dir`` to the import job."""
        with self._lock:
            sess = self._sessions.get(session_id)
            if sess is None or sess.committed or sess.user_id != user_id:
                raise UploadSessionNotFoundError(
                    f"{self._format_label} upload session '{session_id}' not found."
                )

            incomplete = [
                fstate.original_filename
                for fstate in sess.files
                if fstate.bytes_written != fstate.declared_size or not fstate.target_path.is_file()
            ]
            if incomplete:
                raise ImportValidationError(
                    f"Upload session incomplete; missing or partial files: {', '.join(incomplete[:5])}"
                )

            sess.committed = True
            self._sessions.pop(session_id, None)
            ordered_files = [fstate.target_path for fstate in sorted(sess.files, key=lambda f: f.file_index)]
            final_options = options_override if options_override is not None else sess.options
            return sess.staging_dir, ordered_files, sess.dataset_name, sess.team_id, final_options

    def abort_session(self, *, session_id: str, user_id: uuid.UUID) -> bool:
        """Delete an uncommitted upload session and remove its staged files immediately."""
        with self._lock:
            sess = self._sessions.get(session_id)
            if sess is None or sess.committed or sess.user_id != user_id:
                return False
            self._sessions.pop(session_id, None)
            staging_dir = sess.staging_dir
        shutil.rmtree(staging_dir, ignore_errors=True)
        return True

    def shutdown(self) -> None:
        with self._lock:
            dirs = [sess.staging_dir for sess in self._sessions.values() if not sess.committed]
            self._sessions.clear()
        for path in dirs:
            shutil.rmtree(path, ignore_errors=True)


hdf5_upload_session_manager = Hdf5UploadSessionManager()
mcap_upload_session_manager = Hdf5UploadSessionManager(
    format_label="MCAP",
    extension_checker=is_mcap_filename,
    extension_hint=".mcap",
    max_files=MAX_MCAP_EPISODES,
)
# Type export convenience for callers configuring MCAP sessions.
McapUploadOptions = McapImportOptions
