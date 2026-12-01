"""Business logic for dataset queries, Parquet inspection, and HTTP Range streaming."""

from __future__ import annotations

import json
import math
import sqlite3
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from urllib.parse import quote

import numpy as np
import pyarrow.parquet as pq

from .database import get_connection, resolve_dataset_root
from .models import (
    AxisGroupInfo,
    CameraInfo,
    DatasetSummary,
    EpisodeDetail,
    EpisodeStatusResult,
    EpisodeSummary,
    EpisodeVideoSegment,
    ParquetColumnInfo,
)
from .scanner import resolve_video_rel_path

PREVIEW_ROW_LIMIT = 10
STREAM_CHUNK_BYTES = 262_144  # 256 KiB per streamed chunk
MAX_RANGE_CHUNK_BYTES = 4 * 1024 * 1024  # 4 MiB cap per HTTP Range response


class InvalidRangeError(ValueError):
    """Raised when an HTTP Range header cannot be satisfied for the target file size."""


def _parse_axis_info(raw_json: str | None) -> AxisGroupInfo | None:
    if not raw_json:
        return None
    return AxisGroupInfo.model_validate_json(raw_json)


def _to_json_compatible(value: object) -> object:
    """Recursively convert PyArrow / NumPy containers into JSON-safe Python primitives.

    Parquet array columns (e.g., ``observation.state``, ``action``) may yield NumPy arrays
    or nested scalar wrappers; converting them to standard Python ``list`` and ``float``/``int``
    ensures clean FastAPI JSON serialization.
    """
    if isinstance(value, np.ndarray):
        return [_to_json_compatible(item) for item in value.tolist()]
    if isinstance(value, np.generic):
        return _to_json_compatible(value.item())
    if isinstance(value, (list, tuple)):
        return [_to_json_compatible(item) for item in value]
    if isinstance(value, dict):
        return {str(k): _to_json_compatible(v) for k, v in value.items()}
    if isinstance(value, float):
        return None if (math.isnan(value) or math.isinf(value)) else value
    if isinstance(value, bytes):
        return f"<{len(value)} bytes>"
    return value


def list_datasets(db_path: Path | None = None) -> list[DatasetSummary]:
    """Return all indexed datasets ordered by dataset ID with active/deleted episode counts."""
    with get_connection(db_path) as conn:
        rows = conn.execute(
            """
            SELECT
                d.*,
                COALESCE(SUM(CASE WHEN e.is_deleted = 0 THEN 1 ELSE 0 END), 0) AS active_episodes,
                COALESCE(SUM(CASE WHEN e.is_deleted = 1 THEN 1 ELSE 0 END), 0) AS deleted_episodes
            FROM datasets d
            LEFT JOIN episodes e ON e.dataset_id = d.id
            GROUP BY d.id
            ORDER BY d.id ASC
            """
        ).fetchall()

    return [
        DatasetSummary(
            id=str(row["id"]),
            codebase_version=str(row["codebase_version"]),
            robot_type=row["robot_type"],
            fps=int(row["fps"]),
            total_episodes=int(row["total_episodes"]),
            active_episodes=int(row["active_episodes"]),
            deleted_episodes=int(row["deleted_episodes"]),
            total_frames=int(row["total_frames"]),
            total_tasks=int(row["total_tasks"]),
            cameras=[CameraInfo.model_validate(c) for c in json.loads(row["cameras_json"])],
            state_info=_parse_axis_info(row["state_info_json"]),
            action_info=_parse_axis_info(row["action_info_json"]),
            updated_at=str(row["updated_at"]),
        )
        for row in rows
    ]


def list_episodes(
    dataset_id: str,
    query: str | None = None,
    db_path: Path | None = None,
) -> list[EpisodeSummary] | None:
    """Return episodes for ``dataset_id``, optionally filtered by task text or episode index.

    Returns ``None`` if ``dataset_id`` does not exist in SQLite.
    """
    with get_connection(db_path) as conn:
        ds_exists = conn.execute("SELECT 1 FROM datasets WHERE id = ?", (dataset_id,)).fetchone()
        if ds_exists is None:
            return None

        trimmed = query.strip() if query else ""
        if trimmed:
            like_pattern = f"%{trimmed}%"
            rows = conn.execute(
                """
                SELECT id, dataset_id, episode_index, length, duration_s, tasks_json, task_summary, is_deleted
                FROM episodes
                WHERE dataset_id = ?
                  AND (
                    LOWER(task_summary) LIKE LOWER(?)
                    OR CAST(episode_index AS TEXT) LIKE ?
                  )
                ORDER BY episode_index ASC
                """,
                (dataset_id, like_pattern, like_pattern),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT id, dataset_id, episode_index, length, duration_s, tasks_json, task_summary, is_deleted
                FROM episodes
                WHERE dataset_id = ?
                ORDER BY episode_index ASC
                """,
                (dataset_id,),
            ).fetchall()

    return [
        EpisodeSummary(
            id=str(row["id"]),
            dataset_id=str(row["dataset_id"]),
            episode_index=int(row["episode_index"]),
            length=int(row["length"]),
            duration_s=float(row["duration_s"]),
            tasks=[str(t) for t in json.loads(row["tasks_json"])],
            task_summary=str(row["task_summary"]),
            is_deleted=bool(row["is_deleted"]),
        )
        for row in rows
    ]


def _load_parquet_preview(
    parquet_path: Path,
    episode_index: int,
    limit: int = PREVIEW_ROW_LIMIT,
) -> tuple[list[ParquetColumnInfo], list[dict[str, object]]]:
    """Read Parquet column schema and up to ``limit`` rows belonging to ``episode_index``."""
    if not parquet_path.is_file():
        return [], []

    schema = pq.read_schema(parquet_path)
    columns = [ParquetColumnInfo(name=field.name, arrow_type=str(field.type)) for field in schema]

    table = pq.read_table(parquet_path, filters=[("episode_index", "==", episode_index)])
    sliced = table.slice(0, limit)
    raw_rows = sliced.to_pylist()
    preview_rows: list[dict[str, object]] = [
        {str(col): _to_json_compatible(val) for col, val in row.items()} for row in raw_rows
    ]
    return columns, preview_rows


def _fetch_episode_row(conn: sqlite3.Connection, episode_id: str) -> sqlite3.Row | None:
    """Fetch joined episode + parent dataset metadata row."""
    return conn.execute(
        """
        SELECT
            e.*,
            d.root_path AS dataset_root_path,
            d.robot_type AS dataset_robot_type,
            d.fps AS dataset_fps,
            d.state_info_json AS dataset_state_info_json,
            d.action_info_json AS dataset_action_info_json
        FROM episodes e
        JOIN datasets d ON d.id = e.dataset_id
        WHERE e.id = ?
        """,
        (episode_id,),
    ).fetchone()


def get_episode_detail(episode_id: str, db_path: Path | None = None) -> EpisodeDetail | None:
    """Return full episode metadata, video segments, axis specs, and Parquet preview rows."""
    with get_connection(db_path) as conn:
        row = _fetch_episode_row(conn, episode_id)

    if row is None:
        return None

    try:
        dataset_root = resolve_dataset_root(str(row["dataset_root_path"]))
    except ValueError:
        return None
    data_parquet_path = dataset_root / str(row["data_relative_path"])
    ep_index = int(row["episode_index"])
    parquet_columns, preview_rows = _load_parquet_preview(data_parquet_path, ep_index)

    raw_segments: list[dict[str, Any]] = json.loads(row["video_segments_json"])
    cameras = [
        EpisodeVideoSegment(
            camera_key=str(seg["camera_key"]),
            label=str(seg["label"]),
            chunk_index=int(seg["chunk_index"]),
            file_index=int(seg["file_index"]),
            relative_path=str(seg["relative_path"]),
            from_timestamp=float(seg["from_timestamp"]),
            to_timestamp=float(seg["to_timestamp"]),
            width=seg.get("width"),
            height=seg.get("height"),
            fps=seg.get("fps"),
            codec=seg.get("codec"),
            stream_url=(
                f"/api/datasets/{quote(str(row['dataset_id']), safe='')}"
                f"/videos/{quote(str(seg['camera_key']), safe='')}"
                f"/{int(seg['chunk_index'])}/{int(seg['file_index'])}"
            ),
        )
        for seg in raw_segments
    ]

    return EpisodeDetail(
        id=str(row["id"]),
        dataset_id=str(row["dataset_id"]),
        episode_index=ep_index,
        robot_type=row["dataset_robot_type"],
        fps=int(row["dataset_fps"]),
        length=int(row["length"]),
        duration_s=float(row["duration_s"]),
        tasks=[str(t) for t in json.loads(row["tasks_json"])],
        task_summary=str(row["task_summary"]),
        is_deleted=bool(row["is_deleted"]),
        data_chunk_index=int(row["data_chunk_index"]),
        data_file_index=int(row["data_file_index"]),
        data_relative_path=str(row["data_relative_path"]),
        dataset_from_index=int(row["dataset_from_index"]),
        dataset_to_index=int(row["dataset_to_index"]),
        cameras=cameras,
        state_info=_parse_axis_info(row["dataset_state_info_json"]),
        action_info=_parse_axis_info(row["dataset_action_info_json"]),
        parquet_columns=parquet_columns,
        preview_rows=preview_rows,
    )


def set_episode_deleted(
    episode_id: str,
    is_deleted: bool,
    db_path: Path | None = None,
) -> EpisodeStatusResult | None:
    """Toggle the non-destructive ``is_deleted`` flag for an episode in SQLite.

    LeRobot v3 concatenates multiple episodes into shared Parquet and MP4 shards, so
    modifying source files on every delete click would be slow and error-prone. Keeping
    deletion as a reversible DB flag allows instant Undo and clean rebuild on export.
    """
    with get_connection(db_path) as conn:
        row = conn.execute(
            "SELECT id, dataset_id, episode_index FROM episodes WHERE id = ?",
            (episode_id,),
        ).fetchone()
        if row is None:
            return None

        conn.execute(
            "UPDATE episodes SET is_deleted = ? WHERE id = ?",
            (1 if is_deleted else 0, episode_id),
        )

    return EpisodeStatusResult(
        id=str(row["id"]),
        dataset_id=str(row["dataset_id"]),
        episode_index=int(row["episode_index"]),
        is_deleted=is_deleted,
    )


def resolve_episode_video_path(
    episode_id: str,
    camera_key: str,
    db_path: Path | None = None,
) -> Path | None:
    """Resolve the physical MP4 file path for ``(episode_id, camera_key)`` with traversal guard."""
    with get_connection(db_path) as conn:
        row = _fetch_episode_row(conn, episode_id)

    if row is None:
        return None

    segments: list[dict[str, Any]] = json.loads(row["video_segments_json"])
    matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
    if matched is None:
        return None

    try:
        dataset_root = resolve_dataset_root(str(row["dataset_root_path"]))
    except ValueError:
        return None
    candidate = (dataset_root / str(matched["relative_path"])).resolve()
    # Guard against malformed relative_path values escaping the dataset directory.
    if not candidate.is_relative_to(dataset_root) or not candidate.is_file():
        return None
    return candidate


def resolve_dataset_video_path(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    db_path: Path | None = None,
) -> Path | None:
    """Resolve the physical MP4 file path for ``(dataset_id, camera_key, chunk_index, file_index)``."""
    if chunk_index < 0 or file_index < 0:
        return None

    with get_connection(db_path) as conn:
        row = conn.execute(
            "SELECT root_path, video_path_template, cameras_json FROM datasets WHERE id = ?",
            (dataset_id,),
        ).fetchone()

    if row is None:
        return None

    registered_cameras = json.loads(row["cameras_json"])
    if not any(str(cam.get("key")) == camera_key for cam in registered_cameras):
        return None

    try:
        dataset_root = resolve_dataset_root(str(row["root_path"]))
    except ValueError:
        return None

    rel_path = resolve_video_rel_path(
        row["video_path_template"],
        camera_key,
        chunk_index,
        file_index,
    )
    candidate = (dataset_root / rel_path).resolve()
    if not candidate.is_relative_to(dataset_root) or not candidate.is_file():
        return None
    return candidate


def parse_byte_range(
    range_header: str,
    file_size: int,
    max_range_bytes: int | None = None,
) -> tuple[int, int]:
    """Parse an RFC 9110 single-range ``Range: bytes=...`` header into inclusive ``(start, end)``.

    Supports standard open-ended (``bytes=0-``), closed (``bytes=0-1023``), and suffix
    (``bytes=-512``) byte specs. Clamps ``end`` to ``file_size - 1`` (and optionally caps
    response length to ``max_range_bytes`` so large MP4 preloads do not monopolize browser
    connections). Raises ``InvalidRangeError`` when the requested range is invalid.
    """
    if max_range_bytes is not None and max_range_bytes <= 0:
        raise ValueError("max_range_bytes must be positive")
    if file_size <= 0:
        raise InvalidRangeError("Cannot serve byte range from an empty file")

    header = range_header.strip()
    if not header.lower().startswith("bytes="):
        raise InvalidRangeError("Only 'bytes=' range unit is supported")

    range_spec = header[6:].strip()
    if "," in range_spec or "-" not in range_spec:
        raise InvalidRangeError("Multipart or malformed byte range is not supported")

    start_str, end_str = range_spec.split("-", 1)
    start_str = start_str.strip()
    end_str = end_str.strip()

    if not start_str and not end_str:
        raise InvalidRangeError("Empty byte range specification")

    if not start_str:
        # Suffix byte-range: last N bytes of the file.
        try:
            suffix_len = int(end_str)
        except ValueError as exc:
            raise InvalidRangeError("Invalid suffix byte range") from exc
        if suffix_len <= 0:
            raise InvalidRangeError("Suffix byte length must be positive")
        effective_suffix = min(suffix_len, max_range_bytes) if max_range_bytes is not None else suffix_len
        start = max(0, file_size - effective_suffix)
        return start, file_size - 1

    try:
        start = int(start_str)
        end = int(end_str) if end_str else file_size - 1
    except ValueError as exc:
        raise InvalidRangeError("Non-integer byte range bounds") from exc

    if start < 0 or start >= file_size or end < start:
        raise InvalidRangeError("Requested byte range is outside file bounds")

    capped_end = min(end, file_size - 1)
    if max_range_bytes is not None:
        capped_end = min(capped_end, start + max_range_bytes - 1)
    return start, capped_end


def iter_file_range(
    file_path: Path,
    start: int,
    end: int,
    chunk_size: int = STREAM_CHUNK_BYTES,
) -> Iterator[bytes]:
    """Stream inclusive byte slice ``[start, end]`` from disk in fixed-size chunks."""
    remaining = end - start + 1
    with file_path.open("rb") as handle:
        handle.seek(start)
        while remaining > 0:
            chunk = handle.read(min(chunk_size, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
