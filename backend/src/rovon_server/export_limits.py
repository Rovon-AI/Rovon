"""Shared export size estimation, warning thresholds, disk checks, and ROVON_MAX_EXPORT_BYTES."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path
from typing import Any, Literal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, session_scope
from .export_types import ExportNotFoundError, ExportValidationError
from .hdf5_schema import DEFAULT_HDF5_JPEG_QUALITY
from .scanner_metadata import INFO_REL_PATH
from .storage_backend import (
    get_storage_backend,
    join_storage_key,
    resolve_dataset_root_via_backend,
)
from .storage_s3 import S3StorageBackend

ExportFormat = Literal["lerobot_v3", "hdf5"]
Hdf5ImageCompression = Literal["jpeg", "uncompressed"]

EXPORT_SIZE_WARNING_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB
DEFAULT_MAX_EXPORT_BYTES = 10 * 1024 * 1024 * 1024  # 10 GiB
EXPORT_DISK_SAFETY_RESERVE_BYTES = 512 * 1024 * 1024  # 512 MiB
_HDF5_OVERHEAD_PER_EPISODE_BYTES = 64 * 1024
_DEFAULT_FALLBACK_WIDTH = 640
_DEFAULT_FALLBACK_HEIGHT = 480
_DTYPE_BYTES: dict[str, int] = {
    "float64": 8,
    "int64": 8,
    "float32": 4,
    "int32": 4,
    "float16": 2,
    "int16": 2,
    "int8": 1,
    "uint8": 1,
    "bool": 1,
}


class ExportSizeLimitExceededError(ExportValidationError):
    """Raised when estimated or actual export output exceeds configured or available disk limits."""


def get_max_export_bytes() -> int:
    """Return ``ROVON_MAX_EXPORT_BYTES`` (default ``10 GiB``; ``0`` = unlimited across all formats)."""
    raw = os.getenv("ROVON_MAX_EXPORT_BYTES", "").strip()
    if not raw:
        return DEFAULT_MAX_EXPORT_BYTES
    try:
        parsed = int(raw)
    except ValueError:
        return DEFAULT_MAX_EXPORT_BYTES
    return max(0, parsed)


def format_bytes_human(num_bytes: int) -> str:
    gib = 1024 ** 3
    mib = 1024 ** 2
    if num_bytes >= gib:
        return f"{num_bytes / gib:.2f} GiB"
    if num_bytes >= mib:
        return f"{num_bytes / mib:.1f} MiB"
    return f"{num_bytes} B"


def format_export_limit_message(
    size_bytes: int,
    limit_bytes: int,
    *,
    is_disk_limit: bool = False,
) -> str:
    """Build an actionable warning/error listing JPEG switch, episode splitting, and env override."""
    if is_disk_limit:
        return (
            f"Estimated export size ({format_bytes_human(size_bytes)}) exceeds available server disk space "
            f"({format_bytes_human(limit_bytes)} usable). "
            "Switch to JPEG compression (default), split or reduce active episodes, "
            "or free disk space on the server."
        )
    return (
        f"Export size ({format_bytes_human(size_bytes)}) exceeds the server limit "
        f"({format_bytes_human(limit_bytes)}). "
        "To resolve this: (1) switch to JPEG compression (default), "
        "(2) split or reduce active episodes if needed, or "
        "(3) raise ROVON_MAX_EXPORT_BYTES (or set 0 to disable) on self-hosted servers."
    )


def _jpeg_compression_ratio(quality: int) -> float:
    """Empirical compressed-bytes / raw-RGB-bytes ratio anchored near ~0.12 at quality=90."""
    q = max(1, min(100, int(quality)))
    if q <= 50:
        return 0.025 + (q / 50.0) * 0.025
    if q <= 90:
        return 0.05 + ((q - 50) / 40.0) * 0.07
    return 0.12 + ((q - 90) / 10.0) * 0.18


def _parse_cameras_and_numeric_bytes(info: dict[str, Any]) -> tuple[list[tuple[int, int]], int]:
    """Return ``([(height, width), ...], numeric_bytes_per_frame)`` from ``meta/info.json``."""
    features: dict[str, Any] = info.get("features") or {}
    cameras: list[tuple[int, int]] = []
    numeric_bytes = 0
    for key, ft in features.items():
        if not isinstance(ft, dict):
            continue
        dtype = str(ft.get("dtype") or "")
        if dtype == "video":
            ft_info = ft.get("info") or {}
            shape = ft.get("shape") or []
            h = int(ft_info.get("video.height") or (shape[0] if len(shape) >= 2 else _DEFAULT_FALLBACK_HEIGHT))
            w = int(ft_info.get("video.width") or (shape[1] if len(shape) >= 2 else _DEFAULT_FALLBACK_WIDTH))
            cameras.append((max(1, h), max(1, w)))
        elif key in ("observation.state", "action", "observation.velocity", "observation.effort"):
            shape = ft.get("shape") or []
            elems = 1
            for dim in shape:
                if isinstance(dim, int) and dim > 0:
                    elems *= dim
            # Exported HDF5 stores vectors as float32 (4 bytes).
            elem_bytes = 4 if dtype in ("float64", "float32") else _DTYPE_BYTES.get(dtype, 4)
            numeric_bytes += elems * elem_bytes
    return cameras, numeric_bytes


def _load_info_json_for_estimate(root_path: str, dataset_id: str) -> dict[str, Any]:
    backend = get_storage_backend()
    if isinstance(backend, S3StorageBackend):
        root_key = backend.normalize_dataset_root_key(root_path)
        info_key = join_storage_key(root_key, INFO_REL_PATH.as_posix())
        with tempfile.NamedTemporaryFile(prefix="rovon_est_", suffix=".json") as tmp:
            backend.download_to_file(info_key, Path(tmp.name))
            return json.loads(Path(tmp.name).read_text(encoding="utf-8"))

    dataset_root = resolve_dataset_root_via_backend(root_path)
    info_path = dataset_root / INFO_REL_PATH
    if not info_path.is_file():
        raise ExportNotFoundError(f"Dataset metadata not found for '{dataset_id}'.")
    return json.loads(info_path.read_text(encoding="utf-8"))


def _get_available_export_disk_bytes() -> int | None:
    try:
        return int(shutil.disk_usage(tempfile.gettempdir()).free)
    except OSError:
        return None


def estimate_export_size(
    dataset_id: str,
    *,
    export_format: ExportFormat = "lerobot_v3",
    hdf5_compression: Hdf5ImageCompression = "jpeg",
    jpeg_quality: int = DEFAULT_HDF5_JPEG_QUALITY,
    session: Session | None = None,
) -> dict[str, Any]:
    """Estimate export output size, check ``ROVON_MAX_EXPORT_BYTES``, and inspect free disk."""
    with session_scope(session) as db:
        ds = db.get(Dataset, dataset_id)
        if ds is None:
            raise ExportNotFoundError(f"Dataset '{dataset_id}' not found.")
        root_path = str(ds.root_path)
        total_frames_orig = int(ds.total_frames or 0)
        storage_bytes = int(ds.storage_bytes) if ds.storage_bytes is not None else None
        active_episodes, active_frames = db.execute(
            select(
                func.count(CuratedEpisode.id),
                func.coalesce(func.sum(CuratedEpisode.frame_count), 0),
            ).where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.is_deleted.is_(False),
            )
        ).one()
        active_episodes = int(active_episodes or 0)
        active_frames = int(active_frames or 0)

    if active_episodes <= 0:
        raise ExportValidationError(
            "Cannot export dataset because all episodes are marked as deleted."
        )

    info = _load_info_json_for_estimate(root_path, dataset_id)
    cameras, numeric_bytes_per_frame = _parse_cameras_and_numeric_bytes(info)
    raw_image_bytes_per_frame = sum(h * w * 3 for h, w in cameras)

    if export_format == "hdf5":
        if hdf5_compression == "uncompressed":
            est_image_bytes = active_frames * raw_image_bytes_per_frame
        else:
            ratio = _jpeg_compression_ratio(jpeg_quality)
            est_image_bytes = int(active_frames * raw_image_bytes_per_frame * ratio)
        est_numeric_bytes = active_frames * numeric_bytes_per_frame
        est_overhead = active_episodes * _HDF5_OVERHEAD_PER_EPISODE_BYTES
        estimated_bytes = int((est_image_bytes + est_numeric_bytes + est_overhead) * 1.02)
        effective_compression: Hdf5ImageCompression | None = hdf5_compression
    else:
        if storage_bytes is not None and total_frames_orig > 0:
            scale = min(2.0, max(0.01, active_frames / float(total_frames_orig)))
            estimated_bytes = int(storage_bytes * scale)
        else:
            # Fallback estimate when dataset is a symlink with NULL storage_bytes (~2.5% of raw RGB).
            est_video = int(active_frames * raw_image_bytes_per_frame * 0.025)
            estimated_bytes = est_video + active_frames * numeric_bytes_per_frame + active_episodes * 32768
        effective_compression = None

    max_export_bytes = get_max_export_bytes()
    available_disk_bytes = _get_available_export_disk_bytes()
    usable_disk_bytes = (
        max(0, available_disk_bytes - EXPORT_DISK_SAFETY_RESERVE_BYTES)
        if available_disk_bytes is not None
        else None
    )

    exceeds_warning = estimated_bytes >= EXPORT_SIZE_WARNING_BYTES
    exceeds_limit = max_export_bytes > 0 and estimated_bytes > max_export_bytes
    exceeds_available_disk = usable_disk_bytes is not None and estimated_bytes > usable_disk_bytes

    warning_message: str | None = None
    limit_error_message: str | None = None
    if exceeds_limit:
        limit_error_message = format_export_limit_message(estimated_bytes, max_export_bytes)
    elif exceeds_available_disk and usable_disk_bytes is not None:
        limit_error_message = format_export_limit_message(
            estimated_bytes, usable_disk_bytes, is_disk_limit=True
        )
    elif exceeds_warning:
        warning_message = (
            f"Estimated export size is {format_bytes_human(estimated_bytes)} (>= 2 GiB). "
            "Consider switching to JPEG compression (default), splitting episodes if needed, "
            "or adjusting ROVON_MAX_EXPORT_BYTES on self-hosted servers."
        )

    return {
        "dataset_id": dataset_id,
        "export_format": export_format,
        "hdf5_compression": effective_compression,
        "active_episodes": active_episodes,
        "active_frames": active_frames,
        "estimated_bytes": estimated_bytes,
        "warning_threshold_bytes": EXPORT_SIZE_WARNING_BYTES,
        "max_export_bytes": max_export_bytes,
        "available_disk_bytes": available_disk_bytes,
        "exceeds_warning": exceeds_warning,
        "exceeds_limit": exceeds_limit,
        "exceeds_available_disk": exceeds_available_disk,
        "warning_message": warning_message,
        "limit_error_message": limit_error_message,
    }
