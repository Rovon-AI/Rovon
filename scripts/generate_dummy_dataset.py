#!/usr/bin/env python3
"""Generate LeRobot v3.0 compliant dummy datasets for TickLab MVP verification.

Creates two synthetic multi-camera robotics datasets under ``./data/datasets/``:
1. ``so101_sample``: 6-DOF stationary follower arm, 2 cameras, 3 episodes.
2. ``lekiwi_sample``: 9-DOF mobile base + arm, 3 cameras, 3 episodes.

Each camera stream concatenates all episodes into a single MP4 file per
LeRobot v3.0 conventions, encoded via PyAV (``libx264`` / ``yuv420p`` /
GOP ``g=15`` / ``bf=0`` / ``movflags=faststart``) so browsers can accurately
seek and step frame-by-frame within episode timestamp bounds.
"""

from __future__ import annotations

import json
import math
import os
import shutil
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
from PIL import Image, ImageDraw, ImageFont

CODEBASE_VERSION = "v3.0"
DEFAULT_FPS = 30
DEFAULT_GOP_SIZE = 15
VIDEO_WIDTH = 640
VIDEO_HEIGHT = 480
VIDEO_CHANNELS = 3
DEFAULT_CHUNK_SIZE = 1000
DATA_FILE_SIZE_IN_MB = 100
VIDEO_FILE_SIZE_IN_MB = 200
CHUNK_FILE_PATTERN = "chunk-{chunk_index:03d}/file-{file_index:03d}"
DEFAULT_DATA_PATH = f"data/{CHUNK_FILE_PATTERN}.parquet"
DEFAULT_VIDEO_PATH = f"videos/{{video_key}}/{CHUNK_FILE_PATTERN}.mp4"
DEFAULT_EPISODES_PATH = f"meta/episodes/{CHUNK_FILE_PATTERN}.parquet"
DEFAULT_TASKS_PATH = "meta/tasks.parquet"
DEFAULT_DATASETS_REL_PATH = Path("data") / "datasets"


def get_project_root() -> Path:
    """Resolve the TickLab repository root dynamically from this script's location."""
    return Path(__file__).resolve().parent.parent


def get_datasets_dir() -> Path:
    """Resolve the output datasets directory dynamically at runtime."""
    project_root = get_project_root()
    env_val = os.getenv("TICKLAB_DATASETS_DIR")
    if not env_val or not env_val.strip():
        return (project_root / DEFAULT_DATASETS_REL_PATH).resolve()
    configured = Path(env_val.strip()).expanduser()
    if configured.is_absolute():
        return configured.resolve()
    return (project_root / configured).resolve()

RGBColor = tuple[int, int, int]


@dataclass(frozen=True)
class CameraSpec:
    """Visual styling and key configuration for a simulated camera stream."""

    key: str
    bg_color: RGBColor
    accent_color: RGBColor
    label: str


@dataclass(frozen=True)
class EpisodeSpec:
    """Episode frame length and natural-language task specification."""

    length: int
    task: str
    phase_offset: float


@dataclass(frozen=True)
class DatasetSpec:
    """Complete configuration for generating one LeRobot v3.0 dataset."""

    dataset_id: str
    repo_id: str
    robot_type: str
    fps: int
    axis_names: tuple[str, ...]
    cameras: tuple[CameraSpec, ...]
    episodes: tuple[EpisodeSpec, ...]


SO101_AXIS_NAMES: tuple[str, ...] = (
    "shoulder_pan.pos",
    "shoulder_lift.pos",
    "elbow_flex.pos",
    "wrist_flex.pos",
    "wrist_roll.pos",
    "gripper.pos",
)

LEKIWI_AXIS_NAMES: tuple[str, ...] = (
    "arm_shoulder_pan.pos",
    "arm_shoulder_lift.pos",
    "arm_elbow_flex.pos",
    "arm_wrist_flex.pos",
    "arm_wrist_roll.pos",
    "arm_gripper.pos",
    "x.vel",
    "y.vel",
    "theta.vel",
)

DATASET_SPECS: tuple[DatasetSpec, ...] = (
    DatasetSpec(
        dataset_id="so101_sample",
        repo_id="paisyalu/so101_sample",
        robot_type="so101",
        fps=DEFAULT_FPS,
        axis_names=SO101_AXIS_NAMES,
        cameras=(
            CameraSpec(
                key="observation.images.top",
                bg_color=(14, 24, 38),
                accent_color=(34, 211, 238),
                label="TOP_OVERHEAD",
            ),
            CameraSpec(
                key="observation.images.wrist",
                bg_color=(22, 20, 42),
                accent_color=(167, 139, 250),
                label="WRIST_CAM",
            ),
        ),
        episodes=(
            EpisodeSpec(length=90, task="Pick up the red cube and place it in the bin", phase_offset=0.0),
            EpisodeSpec(length=120, task="Open the top drawer and grasp the screwdriver", phase_offset=1.1),
            EpisodeSpec(length=105, task="Stack the blue block onto the green block", phase_offset=2.3),
        ),
    ),
    DatasetSpec(
        dataset_id="lekiwi_sample",
        repo_id="paisyalu/lekiwi_sample",
        robot_type="lekiwi",
        fps=DEFAULT_FPS,
        axis_names=LEKIWI_AXIS_NAMES,
        cameras=(
            CameraSpec(
                key="observation.images.front",
                bg_color=(14, 32, 28),
                accent_color=(52, 211, 153),
                label="BASE_FRONT",
            ),
            CameraSpec(
                key="observation.images.wrist",
                bg_color=(34, 24, 18),
                accent_color=(251, 191, 36),
                label="ARM_WRIST",
            ),
            CameraSpec(
                key="observation.images.overhead",
                bg_color=(26, 20, 34),
                accent_color=(244, 114, 182),
                label="ARENA_OVERHEAD",
            ),
        ),
        episodes=(
            EpisodeSpec(length=90, task="Navigate to the kitchen table and pick up the mug", phase_offset=0.4),
            EpisodeSpec(length=105, task="Drive around the obstacle and deliver the parcel", phase_offset=1.6),
            EpisodeSpec(length=120, task="Align with the charging dock and retract the arm", phase_offset=2.8),
        ),
    ),
)


def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    """Load a crisp monospace or sans font if available, else PIL default."""
    candidates = (
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
    )
    for path in candidates:
        if Path(path).exists():
            return ImageFont.truetype(path, size=size)
    return ImageFont.load_default()


FONT_LARGE = _load_font(28)
FONT_MEDIUM = _load_font(18)
FONT_SMALL = _load_font(14)


def _render_frame_image(
    dataset_id: str,
    camera: CameraSpec,
    episode_idx: int,
    local_frame: int,
    episode_length: int,
    global_frame: int,
    fps: int,
) -> np.ndarray:
    """Render an annotated synthetic RGB frame showing dataset, camera, and frame index."""
    img = Image.new("RGB", (VIDEO_WIDTH, VIDEO_HEIGHT), camera.bg_color)
    draw = ImageDraw.Draw(img)
    grid_color = tuple(min(255, c + 18) for c in camera.bg_color)

    for x in range(0, VIDEO_WIDTH, 40):
        draw.line([(x, 0), (x, VIDEO_HEIGHT)], fill=grid_color, width=1)
    for y in range(0, VIDEO_HEIGHT, 40):
        draw.line([(0, y), (VIDEO_WIDTH, y)], fill=grid_color, width=1)

    # Header bar
    draw.rectangle([(0, 0), (VIDEO_WIDTH, 56)], fill=(10, 14, 20))
    draw.line([(0, 56), (VIDEO_WIDTH, 56)], fill=camera.accent_color, width=2)
    draw.text((16, 14), f"{dataset_id}  |  {camera.label}", fill=(241, 245, 249), font=FONT_MEDIUM)
    draw.text((16, 36), camera.key, fill=camera.accent_color, font=FONT_SMALL)

    # Animated trajectory reticle so +/- 1 frame steps are immediately visible
    progress = local_frame / max(1, episode_length - 1)
    angle = progress * 2.0 * math.pi + episode_idx * 0.9
    cx = int(VIDEO_WIDTH * 0.5 + math.cos(angle) * 140)
    cy = int(VIDEO_HEIGHT * 0.53 + math.sin(angle * 2.0) * 65)
    draw.ellipse([(cx - 28, cy - 28), (cx + 28, cy + 28)], outline=camera.accent_color, width=3)
    draw.line([(cx - 42, cy), (cx + 42, cy)], fill=camera.accent_color, width=2)
    draw.line([(cx, cy - 42), (cx, cy + 42)], fill=camera.accent_color, width=2)

    # Central telemetry box
    local_ts = local_frame / fps
    global_ts = global_frame / fps
    box_rect = [(130, 110), (510, 215)]
    draw.rectangle(box_rect, fill=(9, 13, 19), outline=(51, 65, 85), width=2)
    draw.text((152, 124), f"EPISODE {episode_idx:02d}", fill=camera.accent_color, font=FONT_MEDIUM)
    draw.text(
        (152, 150),
        f"FRAME {local_frame:04d} / {episode_length - 1:04d}",
        fill=(248, 250, 252),
        font=FONT_LARGE,
    )
    draw.text(
        (152, 186),
        f"ep_t={local_ts:06.3f}s   mp4_t={global_ts:06.3f}s",
        fill=(148, 163, 184),
        font=FONT_SMALL,
    )

    # Progress bar along the bottom
    bar_left, bar_right = 24, VIDEO_WIDTH - 24
    bar_top, bar_bottom = VIDEO_HEIGHT - 34, VIDEO_HEIGHT - 16
    draw.rectangle([(bar_left, bar_top), (bar_right, bar_bottom)], fill=(15, 23, 42), outline=(71, 85, 105))
    fill_x = bar_left + int((bar_right - bar_left) * progress)
    draw.rectangle([(bar_left, bar_top), (max(bar_left + 2, fill_x), bar_bottom)], fill=camera.accent_color)

    return np.asarray(img, dtype=np.uint8)


def _encode_camera_video(
    spec: DatasetSpec,
    camera: CameraSpec,
    output_path: Path,
) -> list[tuple[float, float]]:
    """Encode all episodes consecutively into one MP4 and return (from_ts, to_ts) per episode.

    LeRobot v3.0 stores multiple episodes in a single chunk MP4 file and tracks each
    episode's slice using ``from_timestamp`` and ``to_timestamp``. Using constant FPS,
    ``bf=0`` (no B-frames), and ``g=15`` ensures deterministic browser seeking.
    """
    output_path.parent.mkdir(parents=True, exist_ok=True)
    segments: list[tuple[float, float]] = []
    global_frame = 0

    container = av.open(str(output_path), mode="w", options={"movflags": "faststart"})
    try:
        stream = container.add_stream("libx264", rate=spec.fps)
        stream.width = VIDEO_WIDTH
        stream.height = VIDEO_HEIGHT
        stream.pix_fmt = "yuv420p"
        stream.time_base = Fraction(1, spec.fps)
        stream.options = {
            "g": str(DEFAULT_GOP_SIZE),
            "keyint_min": str(DEFAULT_GOP_SIZE),
            "sc_threshold": "0",
            "bf": "0",
            "preset": "ultrafast",
            "crf": "23",
        }

        for ep_idx, ep in enumerate(spec.episodes):
            start_frame = global_frame
            for local_frame in range(ep.length):
                rgb = _render_frame_image(
                    dataset_id=spec.dataset_id,
                    camera=camera,
                    episode_idx=ep_idx,
                    local_frame=local_frame,
                    episode_length=ep.length,
                    global_frame=global_frame,
                    fps=spec.fps,
                )
                video_frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
                video_frame.pts = global_frame
                for packet in stream.encode(video_frame):
                    container.mux(packet)
                global_frame += 1

            segments.append((start_frame / spec.fps, global_frame / spec.fps))

        for packet in stream.encode():
            container.mux(packet)
    finally:
        container.close()

    return segments


def _probe_video_feature_info(video_path: Path) -> dict[str, Any]:
    """Probe the generated MP4 with PyAV to build LeRobot v3.0 video feature info."""
    with av.open(str(video_path), mode="r") as container:
        stream = container.streams.video[0]
        rate = float(stream.base_rate) if stream.base_rate else float(DEFAULT_FPS)
        fps_val: int | float = int(rate) if rate.is_integer() else rate
        return {
            "video.height": int(stream.height),
            "video.width": int(stream.width),
            "video.codec": str(stream.codec.canonical_name),
            "video.pix_fmt": str(stream.pix_fmt),
            "video.fps": fps_val,
            "video.channels": VIDEO_CHANNELS,
            "has_audio": False,
            "is_depth_map": False,
        }


def _generate_episode_vectors(
    num_frames: int,
    dim: int,
    fps: int,
    phase_offset: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Generate smooth sinusoidal observation.state and action trajectories."""
    t = np.arange(num_frames, dtype=np.float32) / float(fps)
    state = np.zeros((num_frames, dim), dtype=np.float32)
    action = np.zeros((num_frames, dim), dtype=np.float32)

    for j in range(dim):
        freq = 0.6 + 0.17 * j
        amp = 25.0 if j < 6 else 0.45
        phase = phase_offset + 0.55 * j
        state[:, j] = amp * np.sin(2.0 * math.pi * freq * t + phase)
        # Action anticipates next-step target slightly ahead of current state
        action[:, j] = amp * np.sin(2.0 * math.pi * freq * (t + 1.0 / fps) + phase)

    return state, action


def _write_data_parquet(spec: DatasetSpec, root: Path) -> list[dict[str, Any]]:
    """Write episode tabular frame rows to ``data/chunk-000/file-000.parquet``."""
    data_path = root / DEFAULT_DATA_PATH.format(chunk_index=0, file_index=0)
    data_path.parent.mkdir(parents=True, exist_ok=True)
    dim = len(spec.axis_names)

    schema = pa.schema(
        [
            pa.field("observation.state", pa.list_(pa.float32(), dim)),
            pa.field("action", pa.list_(pa.float32(), dim)),
            pa.field("timestamp", pa.float32()),
            pa.field("frame_index", pa.int64()),
            pa.field("episode_index", pa.int64()),
            pa.field("index", pa.int64()),
            pa.field("task_index", pa.int64()),
        ]
    )

    episode_ranges: list[dict[str, Any]] = []
    global_index = 0
    writer = pq.ParquetWriter(data_path, schema=schema, compression="snappy", use_dictionary=True)
    try:
        for ep_idx, ep in enumerate(spec.episodes):
            state, action = _generate_episode_vectors(ep.length, dim, spec.fps, ep.phase_offset)
            frame_indices = np.arange(ep.length, dtype=np.int64)
            timestamps = (frame_indices / float(spec.fps)).astype(np.float32)
            global_indices = np.arange(global_index, global_index + ep.length, dtype=np.int64)

            table = pa.table(
                {
                    "observation.state": pa.array(state.tolist(), type=pa.list_(pa.float32(), dim)),
                    "action": pa.array(action.tolist(), type=pa.list_(pa.float32(), dim)),
                    "timestamp": pa.array(timestamps, type=pa.float32()),
                    "frame_index": pa.array(frame_indices, type=pa.int64()),
                    "episode_index": pa.array(np.full(ep.length, ep_idx, dtype=np.int64)),
                    "index": pa.array(global_indices, type=pa.int64()),
                    "task_index": pa.array(np.full(ep.length, ep_idx, dtype=np.int64)),
                },
                schema=schema,
            )
            writer.write_table(table, row_group_size=ep.length)

            episode_ranges.append(
                {
                    "episode_index": ep_idx,
                    "tasks": [ep.task],
                    "length": ep.length,
                    "data/chunk_index": 0,
                    "data/file_index": 0,
                    "dataset_from_index": global_index,
                    "dataset_to_index": global_index + ep.length,
                    "meta/episodes/chunk_index": 0,
                    "meta/episodes/file_index": 0,
                    "_state": state,
                    "_action": action,
                    "_timestamps": timestamps,
                    "_frame_indices": frame_indices,
                    "_global_indices": global_indices,
                }
            )
            global_index += ep.length
    finally:
        writer.close()

    return episode_ranges


def _write_tasks_parquet(spec: DatasetSpec, root: Path) -> None:
    """Write ``meta/tasks.parquet`` matching LeRobot v3.0 (index named 'task')."""
    tasks = [ep.task for ep in spec.episodes]
    df = pd.DataFrame(
        {"task_index": list(range(len(tasks)))},
        index=pd.Index(tasks, name="task"),
    )
    tasks_path = root / DEFAULT_TASKS_PATH
    tasks_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(tasks_path)


def _write_episodes_parquet(
    spec: DatasetSpec,
    episode_records: list[dict[str, Any]],
    video_segments: dict[str, list[tuple[float, float]]],
    root: Path,
) -> None:
    """Write ``meta/episodes/chunk-000/file-000.parquet`` with v3.0 chunk & timestamp fields."""
    columns: dict[str, list[Any]] = {
        "episode_index": [],
        "tasks": [],
        "length": [],
        "data/chunk_index": [],
        "data/file_index": [],
        "dataset_from_index": [],
        "dataset_to_index": [],
        "meta/episodes/chunk_index": [],
        "meta/episodes/file_index": [],
    }
    for cam in spec.cameras:
        columns[f"videos/{cam.key}/chunk_index"] = []
        columns[f"videos/{cam.key}/file_index"] = []
        columns[f"videos/{cam.key}/from_timestamp"] = []
        columns[f"videos/{cam.key}/to_timestamp"] = []

    for rec in episode_records:
        ep_idx = int(rec["episode_index"])
        columns["episode_index"].append(ep_idx)
        columns["tasks"].append(rec["tasks"])
        columns["length"].append(int(rec["length"]))
        columns["data/chunk_index"].append(int(rec["data/chunk_index"]))
        columns["data/file_index"].append(int(rec["data/file_index"]))
        columns["dataset_from_index"].append(int(rec["dataset_from_index"]))
        columns["dataset_to_index"].append(int(rec["dataset_to_index"]))
        columns["meta/episodes/chunk_index"].append(int(rec["meta/episodes/chunk_index"]))
        columns["meta/episodes/file_index"].append(int(rec["meta/episodes/file_index"]))

        for cam in spec.cameras:
            from_ts, to_ts = video_segments[cam.key][ep_idx]
            columns[f"videos/{cam.key}/chunk_index"].append(0)
            columns[f"videos/{cam.key}/file_index"].append(0)
            columns[f"videos/{cam.key}/from_timestamp"].append(float(from_ts))
            columns[f"videos/{cam.key}/to_timestamp"].append(float(to_ts))

    episodes_path = root / DEFAULT_EPISODES_PATH.format(chunk_index=0, file_index=0)
    episodes_path.parent.mkdir(parents=True, exist_ok=True)
    pq.write_table(pa.Table.from_pydict(columns), episodes_path, compression="snappy")


def _compute_vector_stats(arrays: list[np.ndarray]) -> dict[str, Any]:
    """Compute min/max/mean/std/count summary statistics for info/stats.json."""
    joined = np.concatenate(arrays, axis=0)
    return {
        "min": joined.min(axis=0).astype(float).tolist(),
        "max": joined.max(axis=0).astype(float).tolist(),
        "mean": joined.mean(axis=0).astype(float).tolist(),
        "std": joined.std(axis=0).astype(float).tolist(),
        "count": [int(joined.shape[0])],
    }


def _write_info_and_stats(
    spec: DatasetSpec,
    episode_records: list[dict[str, Any]],
    video_info_by_key: dict[str, dict[str, Any]],
    root: Path,
) -> None:
    """Write ``meta/info.json`` and ``meta/stats.json`` conforming to LeRobot v3.0."""
    dim = len(spec.axis_names)
    total_episodes = len(spec.episodes)
    total_frames = sum(ep.length for ep in spec.episodes)

    features: dict[str, Any] = {
        "observation.state": {
            "dtype": "float32",
            "shape": [dim],
            "names": list(spec.axis_names),
        },
        "action": {
            "dtype": "float32",
            "shape": [dim],
            "names": list(spec.axis_names),
        },
    }
    for cam in spec.cameras:
        features[cam.key] = {
            "dtype": "video",
            "shape": [VIDEO_HEIGHT, VIDEO_WIDTH, VIDEO_CHANNELS],
            "names": ["height", "width", "channels"],
            "info": video_info_by_key[cam.key],
        }

    features.update(
        {
            "timestamp": {"dtype": "float32", "shape": [1], "names": None},
            "frame_index": {"dtype": "int64", "shape": [1], "names": None},
            "episode_index": {"dtype": "int64", "shape": [1], "names": None},
            "index": {"dtype": "int64", "shape": [1], "names": None},
            "task_index": {"dtype": "int64", "shape": [1], "names": None},
        }
    )

    info_payload = {
        "codebase_version": CODEBASE_VERSION,
        "robot_type": spec.robot_type,
        "total_episodes": total_episodes,
        "total_frames": total_frames,
        "total_tasks": total_episodes,
        "chunks_size": DEFAULT_CHUNK_SIZE,
        "data_files_size_in_mb": DATA_FILE_SIZE_IN_MB,
        "video_files_size_in_mb": VIDEO_FILE_SIZE_IN_MB,
        "fps": spec.fps,
        "splits": {"train": f"0:{total_episodes}"},
        "data_path": DEFAULT_DATA_PATH,
        "video_path": DEFAULT_VIDEO_PATH,
        "features": features,
    }
    (root / "meta").mkdir(parents=True, exist_ok=True)
    (root / "meta" / "info.json").write_text(json.dumps(info_payload, indent=2) + "\n", encoding="utf-8")

    stats_payload = {
        "observation.state": _compute_vector_stats([r["_state"] for r in episode_records]),
        "action": _compute_vector_stats([r["_action"] for r in episode_records]),
    }
    (root / "meta" / "stats.json").write_text(json.dumps(stats_payload, indent=2) + "\n", encoding="utf-8")


def generate_dataset(spec: DatasetSpec, datasets_dir: Path) -> Path:
    """Generate a complete LeRobot v3.0 dataset directory, replacing any prior copy."""
    root = datasets_dir / spec.dataset_id
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(parents=True, exist_ok=True)

    video_segments: dict[str, list[tuple[float, float]]] = {}
    video_info_by_key: dict[str, dict[str, Any]] = {}
    for cam in spec.cameras:
        video_path = root / DEFAULT_VIDEO_PATH.format(video_key=cam.key, chunk_index=0, file_index=0)
        video_segments[cam.key] = _encode_camera_video(spec, cam, video_path)
        video_info_by_key[cam.key] = _probe_video_feature_info(video_path)

    episode_records = _write_data_parquet(spec, root)
    _write_tasks_parquet(spec, root)
    _write_episodes_parquet(spec, episode_records, video_segments, root)
    _write_info_and_stats(spec, episode_records, video_info_by_key, root)
    return root


def main() -> None:
    """Entrypoint: generate all configured dummy datasets under ./data/datasets/."""
    datasets_dir = get_datasets_dir()
    datasets_dir.mkdir(parents=True, exist_ok=True)
    for spec in DATASET_SPECS:
        dataset_root = generate_dataset(spec, datasets_dir)
        total_frames = sum(ep.length for ep in spec.episodes)
        print(
            f"Generated {spec.dataset_id} ({spec.robot_type}): "
            f"{len(spec.episodes)} episodes, {total_frames} frames, "
            f"{len(spec.cameras)} cameras -> {dataset_root.name}"
        )


if __name__ == "__main__":
    main()
