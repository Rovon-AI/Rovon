"""LeRobot v3.0+ metadata parsers and shard path resolvers."""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any

import pandas as pd
import pyarrow.parquet as pq

from .models import AxisGroupInfo, CameraInfo

DEFAULT_CHUNK_SIZE = 1000
DEFAULT_DATA_PATH = "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet"
DEFAULT_VIDEO_PATH = "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4"
INFO_REL_PATH = Path("meta") / "info.json"
TASKS_REL_PATH = Path("meta") / "tasks.parquet"
SUBTASKS_REL_PATH = Path("meta") / "subtasks.parquet"
EPISODES_REL_DIR = Path("meta") / "episodes"
EPISODE_UPSERT_BATCH_SIZE = 1000


def make_episode_id(dataset_id: str, episode_index: int) -> str:
    """Create a deterministic URL-safe primary key for a physical source episode."""
    return f"{dataset_id}__ep{episode_index:06d}"


def format_camera_label(camera_key: str) -> str:
    """Convert a dotted feature key like ``observation.images.top`` into a concise label."""
    prefix = "observation.images."
    if camera_key.startswith(prefix):
        return camera_key[len(prefix) :]
    return camera_key.split(".")[-1]


def extract_axis_names(raw_names: object, dimension: int) -> list[str]:
    """Normalize LeRobot ``feature['names']`` which may be list, dict, or None."""
    if isinstance(raw_names, list):
        return [str(item) for item in raw_names]
    if isinstance(raw_names, dict):
        # Some datasets nest axis lists inside {"motors": [...]} or similar single-key dicts.
        for val in raw_names.values():
            if isinstance(val, list):
                return [str(item) for item in val]
    return [f"axis_{idx}" for idx in range(dimension)]


def extract_axis_group(features: dict[str, Any], feature_key: str) -> AxisGroupInfo | None:
    """Build AxisGroupInfo for vector features such as ``observation.state`` or ``action``."""
    ft = features.get(feature_key)
    if not isinstance(ft, dict):
        return None
    shape = ft.get("shape") or []
    dimension = int(shape[0]) if isinstance(shape, list) and len(shape) > 0 else 0
    axis_names = extract_axis_names(ft.get("names"), dimension)
    return AxisGroupInfo(
        feature_key=feature_key,
        dtype=str(ft.get("dtype", "float32")),
        dimension=dimension,
        axis_names=axis_names,
    )


def extract_cameras(features: dict[str, Any], default_fps: int) -> list[CameraInfo]:
    """Extract camera metadata from video/image entries in ``meta/info.json``."""
    cameras: list[CameraInfo] = []
    for key, ft in features.items():
        if not isinstance(ft, dict) or ft.get("dtype") not in ("video", "image"):
            continue
        shape = ft.get("shape") or []
        info = ft.get("info") or {}
        height = info.get("video.height") or (int(shape[0]) if len(shape) >= 2 else None)
        width = info.get("video.width") or (int(shape[1]) if len(shape) >= 2 else None)
        fps_val = info.get("video.fps", default_fps)
        is_depth = bool(info.get("is_depth_map") or info.get("video.is_depth_map"))
        cameras.append(
            CameraInfo(
                key=key,
                label=format_camera_label(key),
                width=int(width) if width is not None else None,
                height=int(height) if height is not None else None,
                fps=float(fps_val) if fps_val is not None else None,
                codec=str(info["video.codec"]) if info.get("video.codec") else None,
                pix_fmt=str(info["video.pix_fmt"]) if info.get("video.pix_fmt") else None,
                is_depth_map=is_depth,
            )
        )
    return cameras


def load_task_lookup(dataset_root: Path) -> dict[int, str]:
    """Load optional ``meta/tasks.parquet`` mapping ``task_index`` -> task text."""
    tasks_path = dataset_root / TASKS_REL_PATH
    if not tasks_path.exists():
        return {}
    tasks_df = pd.read_parquet(tasks_path)
    if "task_index" not in tasks_df.columns:
        return {}
    return {int(row["task_index"]): str(task_text) for task_text, row in tasks_df.iterrows()}


def load_subtasks_lookup(dataset_root: Path) -> dict[int, list[dict[str, Any]]]:
    """Load optional ``meta/subtasks.parquet`` mapping ``episode_index`` -> subtask list."""
    subtasks_path = dataset_root / SUBTASKS_REL_PATH
    if not subtasks_path.is_file():
        return {}
    try:
        table = pq.read_table(subtasks_path)
    except Exception:
        return {}
    required = {"episode_index", "start_frame", "end_frame", "label"}
    if not required.issubset(set(table.schema.names)):
        return {}

    by_episode: dict[int, list[dict[str, Any]]] = {}
    for row in table.to_pylist():
        try:
            ep_idx = int(row["episode_index"])
            start = int(row["start_frame"])
            end = int(row["end_frame"])
            label = str(row.get("label") or "")
        except (TypeError, ValueError):
            continue
        if start < 0 or end <= start:
            continue
        by_episode.setdefault(ep_idx, []).append(
            {
                "id": str(uuid.uuid4()),
                "start_frame": start,
                "end_frame": end,
                "label": label,
            }
        )
    for items in by_episode.values():
        items.sort(key=lambda s: (s["start_frame"], s["end_frame"]))
    return by_episode


def load_episode_rows(dataset_root: Path) -> list[dict[str, Any]]:
    """Read all ``meta/episodes/*/*.parquet`` shards while skipping heavy ``stats/*`` columns."""
    episodes_dir = dataset_root / EPISODES_REL_DIR
    parquet_files = sorted(episodes_dir.glob("*/*.parquet"))
    if not parquet_files:
        raise FileNotFoundError(f"No episode parquet files found under {episodes_dir}")

    rows: list[dict[str, Any]] = []
    for pq_path in parquet_files:
        schema = pq.read_schema(pq_path)
        selected_cols = [name for name in schema.names if not name.startswith("stats/")]
        table = pq.read_table(pq_path, columns=selected_cols)
        rows.extend(table.to_pylist())

    rows.sort(key=lambda r: int(r["episode_index"]))
    return rows


def resolve_data_rel_path(template: str, chunk_index: int, file_index: int) -> str:
    """Resolve LeRobot v3 data shard path from ``info.json['data_path']``."""
    return template.format(chunk_index=chunk_index, file_index=file_index)


def resolve_video_rel_path(template: str | None, video_key: str, chunk_index: int, file_index: int) -> str:
    """Resolve LeRobot v3 concatenated video file path from ``info.json['video_path']``."""
    effective_template = template or DEFAULT_VIDEO_PATH
    return effective_template.format(video_key=video_key, chunk_index=chunk_index, file_index=file_index)


def build_video_segments(
    row: dict[str, Any],
    cameras: list[CameraInfo],
    video_path_template: str | None,
    fps: int,
    episode_length: int,
) -> list[dict[str, Any]]:
    """Extract per-camera chunk/file references and [from_timestamp, to_timestamp] bounds."""
    segments: list[dict[str, Any]] = []
    fallback_duration = episode_length / float(fps)

    for cam in cameras:
        chunk_key = f"videos/{cam.key}/chunk_index"
        file_key = f"videos/{cam.key}/file_index"
        from_key = f"videos/{cam.key}/from_timestamp"
        to_key = f"videos/{cam.key}/to_timestamp"

        if chunk_key not in row or file_key not in row:
            continue

        chunk_idx = int(row[chunk_key])
        file_idx = int(row[file_key])
        from_ts = float(row.get(from_key) or 0.0)
        to_ts = float(row.get(to_key) or (from_ts + fallback_duration))

        segments.append(
            {
                "camera_key": cam.key,
                "label": cam.label,
                "chunk_index": chunk_idx,
                "file_index": file_idx,
                "relative_path": resolve_video_rel_path(video_path_template, cam.key, chunk_idx, file_idx),
                "from_timestamp": from_ts,
                "to_timestamp": to_ts,
                "width": cam.width,
                "height": cam.height,
                "fps": cam.fps,
                "codec": cam.codec,
            }
        )
    return segments


def normalize_tasks(raw_tasks: object, task_lookup: dict[int, str], row: dict[str, Any]) -> list[str]:
    """Normalize episode task descriptions from episode metadata or tasks.parquet fallback."""
    if isinstance(raw_tasks, list) and raw_tasks:
        return [str(t) for t in raw_tasks if t is not None]
    if isinstance(raw_tasks, str) and raw_tasks:
        return [raw_tasks]
    if "task_index" in row and int(row["task_index"]) in task_lookup:
        return [task_lookup[int(row["task_index"])]]
    return ["(unlabeled task)"]
