"""Streaming ALOHA / ACT HDF5 -> LeRobot v3.0 dataset converter.

Converts one or more ``episode_*.hdf5`` files into canonical LeRobot v3.0 layout
(1 episode = 1 Parquet shard + 1 H.264 MP4 shard per camera) with full round-trip
preservation of ``fps``, ``robot_type``, ``task``, ``subtasks``, ``sim``, and axis names.
"""

from __future__ import annotations

import json
import logging
import threading
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import h5py
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from .export_parquet import (
    build_v3_episode_schema,
    pool_running_stats,
    write_tasks_parquet,
)
from .export_types import STATS_REL_PATH, SUBTASKS_REL_PATH
from .hdf5_schema import (
    DEFAULT_HDF5_IMPORT_FPS,
    HDF5_TO_LEROBOT_VECTOR_KEYS,
    MAX_HDF5_ATTR_JSON_BYTES,
    MAX_HDF5_CAMERAS,
    MAX_HDF5_EPISODES,
    MAX_HDF5_IMAGE_DIM,
    assert_safe_hdf5_file,
    decode_hdf5_attr_str,
    decode_hdf5_camera_frame,
    hdf5_to_lerobot_camera_key,
    is_hdf5_filename,
    natural_sort_key,
)
from .import_validation import IGNORED_IMPORT_NAMES, ImportValidationError, check_cancelled
from .scanner_metadata import DEFAULT_CHUNK_SIZE, DEFAULT_DATA_PATH, DEFAULT_VIDEO_PATH, INFO_REL_PATH
from .video_export import (
    EXPORT_GOP_SIZE,
    EXPORT_PIX_FMT,
    EXPORT_VIDEO_CODEC,
    EXPORT_X264_CRF,
    EXPORT_X264_PRESET,
    to_stream_rate,
)

logger = logging.getLogger(__name__)

V3_CONVERTED_VERSION = "v3.0"
V3_EPISODES_PATH_TEMPLATE = "meta/episodes/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet"
EPISODE_META_SHARD_SIZE = 1000

Hdf5ProgressCallback = Callable[[int, int], None]


@dataclass(frozen=True, slots=True)
class Hdf5ImportOptions:
    """User-supplied fallback options when ALOHA HDF5 files omit metadata attributes."""

    fps: float = DEFAULT_HDF5_IMPORT_FPS
    robot_type: str | None = None
    default_task: str | None = None
    swap_bgr_rgb: bool = False


@dataclass(frozen=True, slots=True)
class _ValidatedEpisodeSpec:
    path: Path
    length: int
    task_text: str
    subtasks: list[dict[str, Any]]
    is_compressed: bool
    compress_len_cameras: list[str]
    camera_shapes: dict[str, tuple[int, int]]  # lerobot_cam_key -> (height, width)
    vector_dims: dict[str, int]  # lerobot_feature_key -> dim
    fps: float | None
    robot_type: str | None
    sim: bool | None
    axis_names: dict[str, list[str]]


def is_hdf5_dataset_dir(root: Path) -> bool:
    """Return True when ``root`` contains no ``meta/info.json`` and holds ``.hdf5``/``.h5`` files."""
    if not root.is_dir() or (root / INFO_REL_PATH).is_file():
        return False

    def _has_hdf5_directly(directory: Path) -> bool:
        for entry in directory.iterdir():
            if entry.name in IGNORED_IMPORT_NAMES or entry.name.startswith("."):
                continue
            if entry.is_file() and is_hdf5_filename(entry.name):
                return True
        return False

    if _has_hdf5_directly(root):
        return True

    subdirs = [
        p
        for p in root.iterdir()
        if p.is_dir() and p.name not in IGNORED_IMPORT_NAMES and not p.name.startswith(".")
    ]
    if len(subdirs) == 1 and not (subdirs[0] / INFO_REL_PATH).is_file():
        return _has_hdf5_directly(subdirs[0])
    return False


def discover_hdf5_episode_files(source_path: Path, *, preserve_order: bool = False) -> list[Path]:
    """Locate ``.hdf5``/``.h5`` episode files from a single file, folder, or wrapper subfolder."""
    if not source_path.exists():
        raise ImportValidationError(f"HDF5 source path does not exist: {source_path.name}")

    if source_path.is_file():
        if not is_hdf5_filename(source_path.name):
            raise ImportValidationError(
                f"Expected an .hdf5 or .h5 file, got '{source_path.name}'."
            )
        return [source_path]

    files = [
        p
        for p in source_path.iterdir()
        if p.is_file()
        and p.name not in IGNORED_IMPORT_NAMES
        and not p.name.startswith(".")
        and is_hdf5_filename(p.name)
    ]
    if not files:
        subdirs = [
            p
            for p in source_path.iterdir()
            if p.is_dir() and p.name not in IGNORED_IMPORT_NAMES and not p.name.startswith(".")
        ]
        if len(subdirs) == 1:
            files = [
                p
                for p in subdirs[0].iterdir()
                if p.is_file()
                and p.name not in IGNORED_IMPORT_NAMES
                and not p.name.startswith(".")
                and is_hdf5_filename(p.name)
            ]

    if not files:
        raise ImportValidationError(
            "No .hdf5 or .h5 episode files found at the source root or inside a single top-level folder."
        )
    if len(files) > MAX_HDF5_EPISODES:
        raise ImportValidationError(
            f"Too many HDF5 episode files ({len(files)}); maximum allowed is {MAX_HDF5_EPISODES}."
        )
    if not preserve_order:
        files.sort(key=lambda p: natural_sort_key(p.name))
    return files


def _parse_json_str_list_attr(raw: Any, expected_dim: int) -> list[str] | None:
    text = decode_hdf5_attr_str(raw)
    if not text or len(text.encode("utf-8")) > MAX_HDF5_ATTR_JSON_BYTES:
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    if isinstance(parsed, list) and len(parsed) == expected_dim:
        return [str(item) for item in parsed]
    return None


def _parse_subtasks_attr(raw: Any, ep_length: int) -> list[dict[str, Any]]:
    text = decode_hdf5_attr_str(raw)
    if not text or len(text.encode("utf-8")) > MAX_HDF5_ATTR_JSON_BYTES:
        return []
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return []
    if not isinstance(parsed, list):
        return []

    subtasks: list[dict[str, Any]] = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        start = item.get("start_frame")
        end = item.get("end_frame")
        label = str(item.get("label", "")).strip()
        if (
            not isinstance(start, int)
            or isinstance(start, bool)
            or not isinstance(end, int)
            or isinstance(end, bool)
        ):
            continue
        if start < 0 or end <= start or end > ep_length:
            continue
        subtasks.append(
            {
                "id": str(uuid.uuid4()),
                "start_frame": start,
                "end_frame": end,
                "label": label,
            }
        )
    subtasks.sort(key=lambda s: (s["start_frame"], s["end_frame"]))
    # Verify subtasks match Rovon's contiguous [0..ep_length) invariant; skip if malformed/gapped.
    cursor = 0
    for item in subtasks:
        if item["start_frame"] != cursor:
            logger.warning("Ignoring non-contiguous HDF5 subtasks attr (gap/overlap at frame %d).", cursor)
            return []
        cursor = item["end_frame"]
    if subtasks and cursor != ep_length:
        logger.warning("Ignoring HDF5 subtasks attr ending at %d instead of episode length %d.", cursor, ep_length)
        return []
    return subtasks


def _parse_positive_float_attr(raw: Any) -> float | None:
    if raw is None:
        return None
    try:
        val = float(raw.item() if isinstance(raw, np.ndarray) and raw.ndim == 0 else raw)
    except (TypeError, ValueError):
        return None
    if np.isfinite(val) and val > 0 and val <= 1000.0:
        return val
    return None


def _parse_bool_attr(raw: Any) -> bool | None:
    if raw is None:
        return None
    if isinstance(raw, (bool, np.bool_)):
        return bool(raw)
    if isinstance(raw, (int, np.integer)):
        return bool(raw)
    if isinstance(raw, np.ndarray) and raw.ndim == 0:
        return _parse_bool_attr(raw.item())
    if isinstance(raw, (str, bytes, np.bytes_)):
        text = decode_hdf5_attr_str(raw)
        if text is None:
            return None
        if text.lower() in ("true", "1", "yes"):
            return True
        if text.lower() in ("false", "0", "no"):
            return False
    return None


def _resolve_compress_len_row(
    h5f: h5py.File,
    cam_name: str,
    cam_names_sorted: list[str],
    compress_len_cameras: list[str],
) -> np.ndarray | None:
    if "compress_len" not in h5f or not isinstance(h5f["compress_len"], h5py.Dataset):
        return None
    cl_ds = h5f["compress_len"]
    if cl_ds.ndim != 2:
        return None
    order = compress_len_cameras if compress_len_cameras else cam_names_sorted
    if cam_name not in order:
        return None
    idx = order.index(cam_name)
    if idx >= cl_ds.shape[0]:
        return None
    raw_row = np.asarray(cl_ds[idx], dtype=np.float64)
    # Guard against NaN/Inf/negative values in float32 compress_len (seen in real ALOHA datasets).
    sanitized = np.where(np.isfinite(raw_row) & (raw_row > 0), raw_row, 0.0)
    return sanitized.astype(np.int64)


def _validate_single_hdf5(
    path: Path,
    options: Hdf5ImportOptions,
) -> _ValidatedEpisodeSpec:
    try:
        h5f = h5py.File(path, "r")
    except Exception as exc:
        raise ImportValidationError(f"Failed to open HDF5 file '{path.name}': {exc}") from exc

    with h5f:
        assert_safe_hdf5_file(h5f, filename=path.name)

        vector_dims: dict[str, int] = {}
        ep_length: int | None = None
        axis_names: dict[str, list[str]] = {}

        for h5_path, lr_key, attr_name in HDF5_TO_LEROBOT_VECTOR_KEYS:
            if h5_path not in h5f:
                continue
            ds = h5f[h5_path]
            if not isinstance(ds, h5py.Dataset) or ds.ndim not in (1, 2):
                raise ImportValidationError(
                    f"'{path.name}' dataset '/{h5_path}' must be a 1D or 2D numeric array."
                )
            if not (np.issubdtype(ds.dtype, np.number) or np.issubdtype(ds.dtype, np.bool_)):
                raise ImportValidationError(
                    f"'{path.name}' dataset '/{h5_path}' must have a numeric dtype, got {ds.dtype}."
                )
            rows = int(ds.shape[0])
            dim = 1 if ds.ndim == 1 else int(ds.shape[1])
            if rows <= 0 or dim <= 0:
                raise ImportValidationError(
                    f"'{path.name}' dataset '/{h5_path}' has empty shape {ds.shape}."
                )
            if ep_length is None:
                ep_length = rows
            elif rows != ep_length:
                raise ImportValidationError(
                    f"'{path.name}' frame count mismatch: '/{h5_path}' has {rows} frames, expected {ep_length}."
                )
            vector_dims[lr_key] = dim
            names = _parse_json_str_list_attr(h5f.attrs.get(attr_name), dim)
            if names:
                axis_names[lr_key] = names

        if "observation.state" not in vector_dims and "action" not in vector_dims:
            raise ImportValidationError(
                f"'{path.name}' must contain '/observations/qpos' and/or '/action' (ALOHA/ACT HDF5 format)."
            )
        assert ep_length is not None

        is_compressed = bool(_parse_bool_attr(h5f.attrs.get("compress")) or False)
        raw_cl_cams = _parse_json_str_list_attr(
            h5f.attrs.get("compress_len_cameras"),
            len(h5f["observations/images"].keys())
            if "observations/images" in h5f and isinstance(h5f["observations/images"], h5py.Group)
            else 0,
        )
        compress_len_cameras = raw_cl_cams or []

        camera_shapes: dict[str, tuple[int, int]] = {}
        if "observations/images" in h5f:
            img_group = h5f["observations/images"]
            if not isinstance(img_group, h5py.Group):
                raise ImportValidationError(
                    f"'{path.name}' '/observations/images' must be an HDF5 group."
                )
            cam_names = sorted(img_group.keys())
            if len(cam_names) > MAX_HDF5_CAMERAS:
                raise ImportValidationError(
                    f"'{path.name}' has {len(cam_names)} cameras (max {MAX_HDF5_CAMERAS})."
                )
            for cam_name in cam_names:
                cam_ds = img_group[cam_name]
                if not isinstance(cam_ds, h5py.Dataset):
                    raise ImportValidationError(
                        f"'{path.name}' camera '/observations/images/{cam_name}' is not a dataset."
                    )
                if int(cam_ds.shape[0]) != ep_length:
                    raise ImportValidationError(
                        f"'{path.name}' camera '{cam_name}' has {cam_ds.shape[0]} frames, expected {ep_length}."
                    )
                cl_row = _resolve_compress_len_row(h5f, cam_name, cam_names, compress_len_cameras)
                first_len = int(cl_row[0]) if cl_row is not None and len(cl_row) > 0 else None
                sample = decode_hdf5_camera_frame(
                    cam_ds,
                    0,
                    compress_len=first_len,
                    is_compressed=is_compressed,
                    swap_bgr_rgb=False,
                )
                height, width = int(sample.shape[0]), int(sample.shape[1])
                if height <= 0 or width <= 0 or height > MAX_HDF5_IMAGE_DIM or width > MAX_HDF5_IMAGE_DIM:
                    raise ImportValidationError(
                        f"'{path.name}' camera '{cam_name}' has unsupported resolution {width}x{height}."
                    )
                if (width % 2) != 0 or (height % 2) != 0:
                    raise ImportValidationError(
                        f"'{path.name}' camera '{cam_name}' has odd resolution {width}x{height}; "
                        "H.264 yuv420p encoding requires even width and height."
                    )
                camera_shapes[hdf5_to_lerobot_camera_key(cam_name)] = (height, width)

        attr_task = decode_hdf5_attr_str(h5f.attrs.get("task")) or decode_hdf5_attr_str(
            h5f.attrs.get("language_instruction")
        )
        effective_task = (
            attr_task
            or (options.default_task.strip() if options.default_task and options.default_task.strip() else None)
            or "(unlabeled task)"
        )
        subtasks = _parse_subtasks_attr(h5f.attrs.get("subtasks"), ep_length)

        return _ValidatedEpisodeSpec(
            path=path,
            length=ep_length,
            task_text=effective_task,
            subtasks=subtasks,
            is_compressed=is_compressed,
            compress_len_cameras=compress_len_cameras,
            camera_shapes=camera_shapes,
            vector_dims=vector_dims,
            fps=_parse_positive_float_attr(h5f.attrs.get("fps")),
            robot_type=decode_hdf5_attr_str(h5f.attrs.get("robot_type")),
            sim=_parse_bool_attr(h5f.attrs.get("sim")),
            axis_names=axis_names,
        )


def _validate_all_episodes(
    episode_files: Sequence[Path],
    options: Hdf5ImportOptions,
    cancel_event: threading.Event | None,
) -> tuple[list[_ValidatedEpisodeSpec], float, str | None, bool, dict[str, tuple[int, int]], dict[str, int], dict[str, list[str]]]:
    specs: list[_ValidatedEpisodeSpec] = []
    for path in episode_files:
        check_cancelled(cancel_event)
        specs.append(_validate_single_hdf5(path, options))

    ref = specs[0]
    ref_cams = set(ref.camera_shapes.keys())
    ref_vecs = set(ref.vector_dims.keys())
    for spec in specs[1:]:
        if set(spec.camera_shapes.keys()) != ref_cams:
            raise ImportValidationError(
                f"Inconsistent camera keys between '{ref.path.name}' and '{spec.path.name}'."
            )
        for cam_key, shape in ref.camera_shapes.items():
            if spec.camera_shapes[cam_key] != shape:
                raise ImportValidationError(
                    f"Inconsistent resolution for camera '{cam_key}' between "
                    f"'{ref.path.name}' ({shape[1]}x{shape[0]}) and "
                    f"'{spec.path.name}' ({spec.camera_shapes[cam_key][1]}x{spec.camera_shapes[cam_key][0]})."
                )
        if set(spec.vector_dims.keys()) != ref_vecs:
            raise ImportValidationError(
                f"Inconsistent feature keys between '{ref.path.name}' and '{spec.path.name}'."
            )
        for feat_key, dim in ref.vector_dims.items():
            if spec.vector_dims[feat_key] != dim:
                raise ImportValidationError(
                    f"Inconsistent dimension for '{feat_key}' between '{ref.path.name}' ({dim}) "
                    f"and '{spec.path.name}' ({spec.vector_dims[feat_key]})."
                )

    effective_fps = next((s.fps for s in specs if s.fps is not None), None) or float(options.fps)
    if not np.isfinite(effective_fps) or effective_fps <= 0:
        raise ImportValidationError(f"Invalid FPS value: {effective_fps!r}")
    effective_robot_type = (
        next((s.robot_type for s in specs if s.robot_type), None)
        or (options.robot_type.strip() if options.robot_type and options.robot_type.strip() else None)
    )
    sim_flag = next((s.sim for s in specs if s.sim is not None), False)
    axis_names: dict[str, list[str]] = {}
    for spec in specs:
        for k, names in spec.axis_names.items():
            axis_names.setdefault(k, names)
    return specs, effective_fps, effective_robot_type, bool(sim_flag), ref.camera_shapes, ref.vector_dims, axis_names


def _encode_episode_camera_mp4(
    ds: h5py.Dataset,
    dst_path: Path,
    *,
    width: int,
    height: int,
    fps: float,
    cl_row: np.ndarray | None,
    is_compressed: bool,
    swap_bgr_rgb: bool,
    cancel_event: threading.Event | None,
) -> None:
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    rate = to_stream_rate(fps)
    out_time_base = Fraction(1) / rate
    num_frames = int(ds.shape[0])

    out_container = av.open(str(dst_path), mode="w", options={"movflags": "faststart"})
    try:
        out_stream = out_container.add_stream(EXPORT_VIDEO_CODEC, rate=rate)
        out_stream.width = width
        out_stream.height = height
        out_stream.pix_fmt = EXPORT_PIX_FMT
        out_stream.time_base = out_time_base
        out_stream.options = {
            "g": str(EXPORT_GOP_SIZE),
            "keyint_min": str(EXPORT_GOP_SIZE),
            "sc_threshold": "0",
            "bf": "0",
            "preset": EXPORT_X264_PRESET,
            "crf": EXPORT_X264_CRF,
        }

        for frame_idx in range(num_frames):
            check_cancelled(cancel_event)
            c_len = int(cl_row[frame_idx]) if cl_row is not None and frame_idx < len(cl_row) else None
            rgb = decode_hdf5_camera_frame(
                ds,
                frame_idx,
                compress_len=c_len,
                is_compressed=is_compressed,
                swap_bgr_rgb=swap_bgr_rgb,
            )
            av_frame = av.VideoFrame.from_ndarray(rgb, format="rgb24").reformat(
                width=width, height=height, format=EXPORT_PIX_FMT
            )
            av_frame.pts = frame_idx
            av_frame.time_base = out_time_base
            for pkt in out_stream.encode(av_frame):
                out_container.mux(pkt)

        for pkt in out_stream.encode():
            out_container.mux(pkt)
    finally:
        out_container.close()


def _write_episode_parquet(
    h5f: h5py.File,
    dst_path: Path,
    *,
    ep_idx: int,
    ep_len: int,
    global_frame_offset: int,
    task_idx: int,
    fps: float,
    vector_dims: dict[str, int],
    running_stats: dict[str, tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None],
) -> None:
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    arrays: dict[str, pa.Array] = {}
    fields: list[pa.Field] = []

    for h5_path, lr_key, _attr in HDF5_TO_LEROBOT_VECTOR_KEYS:
        if lr_key not in vector_dims:
            continue
        dim = vector_dims[lr_key]
        raw = np.asarray(h5f[h5_path][:], dtype=np.float32)
        if raw.ndim == 1:
            raw = raw.reshape(ep_len, 1)
        flat = pa.array(raw.reshape(-1), type=pa.float32())
        vec_type = pa.list_(pa.float32(), dim)
        arrays[lr_key] = pa.FixedSizeListArray.from_arrays(flat, dim)
        fields.append(pa.field(lr_key, vec_type))

        f64 = raw.astype(np.float64)
        finite_mask = np.isfinite(f64)
        if np.all(finite_mask):
            ep_min = np.min(f64, axis=0)
            ep_max = np.max(f64, axis=0)
            ep_mean = np.mean(f64, axis=0)
            ep_m2 = np.sum((f64 - ep_mean) ** 2, axis=0)
            running_stats[lr_key] = pool_running_stats(
                running_stats.get(lr_key), (ep_len, ep_min, ep_max, ep_mean, ep_m2)
            )
        elif np.any(finite_mask):
            # Preserve NaN/Inf data rows in Parquet while keeping meta/stats.json valid RFC 8259 JSON.
            safe_f64 = np.where(finite_mask, f64, np.nan)
            with np.errstate(invalid="ignore"):
                ep_min = np.nan_to_num(np.nanmin(safe_f64, axis=0), nan=0.0, posinf=0.0, neginf=0.0)
                ep_max = np.nan_to_num(np.nanmax(safe_f64, axis=0), nan=0.0, posinf=0.0, neginf=0.0)
                ep_mean = np.nan_to_num(np.nanmean(safe_f64, axis=0), nan=0.0, posinf=0.0, neginf=0.0)
                ep_m2 = np.nan_to_num(np.nansum((safe_f64 - ep_mean) ** 2, axis=0), nan=0.0, posinf=0.0, neginf=0.0)
            running_stats[lr_key] = pool_running_stats(
                running_stats.get(lr_key), (ep_len, ep_min, ep_max, ep_mean, ep_m2)
            )

    frame_indices = np.arange(ep_len, dtype=np.int64)
    timestamps = (frame_indices / float(fps)).astype(np.float32)
    global_indices = frame_indices + global_frame_offset
    ep_indices = np.full(ep_len, ep_idx, dtype=np.int64)
    task_indices = np.full(ep_len, task_idx, dtype=np.int64)

    scalar_cols = (
        ("timestamp", pa.array(timestamps, type=pa.float32()), pa.float32()),
        ("frame_index", pa.array(frame_indices, type=pa.int64()), pa.int64()),
        ("episode_index", pa.array(ep_indices, type=pa.int64()), pa.int64()),
        ("index", pa.array(global_indices, type=pa.int64()), pa.int64()),
        ("task_index", pa.array(task_indices, type=pa.int64()), pa.int64()),
    )
    for col_name, arr, arrow_t in scalar_cols:
        arrays[col_name] = arr
        fields.append(pa.field(col_name, arrow_t))

    table = pa.Table.from_arrays([arrays[f.name] for f in fields], schema=pa.schema(fields))
    pq.write_table(table, dst_path, compression="snappy")


def _write_v3_episode_metadata_shards(
    dst_root: Path,
    episode_rows: list[dict[str, Any]],
    video_keys: list[str],
    chunks_size: int,
) -> None:
    ep_schema = build_v3_episode_schema(video_keys)
    schema_fields = list(ep_schema)
    for shard_idx, start in enumerate(range(0, len(episode_rows), EPISODE_META_SHARD_SIZE)):
        chunk_idx = shard_idx // chunks_size
        file_idx = shard_idx % chunks_size
        shard_rows = episode_rows[start : start + EPISODE_META_SHARD_SIZE]
        columns: dict[str, list[Any]] = {field.name: [] for field in schema_fields}
        for row in shard_rows:
            row["meta/episodes/chunk_index"] = chunk_idx
            row["meta/episodes/file_index"] = file_idx
            for field in schema_fields:
                columns[field.name].append(row[field.name])
        out_path = dst_root / V3_EPISODES_PATH_TEMPLATE.format(chunk_index=chunk_idx, file_index=file_idx)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.Table.from_pydict(columns, schema=ep_schema), out_path, compression="snappy")


def _write_subtasks_parquet(
    dst_root: Path,
    subtasks_by_ep_index: dict[int, list[dict[str, Any]]],
) -> None:
    rows: list[dict[str, Any]] = []
    for ep_idx in sorted(subtasks_by_ep_index.keys()):
        for sub_idx, sub in enumerate(subtasks_by_ep_index[ep_idx]):
            rows.append(
                {
                    "episode_index": ep_idx,
                    "subtask_index": sub_idx,
                    "start_frame": int(sub["start_frame"]),
                    "end_frame": int(sub["end_frame"]),
                    "label": str(sub.get("label", "")),
                }
            )
    if not rows:
        return
    out_path = dst_root / SUBTASKS_REL_PATH
    out_path.parent.mkdir(parents=True, exist_ok=True)
    table = pa.table(
        {
            "episode_index": pa.array([r["episode_index"] for r in rows], type=pa.int64()),
            "subtask_index": pa.array([r["subtask_index"] for r in rows], type=pa.int64()),
            "start_frame": pa.array([r["start_frame"] for r in rows], type=pa.int64()),
            "end_frame": pa.array([r["end_frame"] for r in rows], type=pa.int64()),
            "label": pa.array([r["label"] for r in rows], type=pa.string()),
        }
    )
    pq.write_table(table, out_path)


def convert_hdf5_to_v3(
    episode_files: Sequence[Path],
    dst_root: Path,
    options: Hdf5ImportOptions,
    *,
    cancel_event: threading.Event | None = None,
    on_progress: Hdf5ProgressCallback | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], dict[int, list[dict[str, Any]]]]:
    """Validate and stream-convert ALOHA / ACT HDF5 episodes into LeRobot v3.0 layout."""
    if not episode_files:
        raise ImportValidationError("No HDF5 episode files provided for conversion.")

    (
        specs,
        fps,
        robot_type,
        sim_flag,
        camera_shapes,
        vector_dims,
        axis_names,
    ) = _validate_all_episodes(episode_files, options, cancel_event)

    dst_root.mkdir(parents=True, exist_ok=True)
    chunks_size = DEFAULT_CHUNK_SIZE
    video_keys = sorted(camera_shapes.keys())
    task_to_idx: dict[str, int] = {}
    ordered_tasks: list[str] = []
    episode_rows: list[dict[str, Any]] = []
    subtasks_by_ep_index: dict[int, list[dict[str, Any]]] = {}
    running_stats: dict[str, tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None] = {}
    total_frames = 0
    max_chunk_index = 0
    total_episodes = len(specs)

    for ep_idx, spec in enumerate(specs):
        check_cancelled(cancel_event)
        chunk_idx = ep_idx // chunks_size
        file_idx = ep_idx % chunks_size
        max_chunk_index = max(max_chunk_index, chunk_idx)

        if spec.task_text not in task_to_idx:
            task_to_idx[spec.task_text] = len(ordered_tasks)
            ordered_tasks.append(spec.task_text)
        task_idx = task_to_idx[spec.task_text]

        row_dict: dict[str, Any] = {
            "episode_index": ep_idx,
            "tasks": [spec.task_text],
            "length": spec.length,
            "data/chunk_index": chunk_idx,
            "data/file_index": file_idx,
            "dataset_from_index": total_frames,
            "dataset_to_index": total_frames + spec.length,
        }

        with h5py.File(spec.path, "r") as h5f:
            _write_episode_parquet(
                h5f,
                dst_root / DEFAULT_DATA_PATH.format(chunk_index=chunk_idx, file_index=file_idx),
                ep_idx=ep_idx,
                ep_len=spec.length,
                global_frame_offset=total_frames,
                task_idx=task_idx,
                fps=fps,
                vector_dims=vector_dims,
                running_stats=running_stats,
            )

            if video_keys:
                img_group = h5f["observations/images"]
                cam_names_sorted = sorted(img_group.keys())
                duration_s = spec.length / float(fps)
                for cam_name in cam_names_sorted:
                    cam_key = hdf5_to_lerobot_camera_key(cam_name)
                    height, width = camera_shapes[cam_key]
                    cl_row = _resolve_compress_len_row(
                        h5f, cam_name, cam_names_sorted, spec.compress_len_cameras
                    )
                    dst_video = dst_root / DEFAULT_VIDEO_PATH.format(
                        video_key=cam_key,
                        chunk_index=chunk_idx,
                        file_index=file_idx,
                    )
                    _encode_episode_camera_mp4(
                        img_group[cam_name],
                        dst_video,
                        width=width,
                        height=height,
                        fps=fps,
                        cl_row=cl_row,
                        is_compressed=spec.is_compressed,
                        swap_bgr_rgb=options.swap_bgr_rgb,
                        cancel_event=cancel_event,
                    )
                    row_dict[f"videos/{cam_key}/chunk_index"] = chunk_idx
                    row_dict[f"videos/{cam_key}/file_index"] = file_idx
                    row_dict[f"videos/{cam_key}/from_timestamp"] = 0.0
                    row_dict[f"videos/{cam_key}/to_timestamp"] = duration_s

        if spec.subtasks:
            subtasks_by_ep_index[ep_idx] = spec.subtasks

        total_frames += spec.length
        episode_rows.append(row_dict)
        if on_progress is not None:
            on_progress(ep_idx + 1, total_episodes)

    write_tasks_parquet(dst_root, ordered_tasks)
    _write_v3_episode_metadata_shards(dst_root, episode_rows, video_keys, chunks_size)
    _write_subtasks_parquet(dst_root, subtasks_by_ep_index)

    fps_val: int | float = int(fps) if float(fps).is_integer() else float(fps)
    features: dict[str, Any] = {}
    for feat_key, dim in vector_dims.items():
        features[feat_key] = {
            "dtype": "float32",
            "shape": [dim],
            "names": axis_names.get(feat_key) or [f"axis_{i}" for i in range(dim)],
        }
    for cam_key in video_keys:
        height, width = camera_shapes[cam_key]
        features[cam_key] = {
            "dtype": "video",
            "shape": [height, width, 3],
            "names": ["height", "width", "channels"],
            "info": {
                "video.height": height,
                "video.width": width,
                "video.codec": "h264",
                "video.pix_fmt": EXPORT_PIX_FMT,
                "video.fps": fps_val,
                "video.channels": 3,
            },
        }
    features["timestamp"] = {"dtype": "float32", "shape": [1], "names": None}
    features["frame_index"] = {"dtype": "int64", "shape": [1], "names": None}
    features["episode_index"] = {"dtype": "int64", "shape": [1], "names": None}
    features["index"] = {"dtype": "int64", "shape": [1], "names": None}
    features["task_index"] = {"dtype": "int64", "shape": [1], "names": None}

    info: dict[str, Any] = {
        "codebase_version": V3_CONVERTED_VERSION,
        "robot_type": robot_type,
        "total_episodes": total_episodes,
        "total_frames": total_frames,
        "total_tasks": len(ordered_tasks),
        "total_chunks": max_chunk_index + 1,
        "total_videos": len(video_keys) * total_episodes,
        "chunks_size": chunks_size,
        "fps": fps_val,
        "splits": {"train": f"0:{total_episodes}"},
        "data_path": DEFAULT_DATA_PATH,
        "video_path": DEFAULT_VIDEO_PATH if video_keys else None,
        "features": features,
        "rovon_hdf5": {"sim": sim_flag},
    }
    (dst_root / "meta").mkdir(parents=True, exist_ok=True)
    (dst_root / INFO_REL_PATH).write_text(json.dumps(info, indent=2) + "\n", encoding="utf-8")

    stats_payload: dict[str, Any] = {}
    for feat_key, running in running_stats.items():
        if running is None:
            continue
        count, agg_min, agg_max, agg_mean, agg_m2 = running
        std_arr = np.sqrt(np.maximum(0.0, agg_m2 / count))
        stats_payload[feat_key] = {
            "min": np.nan_to_num(agg_min, nan=0.0, posinf=0.0, neginf=0.0).tolist(),
            "max": np.nan_to_num(agg_max, nan=0.0, posinf=0.0, neginf=0.0).tolist(),
            "mean": np.nan_to_num(agg_mean, nan=0.0, posinf=0.0, neginf=0.0).tolist(),
            "std": np.nan_to_num(std_arr, nan=0.0, posinf=0.0, neginf=0.0).tolist(),
            "count": [count],
        }
    if stats_payload:
        (dst_root / STATS_REL_PATH).write_text(
            json.dumps(stats_payload, indent=2, allow_nan=False) + "\n", encoding="utf-8"
        )

    return info, episode_rows, subtasks_by_ep_index
