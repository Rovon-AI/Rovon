"""Shared ALOHA / ACT HDF5 schema constants, safety checks, sorting, and JPEG helpers."""

from __future__ import annotations

import io
import re
from typing import Any

import h5py
import numpy as np
from PIL import Image

from .import_validation import ImportValidationError

ROVON_HDF5_SCHEMA_VERSION = "1"
DEFAULT_HDF5_IMPORT_FPS = 50.0
DEFAULT_HDF5_JPEG_QUALITY = 90
MAX_HDF5_EPISODES = 10_000
MAX_HDF5_CAMERAS = 16
MAX_HDF5_IMAGE_DIM = 4096
MAX_HDF5_ATTR_JSON_BYTES = 1_048_576  # 1 MiB cap for untrusted JSON metadata attrs

HDF5_EXTENSIONS = frozenset({".hdf5", ".h5"})
LEROBOT_IMAGE_PREFIX = "observation.images."
_SAFE_CAMERA_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
_NATURAL_SORT_RE = re.compile(r"(\d+)")
_JPEG_EOI = b"\xff\xd9"

# Canonical ALOHA / ACT HDF5 dataset path <-> LeRobot v3.0 feature key mapping.
HDF5_TO_LEROBOT_VECTOR_KEYS: tuple[tuple[str, str, str], ...] = (
    ("observations/qpos", "observation.state", "state_names"),
    ("action", "action", "action_names"),
    ("observations/qvel", "observation.velocity", "velocity_names"),
    ("observations/effort", "observation.effort", "effort_names"),
)
LEROBOT_TO_HDF5_VECTOR_KEYS: tuple[tuple[str, str, str], ...] = tuple(
    (lr_key, h5_path, attr_name) for h5_path, lr_key, attr_name in HDF5_TO_LEROBOT_VECTOR_KEYS
)


def natural_sort_key(name: str) -> tuple[tuple[int, int | str], ...]:
    """Build a numeric-aware sort key so ``episode_2.hdf5`` sorts before ``episode_10.hdf5``."""
    parts = _NATURAL_SORT_RE.split(name.lower())
    key: list[tuple[int, int | str]] = []
    for part in parts:
        if not part:
            continue
        if part.isdigit():
            key.append((0, int(part)))
        else:
            key.append((1, part))
    return tuple(key)


def is_hdf5_filename(name: str) -> bool:
    """Return True if ``name`` ends with a supported HDF5 extension (case-insensitive)."""
    lower = name.strip().lower()
    return any(lower.endswith(ext) for ext in HDF5_EXTENSIONS)


def lerobot_to_hdf5_camera_name(camera_key: str) -> str:
    """Convert a LeRobot image feature key into a sanitized ALOHA HDF5 camera name."""
    raw = (
        camera_key[len(LEROBOT_IMAGE_PREFIX) :]
        if camera_key.startswith(LEROBOT_IMAGE_PREFIX)
        else camera_key
    )
    sanitized = _SAFE_CAMERA_NAME_RE.sub("_", raw).strip("._-")
    return sanitized or "camera"


def hdf5_to_lerobot_camera_key(camera_name: str) -> str:
    """Convert an ALOHA HDF5 camera name under ``/observations/images/`` to a LeRobot key."""
    cleaned = camera_name.strip()
    if cleaned.startswith(LEROBOT_IMAGE_PREFIX):
        return cleaned
    return f"{LEROBOT_IMAGE_PREFIX}{cleaned}"


def decode_hdf5_attr_str(raw: Any) -> str | None:
    """Normalize an HDF5 attribute (bytes, numpy scalar, or str) into a stripped string."""
    if raw is None:
        return None
    if isinstance(raw, (bytes, np.bytes_)):
        return raw.decode("utf-8", errors="replace").strip() or None
    if isinstance(raw, np.ndarray) and raw.ndim == 0:
        return decode_hdf5_attr_str(raw.item())
    if isinstance(raw, str):
        return raw.strip() or None
    return str(raw).strip() or None


def assert_safe_hdf5_file(h5f: h5py.File, *, filename: str = "file.hdf5") -> None:
    """Reject ExternalLink, SoftLink, and external-storage datasets to block host file reads."""
    visited_addrs: set[int] = set()
    max_nodes = 10_000
    nodes_seen = 0

    def _walk(group: h5py.Group) -> None:
        nonlocal nodes_seen
        for name in group.keys():
            nodes_seen += 1
            if nodes_seen > max_nodes:
                raise ImportValidationError(
                    f"HDF5 file '{filename}' contains too many objects (max {max_nodes})."
                )
            link = group.get(name, getlink=True)
            if isinstance(link, h5py.ExternalLink):
                raise ImportValidationError(
                    f"HDF5 ExternalLink is not permitted in '{filename}': {group.name}/{name}"
                )
            if isinstance(link, h5py.SoftLink):
                raise ImportValidationError(
                    f"HDF5 SoftLink is not permitted in '{filename}': {group.name}/{name}"
                )

            obj = group.get(name)
            if obj is None:
                continue

            # Guard against hardlink cycles in crafted HDF5 files.
            try:
                addr = int(h5py.h5o.get_info(obj.id).addr)
            except Exception:
                addr = 0
            if addr != 0:
                if addr in visited_addrs:
                    continue
                visited_addrs.add(addr)

            if isinstance(obj, h5py.Dataset):
                if getattr(obj, "external", None):
                    raise ImportValidationError(
                        f"HDF5 external storage dataset is not permitted in '{filename}': {obj.name}"
                    )
            elif isinstance(obj, h5py.Group):
                _walk(obj)

    _walk(h5f)


def encode_rgb_frame_to_jpeg(rgb_array: np.ndarray, quality: int = DEFAULT_HDF5_JPEG_QUALITY) -> bytes:
    """Encode an ``(H, W, 3)`` ``uint8`` RGB numpy frame into JPEG bytes via Pillow."""
    if not (1 <= int(quality) <= 100):
        raise ValueError(f"jpeg_quality must be between 1 and 100, got {quality!r}.")
    buf = io.BytesIO()
    Image.fromarray(rgb_array, mode="RGB").save(buf, format="JPEG", quality=int(quality))
    return buf.getvalue()


def _decode_jpeg_bytes(raw_bytes: bytes, *, swap_bgr_rgb: bool, label: str) -> np.ndarray:
    if not raw_bytes:
        raise ImportValidationError(f"Empty JPEG frame buffer in {label}.")
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            arr = np.asarray(img.convert("RGB"), dtype=np.uint8)
    except Exception as exc:
        raise ImportValidationError(f"Failed to decode JPEG frame in {label}: {exc}") from exc
    if swap_bgr_rgb:
        arr = np.ascontiguousarray(arr[..., ::-1])
    return arr


def _trim_padded_jpeg(raw_row: np.ndarray, compress_len: int | None) -> bytes:
    raw_bytes = raw_row.tobytes()
    if compress_len is not None and 0 < compress_len <= len(raw_bytes):
        return raw_bytes[:compress_len]
    # Fallback when /compress_len is missing or mismatched: slice through the last JPEG EOI marker.
    eoi_pos = raw_bytes.rfind(_JPEG_EOI)
    if eoi_pos >= 0:
        return raw_bytes[: eoi_pos + 2]
    return raw_bytes.rstrip(b"\x00")


def is_vlen_uint8_dataset(ds: h5py.Dataset) -> bool:
    """Return True when ``ds`` stores variable-length 1D ``uint8`` arrays (JPEG bytes)."""
    vlen_dtype = h5py.check_vlen_dtype(ds.dtype)
    return vlen_dtype is not None and np.dtype(vlen_dtype) == np.dtype(np.uint8)


def _decode_bytes_scalar(raw_val: Any, *, compress_len: int | None, label: str) -> bytes:
    if isinstance(raw_val, (bytes, np.bytes_)):
        raw_bytes = bytes(raw_val)
    elif isinstance(raw_val, np.ndarray):
        raw_bytes = raw_val.tobytes()
    else:
        raise ImportValidationError(f"Unsupported byte-string element in {label}: {type(raw_val).__name__}")
    if compress_len is not None and 0 < compress_len <= len(raw_bytes):
        return raw_bytes[:compress_len]
    eoi_pos = raw_bytes.rfind(_JPEG_EOI)
    if eoi_pos >= 0:
        return raw_bytes[: eoi_pos + 2]
    return raw_bytes.rstrip(b"\x00")


def decode_hdf5_camera_frame(
    ds: h5py.Dataset,
    frame_idx: int,
    *,
    compress_len: int | None = None,
    is_compressed: bool = False,
    swap_bgr_rgb: bool = False,
) -> np.ndarray:
    """Decode one frame from an ALOHA HDF5 camera dataset into ``(H, W, 3)`` ``uint8`` RGB.

    Supports all common ALOHA / RoboTwin encodings:
    1. Uncompressed 4D ``uint8``: shape ``(T, H, W, 3)``
    2. ALOHA 2D zero-padded JPEG ``uint8``: shape ``(T, max_len)`` with optional ``compress_len``
    3. Variable-length 1D ``uint8`` JPEG bytes: shape ``(T,)`` with ``vlen=uint8``
    4. Fixed- or variable-length 1D byte string JPEG: shape ``(T,)`` with ``dtype=|S<N>`` or ``object`` bytes
    """
    label = f"{ds.name}[{frame_idx}]"
    if ds.ndim == 4 and ds.shape[3] == 3 and ds.dtype == np.uint8:
        # Tolerate mislabeled attrs["compress"]=True when dataset is actually raw (T, H, W, 3).
        frame = np.asarray(ds[frame_idx], dtype=np.uint8)
        if swap_bgr_rgb:
            frame = np.ascontiguousarray(frame[..., ::-1])
        return frame

    if ds.ndim == 2 and ds.dtype == np.uint8:
        jpeg_bytes = _trim_padded_jpeg(np.asarray(ds[frame_idx], dtype=np.uint8), compress_len)
        return _decode_jpeg_bytes(jpeg_bytes, swap_bgr_rgb=swap_bgr_rgb, label=label)

    if ds.ndim == 1 and is_vlen_uint8_dataset(ds):
        raw = np.asarray(ds[frame_idx], dtype=np.uint8).tobytes()
        return _decode_jpeg_bytes(raw, swap_bgr_rgb=swap_bgr_rgb, label=label)

    if ds.ndim == 1 and ds.dtype.kind in ("S", "O"):
        raw = _decode_bytes_scalar(ds[frame_idx], compress_len=compress_len, label=label)
        return _decode_jpeg_bytes(raw, swap_bgr_rgb=swap_bgr_rgb, label=label)

    raise ImportValidationError(
        f"Unsupported HDF5 image dataset format for {ds.name}: shape={ds.shape}, dtype={ds.dtype}."
    )
