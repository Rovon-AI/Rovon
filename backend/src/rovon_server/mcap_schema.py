"""ROS 2 CDR MCAP schema validation, Summary inspection, and message decoding helpers.

Zero native ROS 2 runtime dependencies: uses pure-Python ``mcap`` (MIT) and ``rosbags``
(Apache-2.0) with the built-in ``Stores.ROS2_JAZZY`` typestore. Only ``cdr`` encoding and
standard ROS 2 message definitions are supported in v1; unselected depth, PointCloud2,
``/tf``, and custom ``.msg``/``.idl`` topics are reported as ``unsupported`` and skipped.
"""

from __future__ import annotations

import io
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from mcap.reader import make_reader
from PIL import Image as PilImage
from rosbags.typesys import Stores, get_typestore

from .import_validation import ImportValidationError

MCAP_MAGIC = b"\x89MCAP0\r\n"
MCAP_FILE_EXTENSIONS = (".mcap",)
DEFAULT_MCAP_IMPORT_FPS = 30.0
STANDARD_FPS_CANDIDATES: tuple[float, ...] = (10.0, 15.0, 20.0, 24.0, 25.0, 30.0, 50.0, 60.0, 100.0, 120.0)

MAX_MCAP_EPISODES = 10_000
MAX_MCAP_CAMERAS = 16
MAX_MCAP_IMAGE_DIM = 4096
MAX_MCAP_MESSAGE_BYTES = 64 * 1024 * 1024  # 64 MiB per single CDR message
MAX_MCAP_FRAMES_PER_EPISODE = 1_000_000
MAX_INSPECT_SUMMARY_BYTES = 8 * 1024 * 1024  # 8 MiB tail slice cap for summary inspect
MAX_UNINDEXED_SCAN_MESSAGES = 20_000

MCAP_GAP_WARNING_MIN_SECONDS = 1.0
MCAP_GAP_WARNING_MIN_FRAMES = 10

ROVON_MCAP_SCHEMA_VERSION = "1.0"

SUPPORTED_RAW_IMAGE_ENCODINGS = frozenset({"rgb8", "bgr8", "rgba8", "bgra8", "mono8"})
SUPPORTED_CAMERA_SCHEMAS = frozenset({
    "sensor_msgs/msg/Image",
    "sensor_msgs/msg/CompressedImage",
})
SUPPORTED_VECTOR_FIELDS: dict[str, tuple[str, ...]] = {
    "sensor_msgs/msg/JointState": ("position", "velocity", "effort"),
    "std_msgs/msg/Float32MultiArray": ("data",),
    "std_msgs/msg/Float64MultiArray": ("data",),
    "std_msgs/msg/Int32MultiArray": ("data",),
    "geometry_msgs/msg/Twist": ("twist",),
    "geometry_msgs/msg/TwistStamped": ("twist",),
    "geometry_msgs/msg/Pose": ("pose",),
    "geometry_msgs/msg/PoseStamped": ("pose",),
    "trajectory_msgs/msg/JointTrajectoryPoint": ("positions", "velocities", "efforts"),
}
TWIST_AXIS_NAMES: tuple[str, ...] = ("linear_x", "linear_y", "linear_z", "angular_x", "angular_y", "angular_z")
POSE_AXIS_NAMES: tuple[str, ...] = ("pos_x", "pos_y", "pos_z", "ori_x", "ori_y", "ori_z", "ori_w")

_DEPTH_TOPIC_TOKENS = ("depth", "aligned_depth", "disparity", "compresseddepth")
_STATE_TOPIC_HINTS = ("/follower/joint_states", "/puppet/joint_states", "/joint_states")
_ACTION_TOPIC_HINTS = ("/leader/joint_states", "/master/joint_states", "/action", "/actions", "/cmd_vel")

_CAM_SUFFIX_TOKENS = frozenset({"image", "image_raw", "image_rect", "image_rect_color", "image_color", "compressed", "color"})
_NON_ALNUM_RE = re.compile(r"[^a-z0-9_]+")
_MULTI_UNDERSCORE_RE = re.compile(r"_+")

_TYPESTORE = get_typestore(Stores.ROS2_JAZZY)


class TailSliceInsufficientError(OSError):
    """Raised when reading an MCAP Summary requires bytes before the uploaded tail slice."""


@dataclass(frozen=True, slots=True)
class McapTopicInfo:
    """Inspected metadata for one MCAP channel/topic."""

    topic: str
    schema_name: str
    message_encoding: str
    message_count: int
    category: str  # "camera" | "vector" | "unsupported"
    supported_fields: tuple[str, ...] = ()
    estimated_hz: float | None = None
    duration_s: float | None = None
    warning: str | None = None


@dataclass(frozen=True, slots=True)
class McapSuggestedMappingInfo:
    """Auto-suggested topic-to-LeRobot mapping derived from inspected MCAP topics."""

    fps: float
    camera_topics: tuple[str, ...]
    state_topic: str | None
    state_field: str | None
    action_mode: str  # "topic" | "none" | "shift_state"
    action_topic: str | None
    action_field: str | None


@dataclass(frozen=True, slots=True)
class McapInspectInfo:
    """Full inspection outcome returned for summary slices, uploaded sessions, or local files."""

    filename: str
    has_summary: bool
    duration_s: float | None
    message_count: int | None
    topics: tuple[McapTopicInfo, ...]
    suggested_mapping: McapSuggestedMappingInfo | None
    warnings: tuple[str, ...]


def is_mcap_filename(name: str) -> bool:
    """Return True if ``name`` ends with ``.mcap`` (case-insensitive)."""
    lower = name.lower()
    return any(lower.endswith(ext) for ext in MCAP_FILE_EXTENSIONS)


def assert_mcap_magic(path: Path) -> None:
    """Verify the leading 8-byte MCAP magic header before parsing."""
    try:
        with path.open("rb") as fp:
            header = fp.read(len(MCAP_MAGIC))
    except OSError as exc:
        raise ImportValidationError(f"Failed to read MCAP file '{path.name}': {exc}") from exc
    if header != MCAP_MAGIC:
        raise ImportValidationError(f"File '{path.name}' is not a valid MCAP file (invalid magic header).")


def mcap_topic_to_camera_key(topic: str, *, used_names: set[str] | None = None) -> str:
    """Normalize a ROS 2 image topic path into a LeRobot ``observation.images.<name>`` key."""
    parts = [p.strip().lower() for p in topic.strip("/").split("/") if p.strip()]
    cleaned = [p for p in parts if p not in _CAM_SUFFIX_TOKENS]
    if not cleaned:
        cleaned = parts or ["camera"]
    # Collapse adjacent duplicate segments (e.g. /camera/camera/color/image_raw -> camera).
    deduped: list[str] = []
    for seg in cleaned:
        if not deduped or deduped[-1] != seg:
            deduped.append(seg)
    raw_name = "_".join(deduped)
    raw_name = _NON_ALNUM_RE.sub("_", raw_name)
    raw_name = _MULTI_UNDERSCORE_RE.sub("_", raw_name).strip("_") or "camera"
    if raw_name[0].isdigit():
        raw_name = f"cam_{raw_name}"

    name = raw_name
    if used_names is not None:
        idx = 2
        while name in used_names:
            name = f"{raw_name}_{idx}"
            idx += 1
        used_names.add(name)
    return f"observation.images.{name}"


def normalize_custom_camera_key(camera_name: str, fallback_topic: str, used_names: set[str]) -> str:
    """Sanitize a user-supplied camera short name or fall back to normalized topic name."""
    candidate = camera_name.strip().lower()
    if candidate.startswith("observation.images."):
        candidate = candidate[len("observation.images.") :]
    candidate = _NON_ALNUM_RE.sub("_", candidate)
    candidate = _MULTI_UNDERSCORE_RE.sub("_", candidate).strip("_")
    if not candidate:
        return mcap_topic_to_camera_key(fallback_topic, used_names=used_names)
    if candidate[0].isdigit():
        candidate = f"cam_{candidate}"
    name = candidate
    idx = 2
    while name in used_names:
        name = f"{candidate}_{idx}"
        idx += 1
    used_names.add(name)
    return f"observation.images.{name}"


def _looks_like_depth_topic(topic: str) -> bool:
    lower = topic.lower()
    return any(tok in lower for tok in _DEPTH_TOPIC_TOKENS)


def _snap_suggested_fps(hz: float | None) -> float:
    if hz is None or not np.isfinite(hz) or hz <= 0:
        return DEFAULT_MCAP_IMPORT_FPS
    closest = min(STANDARD_FPS_CANDIDATES, key=lambda c: abs(c - hz))
    if abs(closest - hz) <= max(2.0, closest * 0.2):
        return closest
    return round(min(max(hz, 1.0), 120.0), 2)


def classify_mcap_topic(schema_name: str, message_encoding: str, topic: str) -> tuple[str, tuple[str, ...], str | None]:
    """Classify a channel as ``camera``, ``vector``, or ``unsupported`` for v1 ROS 2 CDR import."""
    if message_encoding.lower() != "cdr":
        return "unsupported", (), f"Unsupported message encoding '{message_encoding}' (only ROS 2 CDR is supported)."
    if schema_name in SUPPORTED_CAMERA_SCHEMAS:
        if _looks_like_depth_topic(topic):
            return "unsupported", (), "Depth/disparity image topic skipped by default; not supported in v1."
        return "camera", (), None
    if schema_name in SUPPORTED_VECTOR_FIELDS:
        return "vector", SUPPORTED_VECTOR_FIELDS[schema_name], None
    return "unsupported", (), f"Schema '{schema_name or 'unknown'}' is not supported in v1."


def decode_ros2_cdr_message(schema_name: str, data: bytes) -> Any:
    """Deserialize one ROS 2 CDR payload using the built-in Jazzy standard typestore."""
    if len(data) > MAX_MCAP_MESSAGE_BYTES:
        raise ImportValidationError(
            f"MCAP message for '{schema_name}' exceeds maximum size ({MAX_MCAP_MESSAGE_BYTES} bytes)."
        )
    if schema_name not in _TYPESTORE.types:
        raise ImportValidationError(
            f"Unsupported ROS 2 schema '{schema_name}'. Only standard ROS 2 message types are supported in v1."
        )
    try:
        return _TYPESTORE.deserialize_cdr(data, schema_name)
    except Exception as exc:
        raise ImportValidationError(
            f"Failed to deserialize ROS 2 CDR message '{schema_name}': {exc}"
        ) from exc


def decode_mcap_image_message(
    schema_name: str,
    data: bytes,
    *,
    topic: str,
    swap_bgr_rgb: bool = False,
) -> np.ndarray:
    """Decode a ``sensor_msgs/msg/Image`` or ``CompressedImage`` CDR message to RGB ``uint8``."""
    msg = decode_ros2_cdr_message(schema_name, data)

    if schema_name == "sensor_msgs/msg/CompressedImage":
        fmt = str(getattr(msg, "format", "") or "").lower()
        if "compresseddepth" in fmt or "16uc1" in fmt or "32fc1" in fmt:
            raise ImportValidationError(
                f"Topic '{topic}' uses unsupported depth format '{fmt}'. Only color JPEG/PNG images are supported."
            )
        raw_bytes = bytes(getattr(msg, "data", b""))
        if not raw_bytes:
            raise ImportValidationError(f"Topic '{topic}' contains an empty CompressedImage payload.")
        try:
            with PilImage.open(io.BytesIO(raw_bytes)) as img:
                rgb_img = img.convert("RGB")
                rgb = np.asarray(rgb_img, dtype=np.uint8)
        except Exception as exc:
            raise ImportValidationError(
                f"Topic '{topic}' failed to decode compressed image ({fmt or 'unknown'}): {exc}"
            ) from exc
        if swap_bgr_rgb:
            rgb = np.ascontiguousarray(rgb[..., ::-1])
        return _validate_rgb_image_array(rgb, topic=topic)

    if schema_name != "sensor_msgs/msg/Image":
        raise ImportValidationError(
            f"Topic '{topic}' has schema '{schema_name}', which is not a supported color image message."
        )

    encoding = str(getattr(msg, "encoding", "") or "").strip().lower()
    if encoding not in SUPPORTED_RAW_IMAGE_ENCODINGS:
        raise ImportValidationError(
            f"Topic '{topic}' has unsupported image encoding '{encoding}'. "
            f"Supported encodings in v1: {', '.join(sorted(SUPPORTED_RAW_IMAGE_ENCODINGS))}."
        )

    height = int(getattr(msg, "height", 0))
    width = int(getattr(msg, "width", 0))
    step = int(getattr(msg, "step", 0))
    if height <= 0 or width <= 0 or height > MAX_MCAP_IMAGE_DIM or width > MAX_MCAP_IMAGE_DIM:
        raise ImportValidationError(
            f"Topic '{topic}' has unsupported resolution {width}x{height}."
        )

    channels = 1 if encoding == "mono8" else (4 if encoding in ("rgba8", "bgra8") else 3)
    min_step = width * channels
    if step < min_step:
        raise ImportValidationError(
            f"Topic '{topic}' has invalid row step {step} for {width}px {encoding} (expected >= {min_step})."
        )

    raw_buf = np.asarray(msg.data, dtype=np.uint8)
    expected_bytes = height * step
    if raw_buf.size < expected_bytes:
        raise ImportValidationError(
            f"Topic '{topic}' image buffer truncated: got {raw_buf.size} bytes, expected >= {expected_bytes}."
        )

    rows = raw_buf[:expected_bytes].reshape((height, step))
    packed = rows[:, :min_step]
    if encoding == "mono8":
        gray = packed.reshape((height, width))
        rgb = np.repeat(gray[..., None], 3, axis=2)
    elif encoding == "rgb8":
        rgb = packed.reshape((height, width, 3))
    elif encoding == "bgr8":
        rgb = packed.reshape((height, width, 3))[..., ::-1]
    elif encoding == "rgba8":
        rgb = packed.reshape((height, width, 4))[..., :3]
    else:  # bgra8
        rgb = packed.reshape((height, width, 4))[..., 2::-1]

    if swap_bgr_rgb:
        rgb = rgb[..., ::-1]
    rgb = np.ascontiguousarray(rgb, dtype=np.uint8)
    return _validate_rgb_image_array(rgb, topic=topic)


def _validate_rgb_image_array(rgb: np.ndarray, *, topic: str) -> np.ndarray:
    if rgb.ndim != 3 or rgb.shape[2] != 3:
        raise ImportValidationError(f"Topic '{topic}' decoded to unexpected image shape {rgb.shape}.")
    height, width = int(rgb.shape[0]), int(rgb.shape[1])
    if height <= 0 or width <= 0 or height > MAX_MCAP_IMAGE_DIM or width > MAX_MCAP_IMAGE_DIM:
        raise ImportValidationError(f"Topic '{topic}' has unsupported resolution {width}x{height}.")
    if (width % 2) != 0 or (height % 2) != 0:
        raise ImportValidationError(
            f"Topic '{topic}' has odd resolution {width}x{height}; H.264 yuv420p requires even width and height."
        )
    return rgb


def extract_mcap_vector_message(
    schema_name: str,
    data: bytes,
    *,
    topic: str,
    field: str | None = None,
) -> tuple[np.ndarray, list[str] | None]:
    """Decode one ROS 2 numeric vector message into ``(float32[D], optional_axis_names)``."""
    allowed_fields = SUPPORTED_VECTOR_FIELDS.get(schema_name)
    if allowed_fields is None:
        raise ImportValidationError(
            f"Topic '{topic}' has schema '{schema_name}', which is not a supported numeric vector message."
        )
    selected = (field or allowed_fields[0]).strip().lower()
    if selected not in allowed_fields:
        raise ImportValidationError(
            f"Topic '{topic}' ({schema_name}) does not support field '{selected}'. "
            f"Allowed: {', '.join(allowed_fields)}."
        )

    msg = decode_ros2_cdr_message(schema_name, data)
    axis_names: list[str] | None = None

    if schema_name == "sensor_msgs/msg/JointState":
        values = np.asarray(getattr(msg, selected), dtype=np.float32).reshape(-1)
        raw_names = [str(n).strip() for n in (getattr(msg, "name", None) or [])]
        if raw_names and len(raw_names) == values.size and all(raw_names):
            axis_names = raw_names
    elif schema_name in (
        "std_msgs/msg/Float32MultiArray",
        "std_msgs/msg/Float64MultiArray",
        "std_msgs/msg/Int32MultiArray",
    ):
        values = np.asarray(msg.data, dtype=np.float32).reshape(-1)
    elif schema_name in ("geometry_msgs/msg/Twist", "geometry_msgs/msg/TwistStamped"):
        twist = msg.twist if schema_name.endswith("Stamped") else msg
        values = np.asarray(
            [
                twist.linear.x,
                twist.linear.y,
                twist.linear.z,
                twist.angular.x,
                twist.angular.y,
                twist.angular.z,
            ],
            dtype=np.float32,
        )
        axis_names = list(TWIST_AXIS_NAMES)
    elif schema_name in ("geometry_msgs/msg/Pose", "geometry_msgs/msg/PoseStamped"):
        pose = msg.pose if schema_name.endswith("Stamped") else msg
        values = np.asarray(
            [
                pose.position.x,
                pose.position.y,
                pose.position.z,
                pose.orientation.x,
                pose.orientation.y,
                pose.orientation.z,
                pose.orientation.w,
            ],
            dtype=np.float32,
        )
        axis_names = list(POSE_AXIS_NAMES)
    elif schema_name == "trajectory_msgs/msg/JointTrajectoryPoint":
        values = np.asarray(getattr(msg, selected), dtype=np.float32).reshape(-1)
    else:  # pragma: no cover - guarded by allowed_fields
        raise ImportValidationError(f"Unsupported vector schema '{schema_name}'.")

    if values.size == 0:
        raise ImportValidationError(
            f"Topic '{topic}' ({schema_name}.{selected}) contains an empty numeric vector."
        )
    return values, axis_names


def extract_joint_state_extras(
    data: bytes,
    *,
    expected_dim: int,
    want_velocity: bool,
    want_effort: bool,
) -> tuple[np.ndarray | None, np.ndarray | None]:
    """Extract optional ``velocity`` / ``effort`` arrays from a ``JointState`` message."""
    if not want_velocity and not want_effort:
        return None, None
    msg = decode_ros2_cdr_message("sensor_msgs/msg/JointState", data)
    vel: np.ndarray | None = None
    eff: np.ndarray | None = None
    if want_velocity:
        arr = np.asarray(getattr(msg, "velocity", ()), dtype=np.float32).reshape(-1)
        if arr.size == expected_dim:
            vel = arr
    if want_effort:
        arr = np.asarray(getattr(msg, "effort", ()), dtype=np.float32).reshape(-1)
        if arr.size == expected_dim:
            eff = arr
    return vel, eff


class TailSliceIO(io.IOBase):
    """Seekable virtual stream exposing leading magic bytes plus a file tail slice."""

    def __init__(self, tail_bytes: bytes, total_size: int, head_bytes: bytes = MCAP_MAGIC) -> None:
        super().__init__()
        self._tail = tail_bytes
        self._total_size = int(total_size)
        self._tail_start = max(0, self._total_size - len(tail_bytes))
        self._head = head_bytes
        self._pos = 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def tell(self) -> int:
        return self._pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            next_pos = offset
        elif whence == io.SEEK_CUR:
            next_pos = self._pos + offset
        elif whence == io.SEEK_END:
            next_pos = self._total_size + offset
        else:
            raise ValueError(f"Unsupported whence: {whence}")
        if next_pos < 0:
            raise ValueError("Cannot seek before start of stream.")
        self._pos = next_pos
        return self._pos

    def read(self, size: int = -1) -> bytes:
        if self._pos >= self._total_size:
            return b""
        if self._pos < len(self._head) and self._pos < self._tail_start:
            end = len(self._head) if size is None or size < 0 else min(len(self._head), self._pos + size)
            data = self._head[self._pos : end]
            self._pos += len(data)
            return data
        if self._pos < self._tail_start:
            raise TailSliceInsufficientError(
                f"Summary offset {self._pos} precedes uploaded tail slice start {self._tail_start}."
            )
        rel = self._pos - self._tail_start
        data = self._tail[rel:] if size is None or size < 0 else self._tail[rel : rel + size]
        self._pos += len(data)
        return data


def _pick_preferred_topic(candidates: Sequence[McapTopicInfo], hints: Sequence[str]) -> McapTopicInfo | None:
    if not candidates:
        return None
    for hint in hints:
        for item in candidates:
            if item.topic.lower() == hint or item.topic.lower().endswith(hint):
                return item
    return None


def build_suggested_mcap_mapping(topics: Sequence[McapTopicInfo]) -> McapSuggestedMappingInfo:
    """Compute sensible default topic bindings for ROS 2 CDR MCAP inspection responses."""
    cameras = [t for t in topics if t.category == "camera"]
    vectors = [t for t in topics if t.category == "vector"]

    state_topic = _pick_preferred_topic(vectors, _STATE_TOPIC_HINTS)
    if state_topic is None and vectors:
        state_topic = vectors[0]

    remaining_vectors = [v for v in vectors if state_topic is None or v.topic != state_topic.topic]
    action_topic = _pick_preferred_topic(remaining_vectors, _ACTION_TOPIC_HINTS)
    if action_topic is None and remaining_vectors:
        joint_candidates = [v for v in remaining_vectors if v.schema_name == "sensor_msgs/msg/JointState"]
        if joint_candidates:
            action_topic = joint_candidates[0]

    primary_hz = cameras[0].estimated_hz if cameras else (state_topic.estimated_hz if state_topic else None)
    fps = _snap_suggested_fps(primary_hz)

    return McapSuggestedMappingInfo(
        fps=fps,
        camera_topics=tuple(c.topic for c in cameras[:MAX_MCAP_CAMERAS]),
        state_topic=state_topic.topic if state_topic else None,
        state_field=state_topic.supported_fields[0] if (state_topic and state_topic.supported_fields) else None,
        action_mode="topic" if action_topic else "none",
        action_topic=action_topic.topic if action_topic else None,
        action_field=action_topic.supported_fields[0] if (action_topic and action_topic.supported_fields) else None,
    )


def _inspect_from_summary(summary: Any, filename: str) -> McapInspectInfo:
    stats = summary.statistics
    total_msg_count: int | None = int(stats.message_count) if stats is not None else None
    duration_s: float | None = None
    if stats is not None and stats.message_end_time >= stats.message_start_time:
        span_ns = int(stats.message_end_time) - int(stats.message_start_time)
        duration_s = round(span_ns / 1_000_000_000.0, 3)

    channel_counts: dict[int, int] = dict(stats.channel_message_counts) if stats is not None else {}
    schemas = summary.schemas or {}
    topics: list[McapTopicInfo] = []

    for channel_id, channel in sorted(summary.channels.items(), key=lambda pair: pair[1].topic):
        schema = schemas.get(channel.schema_id)
        schema_name = str(schema.name) if schema is not None else ""
        msg_encoding = str(channel.message_encoding or "")
        msg_count = int(channel_counts.get(channel_id, 0))
        category, supported_fields, warning = classify_mcap_topic(schema_name, msg_encoding, channel.topic)
        est_hz: float | None = None
        if duration_s and duration_s > 0 and msg_count > 1:
            est_hz = round((msg_count - 1) / duration_s, 2)
        topics.append(
            McapTopicInfo(
                topic=str(channel.topic),
                schema_name=schema_name,
                message_encoding=msg_encoding,
                message_count=msg_count,
                category=category,
                supported_fields=supported_fields,
                estimated_hz=est_hz,
                duration_s=duration_s,
                warning=warning,
            )
        )

    warnings: list[str] = []
    if not any(t.category in ("camera", "vector") for t in topics):
        warnings.append("No supported ROS 2 CDR color camera or numeric vector topics were found in this MCAP.")

    return McapInspectInfo(
        filename=filename,
        has_summary=True,
        duration_s=duration_s,
        message_count=total_msg_count,
        topics=tuple(topics),
        suggested_mapping=build_suggested_mcap_mapping(topics),
        warnings=tuple(warnings),
    )


def _inspect_by_message_scan(stream: io.IOBase | Any, filename: str, *, max_messages: int | None = None) -> McapInspectInfo:
    """Fallback inspection for unindexed MCAP files without a Summary section."""
    stream.seek(0)
    reader = make_reader(stream)
    channel_meta: dict[str, tuple[str, str]] = {}
    counts: dict[str, int] = {}
    first_ts: dict[str, int] = {}
    last_ts: dict[str, int] = {}
    global_min: int | None = None
    global_max: int | None = None
    scanned = 0
    truncated = False

    for schema, channel, message in reader.iter_messages(log_time_order=False):
        scanned += 1
        topic = str(channel.topic)
        if topic not in channel_meta:
            schema_name = str(schema.name) if schema is not None else ""
            channel_meta[topic] = (schema_name, str(channel.message_encoding or ""))
        counts[topic] = counts.get(topic, 0) + 1
        lt = int(message.log_time)
        if topic not in first_ts or lt < first_ts[topic]:
            first_ts[topic] = lt
        if topic not in last_ts or lt > last_ts[topic]:
            last_ts[topic] = lt
        if global_min is None or lt < global_min:
            global_min = lt
        if global_max is None or lt > global_max:
            global_max = lt
        if max_messages is not None and scanned >= max_messages:
            truncated = True
            break

    overall_duration: float | None = None
    if global_min is not None and global_max is not None and global_max >= global_min:
        overall_duration = round((global_max - global_min) / 1_000_000_000.0, 3)

    topics: list[McapTopicInfo] = []
    for topic in sorted(channel_meta.keys()):
        schema_name, msg_encoding = channel_meta[topic]
        cnt = counts.get(topic, 0)
        category, supported_fields, warning = classify_mcap_topic(schema_name, msg_encoding, topic)
        t_dur: float | None = None
        est_hz: float | None = None
        if topic in first_ts and topic in last_ts and last_ts[topic] > first_ts[topic]:
            t_dur = round((last_ts[topic] - first_ts[topic]) / 1_000_000_000.0, 3)
            if cnt > 1 and t_dur > 0:
                est_hz = round((cnt - 1) / t_dur, 2)
        topics.append(
            McapTopicInfo(
                topic=topic,
                schema_name=schema_name,
                message_encoding=msg_encoding,
                message_count=cnt,
                category=category,
                supported_fields=supported_fields,
                estimated_hz=est_hz,
                duration_s=t_dur,
                warning=warning,
            )
        )

    warnings = ["This MCAP file has no Summary index; topics were detected by scanning messages."]
    if truncated:
        warnings.append(f"Message scan stopped after {max_messages} messages; counts and duration are approximate.")
    return McapInspectInfo(
        filename=filename,
        has_summary=False,
        duration_s=overall_duration,
        message_count=scanned if not truncated else None,
        topics=tuple(topics),
        suggested_mapping=build_suggested_mcap_mapping(topics),
        warnings=tuple(warnings),
    )


def inspect_mcap_file(path: Path) -> McapInspectInfo:
    """Inspect a local or staged ``.mcap`` file via Summary (falling back to scan if unindexed)."""
    assert_mcap_magic(path)
    try:
        with path.open("rb") as fp:
            reader = make_reader(fp)
            summary = reader.get_summary()
            if summary is not None:
                return _inspect_from_summary(summary, path.name)
            return _inspect_by_message_scan(fp, path.name)
    except ImportValidationError:
        raise
    except Exception as exc:
        raise ImportValidationError(f"Failed to inspect MCAP file '{path.name}': {exc}") from exc


def inspect_mcap_summary_slice(
    slice_bytes: bytes,
    *,
    total_size: int,
    filename: str,
    head_bytes: bytes | None = None,
) -> McapInspectInfo:
    """Inspect an MCAP file from a full buffer or a tail slice (<= 8 MiB) without full upload."""
    if not slice_bytes:
        raise ImportValidationError("Uploaded MCAP inspection slice is empty.")
    if len(slice_bytes) > MAX_INSPECT_SUMMARY_BYTES:
        raise ImportValidationError(
            f"Inspection slice exceeds maximum size ({MAX_INSPECT_SUMMARY_BYTES} bytes)."
        )
    if total_size < len(slice_bytes):
        raise ImportValidationError("total_size cannot be smaller than the uploaded slice size.")

    if len(slice_bytes) == total_size:
        if len(slice_bytes) < len(MCAP_MAGIC) or slice_bytes[: len(MCAP_MAGIC)] != MCAP_MAGIC:
            raise ImportValidationError(
                f"File '{filename}' is not a valid MCAP file (invalid magic header)."
            )
        buf = io.BytesIO(slice_bytes)
        try:
            reader = make_reader(buf)
            summary = reader.get_summary()
            if summary is not None:
                return _inspect_from_summary(summary, filename)
            return _inspect_by_message_scan(buf, filename, max_messages=MAX_UNINDEXED_SCAN_MESSAGES)
        except ImportValidationError:
            raise
        except Exception as exc:
            raise ImportValidationError(f"Failed to inspect MCAP file '{filename}': {exc}") from exc

    # Partial tail slice path: validate optional head magic (or trailing MCAP magic).
    if head_bytes is not None:
        if head_bytes[: len(MCAP_MAGIC)] != MCAP_MAGIC:
            raise ImportValidationError(
                f"File '{filename}' is not a valid MCAP file (invalid magic header)."
            )
        resolved_head = head_bytes[: len(MCAP_MAGIC)]
    else:
        if len(slice_bytes) < len(MCAP_MAGIC) or slice_bytes[-len(MCAP_MAGIC) :] != MCAP_MAGIC:
            raise ImportValidationError(
                f"File '{filename}' is not a valid MCAP file (missing trailing MCAP magic)."
            )
        resolved_head = MCAP_MAGIC

    tail_io = TailSliceIO(slice_bytes, total_size=total_size, head_bytes=resolved_head)
    try:
        reader = make_reader(tail_io)
        summary = reader.get_summary()
    except TailSliceInsufficientError:
        return McapInspectInfo(
            filename=filename,
            has_summary=False,
            duration_s=None,
            message_count=None,
            topics=(),
            suggested_mapping=None,
            warnings=(
                "MCAP Summary section is larger than the 8 MiB inspection slice. "
                "Upload the files first and inspect the session, or use Local Path import.",
            ),
        )
    except Exception as exc:
        raise ImportValidationError(f"Failed to read MCAP Summary for '{filename}': {exc}") from exc

    if summary is None:
        return McapInspectInfo(
            filename=filename,
            has_summary=False,
            duration_s=None,
            message_count=None,
            topics=(),
            suggested_mapping=None,
            warnings=(
                "This MCAP file has no Summary index (unindexed recording). "
                "Upload files first and inspect the session, or use Local Path import.",
            ),
        )
    return _inspect_from_summary(summary, filename)
