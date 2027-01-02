"""Streaming 2-pass ROS 2 CDR MCAP -> LeRobot v3.0 dataset converter.

Converts one or more ``.mcap`` files (1 ``.mcap`` = 1 episode) into canonical LeRobot v3.0
layout (1 episode = 1 Parquet shard + 1 H.264 MP4 shard per camera) using:
- Strict ``log_time_order=True`` iteration in both passes (safe for non-monotonic storage)
- Intersection window ``[max(first_log_time), min(last_log_time)]`` across mapped topics
- Drift-free integer nanosecond fixed-FPS grid with strict Zero-Order Hold (no linear wrap)
- Lazy image decoding (decoded only on emitted grid ticks, cached across repeated ZOH ticks)
- Recording gap warnings when a topic stalls beyond ``max(1.0s, 10 / fps)``
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any, Literal

import av
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from mcap.reader import make_reader

from .export_parquet import (
    build_v3_episode_schema,
    pool_running_stats,
    write_tasks_parquet,
)
from .export_types import STATS_REL_PATH
from .hdf5_schema import natural_sort_key
from .import_validation import IGNORED_IMPORT_NAMES, ImportValidationError, check_cancelled
from .mcap_schema import (
    DEFAULT_MCAP_IMPORT_FPS,
    MAX_MCAP_CAMERAS,
    MAX_MCAP_EPISODES,
    MAX_MCAP_FRAMES_PER_EPISODE,
    MCAP_GAP_WARNING_MIN_FRAMES,
    MCAP_GAP_WARNING_MIN_SECONDS,
    ROVON_MCAP_SCHEMA_VERSION,
    assert_mcap_magic,
    classify_mcap_topic,
    decode_mcap_image_message,
    extract_joint_state_extras,
    extract_mcap_vector_message,
    inspect_mcap_file,
    is_mcap_filename,
    mcap_topic_to_camera_key,
    normalize_custom_camera_key,
)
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
NS_PER_SECOND = 1_000_000_000

McapActionMode = Literal["topic", "none", "shift_state"]
McapProgressCallback = Callable[[int, int], None]


@dataclass(frozen=True, slots=True)
class McapVectorTopicBinding:
    """Mapping of one ROS 2 numeric vector topic (and field) to a LeRobot feature."""

    topic: str
    field: str | None = None


@dataclass(frozen=True, slots=True)
class McapCameraBinding:
    """Mapping of one ROS 2 color image topic to a LeRobot ``observation.images.<name>`` key."""

    topic: str
    camera_name: str | None = None


@dataclass(frozen=True, slots=True)
class McapImportOptions:
    """Explicit or auto-derived options for converting ROS 2 CDR MCAP files to LeRobot v3.0."""

    fps: float | None = None
    cameras: tuple[McapCameraBinding, ...] = field(default_factory=tuple)
    state_topic: McapVectorTopicBinding | None = None
    action_mode: McapActionMode = "none"
    action_topic: McapVectorTopicBinding | None = None
    include_joint_velocity: bool = False
    include_joint_effort: bool = False
    robot_type: str | None = None
    default_task: str | None = None
    swap_bgr_rgb: bool = False


@dataclass(frozen=True, slots=True)
class _ResolvedMcapMapping:
    fps: float
    cameras: tuple[tuple[str, str], ...]  # (lerobot_cam_key, topic)
    state_topic: McapVectorTopicBinding | None
    action_mode: McapActionMode
    action_topic: McapVectorTopicBinding | None
    include_joint_velocity: bool
    include_joint_effort: bool


@dataclass(frozen=True, slots=True)
class _ValidatedMcapEpisodeSpec:
    path: Path
    t_start_ns: int
    t_end_ns: int
    frame_count: int
    topic_schemas: dict[str, str]
    camera_shapes: dict[str, tuple[int, int]]  # lerobot_cam_key -> (height, width)
    vector_dims: dict[str, int]  # lerobot_feature_key -> dim
    axis_names: dict[str, list[str]]
    warnings: tuple[str, ...]


def discover_mcap_episode_files(source_path: Path, *, preserve_order: bool = False) -> list[Path]:
    """Locate ``.mcap`` episode files from a single file, folder, or single wrapper subfolder."""
    if not source_path.exists():
        raise ImportValidationError(f"MCAP source path does not exist: {source_path.name}")

    if source_path.is_file():
        if not is_mcap_filename(source_path.name):
            raise ImportValidationError(f"Expected a .mcap file, got '{source_path.name}'.")
        return [source_path]

    def _collect(directory: Path) -> list[Path]:
        return [
            p
            for p in directory.iterdir()
            if p.is_file()
            and p.name not in IGNORED_IMPORT_NAMES
            and not p.name.startswith(".")
            and is_mcap_filename(p.name)
        ]

    files = _collect(source_path)
    if not files:
        subdirs = [
            p
            for p in source_path.iterdir()
            if p.is_dir() and p.name not in IGNORED_IMPORT_NAMES and not p.name.startswith(".")
        ]
        if len(subdirs) == 1:
            files = _collect(subdirs[0])

    if not files:
        raise ImportValidationError(
            "No .mcap episode files found at the source root or inside a single top-level folder."
        )
    if len(files) > MAX_MCAP_EPISODES:
        raise ImportValidationError(
            f"Too many MCAP episode files ({len(files)}); maximum allowed is {MAX_MCAP_EPISODES}."
        )
    if not preserve_order:
        files.sort(key=lambda p: natural_sort_key(p.name))
    return files


def _resolve_mapping(first_file: Path, options: McapImportOptions) -> _ResolvedMcapMapping:
    has_explicit_mapping = bool(options.cameras) or options.state_topic is not None or options.action_topic is not None
    if has_explicit_mapping:
        fps = float(options.fps) if options.fps and options.fps > 0 else DEFAULT_MCAP_IMPORT_FPS
        if not (0 < fps <= 1000.0):
            raise ImportValidationError(f"fps must be between 0 and 1000, got {fps!r}.")
        cameras_in = options.cameras
        state_topic = options.state_topic
        action_mode: McapActionMode = options.action_mode
        action_topic = options.action_topic
    else:
        inspected = inspect_mcap_file(first_file)
        if inspected.suggested_mapping is None:
            raise ImportValidationError(
                f"Could not derive a topic mapping from '{first_file.name}'. Please select topics explicitly."
            )
        sug = inspected.suggested_mapping
        fps = float(options.fps) if options.fps and options.fps > 0 else sug.fps
        if not (0 < fps <= 1000.0):
            raise ImportValidationError(f"fps must be between 0 and 1000, got {fps!r}.")
        cameras_in = tuple(McapCameraBinding(topic=t) for t in sug.camera_topics)
        state_topic = (
            McapVectorTopicBinding(topic=sug.state_topic, field=sug.state_field)
            if sug.state_topic
            else None
        )
        action_mode = options.action_mode if options.action_mode != "none" else (
            "topic" if sug.action_topic else "none"
        )
        action_topic = (
            McapVectorTopicBinding(topic=sug.action_topic, field=sug.action_field)
            if (action_mode == "topic" and sug.action_topic)
            else None
        )

    if len(cameras_in) > MAX_MCAP_CAMERAS:
        raise ImportValidationError(f"Too many cameras selected ({len(cameras_in)}); maximum is {MAX_MCAP_CAMERAS}.")

    if action_mode == "shift_state" and state_topic is None:
        raise ImportValidationError(
            "action_mode='shift_state' requires an observation.state topic to be selected."
        )
    if action_mode == "topic" and action_topic is None:
        raise ImportValidationError(
            "action_mode='topic' requires an action topic to be selected."
        )
    if not cameras_in and state_topic is None and action_mode != "topic":
        raise ImportValidationError(
            "At least one camera topic or numeric state/action topic must be selected."
        )

    used_cam_names: set[str] = set()
    cam_pairs: list[tuple[str, str]] = []
    seen_cam_topics: set[str] = set()
    for binding in cameras_in:
        topic = binding.topic.strip()
        if not topic:
            raise ImportValidationError("Camera topic name cannot be empty.")
        if topic in seen_cam_topics:
            raise ImportValidationError(f"Duplicate camera topic selected: '{topic}'.")
        seen_cam_topics.add(topic)
        if binding.camera_name and binding.camera_name.strip():
            cam_key = normalize_custom_camera_key(binding.camera_name, topic, used_cam_names)
        else:
            cam_key = mcap_topic_to_camera_key(topic, used_names=used_cam_names)
        cam_pairs.append((cam_key, topic))

    cam_pairs.sort(key=lambda pair: pair[0])
    return _ResolvedMcapMapping(
        fps=fps,
        cameras=tuple(cam_pairs),
        state_topic=state_topic,
        action_mode=action_mode,
        action_topic=action_topic if action_mode == "topic" else None,
        include_joint_velocity=bool(options.include_joint_velocity),
        include_joint_effort=bool(options.include_joint_effort),
    )


def _mapped_topics_list(mapping: _ResolvedMcapMapping) -> list[str]:
    topics: set[str] = {topic for _, topic in mapping.cameras}
    if mapping.state_topic is not None:
        topics.add(mapping.state_topic.topic)
    if mapping.action_topic is not None:
        topics.add(mapping.action_topic.topic)
    return sorted(topics)


def _pass1_validate_episode(
    path: Path,
    mapping: _ResolvedMcapMapping,
    options: McapImportOptions,
) -> _ValidatedMcapEpisodeSpec:
    """Pass 1: scan ``log_time`` bounds, gaps, and validate the first message of each mapped topic."""
    assert_mcap_magic(path)
    mapped_topics = _mapped_topics_list(mapping)
    cam_topic_to_key = {topic: cam_key for cam_key, topic in mapping.cameras}

    first_ts: dict[str, int] = {}
    last_ts: dict[str, int] = {}
    max_gap_ns: dict[str, int] = {}
    topic_schemas: dict[str, str] = {}
    topic_encodings: dict[str, str] = {}
    sample_payloads: dict[str, bytes] = {}

    try:
        with path.open("rb") as fp:
            reader = make_reader(fp)
            for schema, channel, message in reader.iter_messages(
                topics=mapped_topics,
                log_time_order=True,
            ):
                topic = str(channel.topic)
                lt = int(message.log_time)
                if topic not in first_ts:
                    first_ts[topic] = lt
                    last_ts[topic] = lt
                    max_gap_ns[topic] = 0
                    topic_schemas[topic] = str(schema.name) if schema is not None else ""
                    topic_encodings[topic] = str(channel.message_encoding or "")
                    sample_payloads[topic] = bytes(message.data)
                else:
                    gap = lt - last_ts[topic]
                    if gap > max_gap_ns[topic]:
                        max_gap_ns[topic] = gap
                    last_ts[topic] = lt
    except ImportValidationError:
        raise
    except Exception as exc:
        raise ImportValidationError(f"Failed to scan MCAP file '{path.name}': {exc}") from exc

    missing = [t for t in mapped_topics if t not in first_ts]
    if missing:
        raise ImportValidationError(
            f"MCAP file '{path.name}' is missing required mapped topic(s): {', '.join(missing)}."
        )

    # Validate explicit bindings strictly (unselected depth/custom topics were already filtered out).
    camera_shapes: dict[str, tuple[int, int]] = {}
    for cam_key, topic in mapping.cameras:
        category, _, warning = classify_mcap_topic(topic_schemas[topic], topic_encodings[topic], topic)
        if category != "camera":
            raise ImportValidationError(
                f"Topic '{topic}' in '{path.name}' is not a supported color camera topic. {warning or ''}".strip()
            )
        rgb = decode_mcap_image_message(
            topic_schemas[topic],
            sample_payloads[topic],
            topic=topic,
            swap_bgr_rgb=options.swap_bgr_rgb,
        )
        camera_shapes[cam_key] = (int(rgb.shape[0]), int(rgb.shape[1]))

    vector_dims: dict[str, int] = {}
    axis_names: dict[str, list[str]] = {}
    warnings: list[str] = []

    if mapping.state_topic is not None:
        s_topic = mapping.state_topic.topic
        category, _, warning = classify_mcap_topic(topic_schemas[s_topic], topic_encodings[s_topic], s_topic)
        if category != "vector":
            raise ImportValidationError(
                f"State topic '{s_topic}' in '{path.name}' is not a supported numeric vector topic. {warning or ''}".strip()
            )
        vec, names = extract_mcap_vector_message(
            topic_schemas[s_topic],
            sample_payloads[s_topic],
            topic=s_topic,
            field=mapping.state_topic.field,
        )
        vector_dims["observation.state"] = int(vec.size)
        if names:
            axis_names["observation.state"] = names

        if topic_schemas[s_topic] == "sensor_msgs/msg/JointState":
            vel, eff = extract_joint_state_extras(
                sample_payloads[s_topic],
                expected_dim=int(vec.size),
                want_velocity=mapping.include_joint_velocity,
                want_effort=mapping.include_joint_effort,
            )
            if mapping.include_joint_velocity:
                if vel is not None:
                    vector_dims["observation.velocity"] = int(vel.size)
                    if names:
                        axis_names["observation.velocity"] = list(names)
                else:
                    warnings.append(
                        f"'{path.name}': JointState velocity is empty or length-mismatched on '{s_topic}'; skipped."
                    )
            if mapping.include_joint_effort:
                if eff is not None:
                    vector_dims["observation.effort"] = int(eff.size)
                    if names:
                        axis_names["observation.effort"] = list(names)
                else:
                    warnings.append(
                        f"'{path.name}': JointState effort is empty or length-mismatched on '{s_topic}'; skipped."
                    )

    if mapping.action_mode == "topic" and mapping.action_topic is not None:
        a_topic = mapping.action_topic.topic
        category, _, warning = classify_mcap_topic(topic_schemas[a_topic], topic_encodings[a_topic], a_topic)
        if category != "vector":
            raise ImportValidationError(
                f"Action topic '{a_topic}' in '{path.name}' is not a supported numeric vector topic. {warning or ''}".strip()
            )
        vec, names = extract_mcap_vector_message(
            topic_schemas[a_topic],
            sample_payloads[a_topic],
            topic=a_topic,
            field=mapping.action_topic.field,
        )
        vector_dims["action"] = int(vec.size)
        if names:
            axis_names["action"] = names
    elif mapping.action_mode == "shift_state":
        vector_dims["action"] = vector_dims["observation.state"]
        if "observation.state" in axis_names:
            axis_names["action"] = list(axis_names["observation.state"])

    t_start_ns = max(first_ts[t] for t in mapped_topics)
    t_end_ns = min(last_ts[t] for t in mapped_topics)
    if t_end_ns < t_start_ns:
        raise ImportValidationError(
            f"MCAP file '{path.name}' has no overlapping log_time interval across the selected topics."
        )

    span_ns = t_end_ns - t_start_ns
    frame_count = int((span_ns * mapping.fps) // NS_PER_SECOND) + 1
    if frame_count <= 0:
        raise ImportValidationError(f"MCAP file '{path.name}' produced 0 frames after intersection resampling.")
    if frame_count > MAX_MCAP_FRAMES_PER_EPISODE:
        raise ImportValidationError(
            f"MCAP file '{path.name}' would produce {frame_count} frames at {mapping.fps} fps "
            f"(max {MAX_MCAP_FRAMES_PER_EPISODE}). Lower fps or split the recording."
        )

    # Report significant gaps inside the recording so users can spot dropped streams held by ZOH.
    gap_threshold_s = max(MCAP_GAP_WARNING_MIN_SECONDS, MCAP_GAP_WARNING_MIN_FRAMES / mapping.fps)
    for topic in mapped_topics:
        gap_s = max_gap_ns[topic] / float(NS_PER_SECOND)
        if gap_s >= gap_threshold_s:
            label = cam_topic_to_key.get(topic, topic)
            warnings.append(
                f"'{path.name}': detected a {gap_s:.2f}s message gap on '{label}' "
                "(values were held via zero-order hold)."
            )

    return _ValidatedMcapEpisodeSpec(
        path=path,
        t_start_ns=t_start_ns,
        t_end_ns=t_end_ns,
        frame_count=frame_count,
        topic_schemas=topic_schemas,
        camera_shapes=camera_shapes,
        vector_dims=vector_dims,
        axis_names=axis_names,
        warnings=tuple(warnings),
    )


def _compute_array_stats(arr: np.ndarray) -> tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
    if arr.ndim != 2 or arr.shape[0] == 0:
        return None
    dim = arr.shape[1]
    arr64 = arr.astype(np.float64, copy=False)
    finite_mask = np.isfinite(arr64)
    counts = finite_mask.sum(axis=0)
    if not np.all(counts == arr64.shape[0]):
        col_min = np.zeros(dim, dtype=np.float64)
        col_max = np.zeros(dim, dtype=np.float64)
        col_mean = np.zeros(dim, dtype=np.float64)
        col_m2 = np.zeros(dim, dtype=np.float64)
        for d in range(dim):
            valid = arr64[finite_mask[:, d], d]
            if valid.size == 0:
                continue
            col_min[d] = float(valid.min())
            col_max[d] = float(valid.max())
            col_mean[d] = float(valid.mean())
            col_m2[d] = float(np.sum((valid - col_mean[d]) ** 2))
        if int(counts.min()) == 0:
            return None
        return int(counts.min()), col_min, col_max, col_mean, col_m2
    col_mean = arr64.mean(axis=0)
    col_m2 = np.sum((arr64 - col_mean) ** 2, axis=0)
    return arr64.shape[0], arr64.min(axis=0), arr64.max(axis=0), col_mean, col_m2


def _finalize_stats_json(
    running: dict[str, tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray]],
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, (count, min_v, max_v, mean_v, m2_v) in running.items():
        if count <= 0:
            continue
        std_v = np.sqrt(np.maximum(m2_v / count, 0.0))

        def _safe_list(vec: np.ndarray) -> list[float]:
            return [float(x) if np.isfinite(x) else 0.0 for x in vec.tolist()]

        out[key] = {
            "min": _safe_list(min_v),
            "max": _safe_list(max_v),
            "mean": _safe_list(mean_v),
            "std": _safe_list(std_v),
            "count": [int(count)],
        }
    return out


def _open_mp4_encoder(
    dst_path: Path,
    *,
    width: int,
    height: int,
    fps: float,
) -> tuple[av.container.OutputContainer, av.video.stream.VideoStream]:
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    stream_rate = to_stream_rate(fps)
    container = av.open(str(dst_path), mode="w")
    stream = container.add_stream(EXPORT_VIDEO_CODEC, rate=stream_rate)
    stream.width = width
    stream.height = height
    stream.pix_fmt = EXPORT_PIX_FMT
    stream.options = {
        "preset": EXPORT_X264_PRESET,
        "crf": EXPORT_X264_CRF,
        "g": str(EXPORT_GOP_SIZE),
        "bf": "0",
    }
    stream.time_base = Fraction(1, stream_rate) if isinstance(stream_rate, int) else Fraction(stream_rate.denominator, stream_rate.numerator)
    return container, stream


def _encode_rgb_frame(
    container: av.container.OutputContainer,
    stream: av.video.stream.VideoStream,
    rgb: np.ndarray,
    frame_idx: int,
) -> None:
    video_frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
    video_frame.pts = frame_idx
    for packet in stream.encode(video_frame):
        container.mux(packet)


def _close_mp4_encoder(
    container: av.container.OutputContainer,
    stream: av.video.stream.VideoStream,
) -> None:
    for packet in stream.encode():
        container.mux(packet)
    container.close()


def _grid_time_ns(t_start_ns: int, frame_idx: int, fps: float) -> int:
    return t_start_ns + round((frame_idx * NS_PER_SECOND) / fps)


def _build_features_dict(
    mapping: _ResolvedMcapMapping,
    ref_spec: _ValidatedMcapEpisodeSpec,
) -> dict[str, Any]:
    features: dict[str, Any] = {
        "timestamp": {"dtype": "float32", "shape": [1], "names": None},
        "frame_index": {"dtype": "int64", "shape": [1], "names": None},
        "episode_index": {"dtype": "int64", "shape": [1], "names": None},
        "index": {"dtype": "int64", "shape": [1], "names": None},
        "task_index": {"dtype": "int64", "shape": [1], "names": None},
    }
    for lr_key, dim in ref_spec.vector_dims.items():
        names = ref_spec.axis_names.get(lr_key)
        features[lr_key] = {
            "dtype": "float32",
            "shape": [dim],
            "names": names if (names and len(names) == dim) else [f"axis_{i}" for i in range(dim)],
        }
    for cam_key, _ in mapping.cameras:
        h, w = ref_spec.camera_shapes[cam_key]
        features[cam_key] = {
            "dtype": "video",
            "shape": [h, w, 3],
            "names": ["height", "width", "channels"],
            "info": {
                "video.height": h,
                "video.width": w,
                "video.codec": "h264",
                "video.pix_fmt": EXPORT_PIX_FMT,
                "video.fps": mapping.fps,
                "video.channels": 3,
                "has_audio": False,
            },
        }
    return features


def _convert_single_episode(
    ep_idx: int,
    spec: _ValidatedMcapEpisodeSpec,
    mapping: _ResolvedMcapMapping,
    options: McapImportOptions,
    dst_root: Path,
    *,
    dataset_index_offset: int,
    task_idx: int,
    cancel_event: threading.Event | None,
) -> tuple[dict[str, Any], dict[str, tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray]]]:
    """Pass 2: stream ``log_time_order=True`` messages with strict ZOH and lazy image decoding."""
    chunk_idx = ep_idx // DEFAULT_CHUNK_SIZE
    file_idx = ep_idx % DEFAULT_CHUNK_SIZE
    data_rel = DEFAULT_DATA_PATH.format(chunk_index=chunk_idx, file_index=file_idx)
    data_path = dst_root / data_rel
    data_path.parent.mkdir(parents=True, exist_ok=True)

    cam_topic_to_key = {topic: cam_key for cam_key, topic in mapping.cameras}
    mapped_topics = _mapped_topics_list(mapping)
    ep_len = spec.frame_count
    fps = mapping.fps

    # Allocate compact float32 matrices only for mapped vector features.
    vec_buffers: dict[str, np.ndarray] = {
        lr_key: np.empty((ep_len, dim), dtype=np.float32)
        for lr_key, dim in spec.vector_dims.items()
    }
    has_joint_vel = "observation.velocity" in vec_buffers
    has_joint_eff = "observation.effort" in vec_buffers

    encoders: dict[str, tuple[av.container.OutputContainer, av.video.stream.VideoStream]] = {}
    video_rel_paths: dict[str, str] = {}
    for cam_key, _ in mapping.cameras:
        h, w = spec.camera_shapes[cam_key]
        vid_rel = DEFAULT_VIDEO_PATH.format(video_key=cam_key, chunk_index=chunk_idx, file_index=file_idx)
        video_rel_paths[cam_key] = vid_rel
        encoders[cam_key] = _open_mp4_encoder(dst_root / vid_rel, width=w, height=h, fps=fps)

    # Latest raw payloads held per topic (O(num_topics) RAM; decoded lazily on grid emit).
    latest_raw: dict[str, tuple[int, bytes]] = {}
    decoded_cam_cache: dict[str, tuple[int, np.ndarray]] = {}
    decoded_vec_cache: dict[str, tuple[int, np.ndarray, np.ndarray | None, np.ndarray | None]] = {}
    seq_counter = 0

    next_frame = 0
    next_grid_ns = _grid_time_ns(spec.t_start_ns, 0, fps)

    def _emit_tick(frame_idx: int) -> None:
        check_cancelled(cancel_event)
        for cam_key, topic in mapping.cameras:
            seq_id, raw_data = latest_raw[topic]
            cached = decoded_cam_cache.get(cam_key)
            if cached is None or cached[0] != seq_id:
                rgb = decode_mcap_image_message(
                    spec.topic_schemas[topic],
                    raw_data,
                    topic=topic,
                    swap_bgr_rgb=options.swap_bgr_rgb,
                )
                expected_h, expected_w = spec.camera_shapes[cam_key]
                if rgb.shape[0] != expected_h or rgb.shape[1] != expected_w:
                    raise ImportValidationError(
                        f"MCAP '{spec.path.name}' camera '{topic}' changed resolution mid-episode "
                        f"({rgb.shape[1]}x{rgb.shape[0]} vs {expected_w}x{expected_h})."
                    )
                cached = (seq_id, rgb)
                decoded_cam_cache[cam_key] = cached
            container, stream = encoders[cam_key]
            _encode_rgb_frame(container, stream, cached[1], frame_idx)

        if mapping.state_topic is not None:
            s_topic = mapping.state_topic.topic
            seq_id, raw_data = latest_raw[s_topic]
            cached_vec = decoded_vec_cache.get("observation.state")
            if cached_vec is None or cached_vec[0] != seq_id:
                vec, _ = extract_mcap_vector_message(
                    spec.topic_schemas[s_topic],
                    raw_data,
                    topic=s_topic,
                    field=mapping.state_topic.field,
                )
                if vec.size != spec.vector_dims["observation.state"]:
                    raise ImportValidationError(
                        f"MCAP '{spec.path.name}' topic '{s_topic}' changed dimension mid-episode "
                        f"({vec.size} vs {spec.vector_dims['observation.state']})."
                    )
                vel, eff = (None, None)
                if has_joint_vel or has_joint_eff:
                    vel, eff = extract_joint_state_extras(
                        raw_data,
                        expected_dim=int(vec.size),
                        want_velocity=has_joint_vel,
                        want_effort=has_joint_eff,
                    )
                cached_vec = (seq_id, vec, vel, eff)
                decoded_vec_cache["observation.state"] = cached_vec
            vec_buffers["observation.state"][frame_idx] = cached_vec[1]
            if has_joint_vel:
                vec_buffers["observation.velocity"][frame_idx] = (
                    cached_vec[2] if cached_vec[2] is not None else np.nan
                )
            if has_joint_eff:
                vec_buffers["observation.effort"][frame_idx] = (
                    cached_vec[3] if cached_vec[3] is not None else np.nan
                )

        if mapping.action_mode == "topic" and mapping.action_topic is not None:
            a_topic = mapping.action_topic.topic
            seq_id, raw_data = latest_raw[a_topic]
            cached_act = decoded_vec_cache.get("action")
            if cached_act is None or cached_act[0] != seq_id:
                vec, _ = extract_mcap_vector_message(
                    spec.topic_schemas[a_topic],
                    raw_data,
                    topic=a_topic,
                    field=mapping.action_topic.field,
                )
                if vec.size != spec.vector_dims["action"]:
                    raise ImportValidationError(
                        f"MCAP '{spec.path.name}' topic '{a_topic}' changed dimension mid-episode "
                        f"({vec.size} vs {spec.vector_dims['action']})."
                    )
                cached_act = (seq_id, vec, None, None)
                decoded_vec_cache["action"] = cached_act
            vec_buffers["action"][frame_idx] = cached_act[1]

    try:
        with spec.path.open("rb") as fp:
            reader = make_reader(fp)
            for _schema, channel, message in reader.iter_messages(
                topics=mapped_topics,
                log_time_order=True,
            ):
                lt = int(message.log_time)
                while next_frame < ep_len and lt > next_grid_ns:
                    if len(latest_raw) == len(mapped_topics):
                        _emit_tick(next_frame)
                        next_frame += 1
                        if next_frame < ep_len:
                            next_grid_ns = _grid_time_ns(spec.t_start_ns, next_frame, fps)
                    else:
                        break
                if next_frame >= ep_len:
                    break
                seq_counter += 1
                latest_raw[str(channel.topic)] = (seq_counter, bytes(message.data))

        while next_frame < ep_len:
            _emit_tick(next_frame)
            next_frame += 1

        for cam_key in list(encoders.keys()):
            container, stream = encoders.pop(cam_key)
            _close_mp4_encoder(container, stream)
    except BaseException:
        for container, _stream in encoders.values():
            try:
                container.close()
            except Exception:
                pass
        raise

    if mapping.action_mode == "shift_state":
        state_arr = vec_buffers["observation.state"]
        action_arr = vec_buffers["action"]
        if ep_len > 1:
            action_arr[:-1] = state_arr[1:]
        action_arr[-1] = state_arr[-1]

    frame_indices = np.arange(ep_len, dtype=np.int64)
    timestamps = (frame_indices / fps).astype(np.float32)
    global_indices = frame_indices + dataset_index_offset
    ep_indices = np.full(ep_len, ep_idx, dtype=np.int64)
    task_indices = np.full(ep_len, task_idx, dtype=np.int64)

    table_cols: dict[str, pa.Array] = {}
    ep_stats: dict[str, tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
    for lr_key, arr in vec_buffers.items():
        dim = arr.shape[1]
        table_cols[lr_key] = pa.FixedSizeListArray.from_arrays(pa.array(arr.reshape(-1), type=pa.float32()), dim)
        st = _compute_array_stats(arr)
        if st is not None:
            ep_stats[lr_key] = st

    table_cols["timestamp"] = pa.array(timestamps, type=pa.float32())
    table_cols["frame_index"] = pa.array(frame_indices, type=pa.int64())
    table_cols["episode_index"] = pa.array(ep_indices, type=pa.int64())
    table_cols["index"] = pa.array(global_indices, type=pa.int64())
    table_cols["task_index"] = pa.array(task_indices, type=pa.int64())

    pq.write_table(pa.table(table_cols), data_path)

    meta_chunk = ep_idx // EPISODE_META_SHARD_SIZE
    meta_file = ep_idx % EPISODE_META_SHARD_SIZE
    task_text = (options.default_task or "").strip() or spec.path.stem
    ep_row: dict[str, Any] = {
        "episode_index": ep_idx,
        "tasks": [task_text],
        "length": ep_len,
        "data/chunk_index": chunk_idx,
        "data/file_index": file_idx,
        "dataset_from_index": dataset_index_offset,
        "dataset_to_index": dataset_index_offset + ep_len,
        "meta/episodes/chunk_index": meta_chunk,
        "meta/episodes/file_index": meta_file,
    }
    for cam_key, _ in mapping.cameras:
        ep_row[f"videos/{cam_key}/chunk_index"] = chunk_idx
        ep_row[f"videos/{cam_key}/file_index"] = file_idx
        ep_row[f"videos/{cam_key}/from_timestamp"] = 0.0
        ep_row[f"videos/{cam_key}/to_timestamp"] = float(ep_len) / float(fps)

    # Keep cam_topic_to_key referenced cleanly for diagnostics if needed.
    _ = cam_topic_to_key
    return ep_row, ep_stats


def _write_episode_metadata_shards(dst_root: Path, episode_rows: Sequence[dict[str, Any]], video_keys: list[str]) -> None:
    schema = build_v3_episode_schema(video_keys)
    by_shard: dict[tuple[int, int], list[dict[str, Any]]] = {}
    for row in episode_rows:
        key = (int(row["meta/episodes/chunk_index"]), int(row["meta/episodes/file_index"]))
        by_shard.setdefault(key, []).append(row)
    for (mc, mf), rows in sorted(by_shard.items()):
        rel = V3_EPISODES_PATH_TEMPLATE.format(chunk_index=mc, file_index=mf)
        out_path = dst_root / rel
        out_path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(pa.Table.from_pylist(rows, schema=schema), out_path)


def convert_mcap_to_v3(
    episode_files: Sequence[Path],
    dst_root: Path,
    options: McapImportOptions,
    *,
    progress_callback: McapProgressCallback | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]], dict[int, list[dict[str, Any]]], list[str]]:
    """Convert ROS 2 CDR ``.mcap`` episodes into a canonical LeRobot v3.0 dataset directory."""
    if not episode_files:
        raise ImportValidationError("At least one .mcap episode file is required.")
    if len(episode_files) > MAX_MCAP_EPISODES:
        raise ImportValidationError(
            f"Too many MCAP episode files ({len(episode_files)}); maximum is {MAX_MCAP_EPISODES}."
        )

    mapping = _resolve_mapping(episode_files[0], options)
    specs: list[_ValidatedMcapEpisodeSpec] = []
    warnings: list[str] = []

    for path in episode_files:
        check_cancelled(cancel_event)
        spec = _pass1_validate_episode(path, mapping, options)
        specs.append(spec)
        warnings.extend(spec.warnings)

    ref = specs[0]
    for spec in specs[1:]:
        if set(spec.camera_shapes.keys()) != set(ref.camera_shapes.keys()):
            raise ImportValidationError(
                f"Camera set mismatch in '{spec.path.name}' compared to '{ref.path.name}'."
            )
        for cam_key, shape in ref.camera_shapes.items():
            if spec.camera_shapes[cam_key] != shape:
                raise ImportValidationError(
                    f"Camera '{cam_key}' resolution mismatch in '{spec.path.name}': "
                    f"{spec.camera_shapes[cam_key]} vs {shape}."
                )
        if set(spec.vector_dims.keys()) != set(ref.vector_dims.keys()):
            raise ImportValidationError(
                f"Vector feature mismatch in '{spec.path.name}' compared to '{ref.path.name}'."
            )
        for lr_key, dim in ref.vector_dims.items():
            if spec.vector_dims[lr_key] != dim:
                raise ImportValidationError(
                    f"Feature '{lr_key}' dimension mismatch in '{spec.path.name}': "
                    f"{spec.vector_dims[lr_key]} vs {dim}."
                )

    dst_root.mkdir(parents=True, exist_ok=True)
    ordered_tasks: list[str] = []
    task_to_idx: dict[str, int] = {}
    episode_rows: list[dict[str, Any]] = []
    running_stats: dict[str, tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
    dataset_index_offset = 0

    total = len(specs)
    for ep_idx, spec in enumerate(specs):
        check_cancelled(cancel_event)
        task_text = (options.default_task or "").strip() or spec.path.stem
        if task_text not in task_to_idx:
            task_to_idx[task_text] = len(ordered_tasks)
            ordered_tasks.append(task_text)

        ep_row, ep_stats = _convert_single_episode(
            ep_idx,
            spec,
            mapping,
            options,
            dst_root,
            dataset_index_offset=dataset_index_offset,
            task_idx=task_to_idx[task_text],
            cancel_event=cancel_event,
        )
        episode_rows.append(ep_row)
        dataset_index_offset += spec.frame_count
        for lr_key, st in ep_stats.items():
            running_stats[lr_key] = pool_running_stats(running_stats.get(lr_key), st)
        if progress_callback is not None:
            progress_callback(ep_idx + 1, total)

    video_keys = [cam_key for cam_key, _ in mapping.cameras]
    write_tasks_parquet(dst_root, ordered_tasks)
    _write_episode_metadata_shards(dst_root, episode_rows, video_keys)

    stats_path = dst_root / STATS_REL_PATH
    stats_path.parent.mkdir(parents=True, exist_ok=True)
    stats_payload = _finalize_stats_json(running_stats)
    stats_path.write_text(json.dumps(stats_payload, indent=2, allow_nan=False), encoding="utf-8")

    info: dict[str, Any] = {
        "codebase_version": V3_CONVERTED_VERSION,
        "robot_type": (options.robot_type or "").strip() or "unknown",
        "total_episodes": len(episode_rows),
        "total_frames": dataset_index_offset,
        "total_tasks": len(ordered_tasks),
        "chunks_size": DEFAULT_CHUNK_SIZE,
        "data_files_size_in_mb": 100,
        "video_files_size_in_mb": 200,
        "fps": int(mapping.fps) if float(mapping.fps).is_integer() else float(mapping.fps),
        "splits": {"train": f"0:{len(episode_rows)}"},
        "data_path": DEFAULT_DATA_PATH,
        "video_path": DEFAULT_VIDEO_PATH,
        "features": _build_features_dict(mapping, ref),
        "rovon_mcap": {
            "schema_version": ROVON_MCAP_SCHEMA_VERSION,
            "encoding": "cdr",
            "time_source": "log_time",
            "interpolation": "zoh",
            "action_mode": mapping.action_mode,
            "cameras": {cam_key: topic for cam_key, topic in mapping.cameras},
            "state_topic": mapping.state_topic.topic if mapping.state_topic else None,
            "action_topic": mapping.action_topic.topic if mapping.action_topic else None,
        },
    }
    info_path = dst_root / INFO_REL_PATH
    info_path.parent.mkdir(parents=True, exist_ok=True)
    info_path.write_text(json.dumps(info, indent=2, allow_nan=False), encoding="utf-8")

    return info, episode_rows, {}, warnings
