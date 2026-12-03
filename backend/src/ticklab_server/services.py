"""Business logic for curated dataset queries, Parquet preview, and HTTP Range streaming."""

from __future__ import annotations

import json
import math
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any
from urllib.parse import quote

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from sqlalchemy import String, cast, or_, select
from sqlalchemy.orm import Session, joinedload

from .database import CuratedEpisode, Dataset, Episode, resolve_dataset_root, session_scope
from .editor import (
    EditNotFoundError,
    compute_total_frames,
    get_history_state,
    parse_curated_id,
    set_curated_episode_deleted,
)
from .models import (
    AxisGroupInfo,
    CameraInfo,
    CuratedEpisodeDetail,
    DatasetSummary,
    EpisodeStatusResult,
    EpisodeSummary,
    EpisodeVideoSegment,
    ParquetColumnInfo,
    ResolvedClipCamera,
    ResolvedClipItem,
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


def _is_clip_trimmed(clip: dict[str, Any], source_ep: Episode | None) -> bool:
    """Return True if a clip covers less than its full underlying source episode."""
    if source_ep is None:
        return False
    return int(clip["start_frame"]) > 0 or int(clip["end_frame"]) < max(0, int(source_ep.length) - 1)


def list_datasets(session: Session | None = None) -> list[DatasetSummary]:
    """Return all indexed datasets ordered by ID with curated active/deleted counts."""
    with session_scope(session) as db:
        datasets = list(db.scalars(select(Dataset).order_by(Dataset.id.asc())).all())
        curated_rows = list(
            db.execute(
                select(
                    CuratedEpisode.dataset_id,
                    CuratedEpisode.is_deleted,
                    CuratedEpisode.clips,
                    CuratedEpisode.task_text,
                )
            ).all()
        )

    stats_by_ds: dict[str, dict[str, Any]] = {}
    for ds_id, is_deleted, clips, task_text in curated_rows:
        bucket = stats_by_ds.setdefault(
            str(ds_id),
            {"active": 0, "deleted": 0, "frames": 0, "tasks": set()},
        )
        if bool(is_deleted):
            bucket["deleted"] += 1
        else:
            bucket["active"] += 1
            bucket["frames"] += compute_total_frames(clips)
            bucket["tasks"].add(str(task_text))

    summaries: list[DatasetSummary] = []
    for ds in datasets:
        ds_stats = stats_by_ds.get(ds.id)
        if ds_stats is not None:
            active_eps = int(ds_stats["active"])
            deleted_eps = int(ds_stats["deleted"])
            total_eps = active_eps + deleted_eps
            total_frames = int(ds_stats["frames"])
            total_tasks = len(ds_stats["tasks"])
        else:
            active_eps = 0
            deleted_eps = 0
            total_eps = int(ds.total_episodes)
            total_frames = int(ds.total_frames)
            total_tasks = int(ds.total_tasks)

        summaries.append(
            DatasetSummary(
                id=ds.id,
                codebase_version=ds.codebase_version,
                robot_type=ds.robot_type,
                fps=int(ds.fps),
                total_episodes=total_eps,
                active_episodes=active_eps,
                deleted_episodes=deleted_eps,
                total_frames=total_frames,
                total_tasks=total_tasks,
                cameras=[CameraInfo.model_validate(c) for c in json.loads(ds.cameras_json)],
                state_info=_parse_axis_info(ds.state_info_json),
                action_info=_parse_axis_info(ds.action_info_json),
                updated_at=ds.updated_at,
            )
        )
    return summaries


def list_episodes(
    dataset_id: str,
    query: str | None = None,
    session: Session | None = None,
) -> list[EpisodeSummary] | None:
    """Return curated episodes for ``dataset_id`` ordered by ``display_order``."""
    with session_scope(session) as db:
        ds = db.get(Dataset, dataset_id)
        if ds is None:
            return None
        fps = int(ds.fps) if int(ds.fps) > 0 else 30

        stmt = (
            select(CuratedEpisode)
            .where(CuratedEpisode.dataset_id == dataset_id)
            .order_by(CuratedEpisode.display_order.asc())
        )
        trimmed = query.strip() if query else ""
        if trimmed:
            like_pattern = f"%{trimmed}%"
            stmt = stmt.where(
                or_(
                    CuratedEpisode.task_text.ilike(like_pattern),
                    cast(CuratedEpisode.display_order, String).like(like_pattern),
                )
            )
        curated_rows = list(db.scalars(stmt).all())
        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.dataset_id == dataset_id)).all()
        }

    summaries: list[EpisodeSummary] = []
    for ce in curated_rows:
        length = compute_total_frames(ce.clips)
        clip_count = len(ce.clips)
        is_merged = clip_count > 1
        is_trimmed = any(
            _is_clip_trimmed(c, source_by_id.get(str(c["source_episode_id"])))
            for c in ce.clips
        )
        first_src = (
            source_by_id.get(str(ce.clips[0]["source_episode_id"]))
            if ce.clips
            else None
        )
        task_changed = first_src is not None and ce.task_text != first_src.task_summary
        is_edited = is_merged or is_trimmed or task_changed

        summaries.append(
            EpisodeSummary(
                id=str(ce.id),
                dataset_id=ce.dataset_id,
                display_order=int(ce.display_order),
                episode_index=int(ce.display_order),
                length=length,
                duration_s=length / float(fps),
                tasks=[ce.task_text],
                task_summary=ce.task_text,
                is_deleted=bool(ce.is_deleted),
                clip_count=clip_count,
                is_trimmed=is_trimmed,
                is_merged=is_merged,
                is_edited=is_edited,
            )
        )
    return summaries


def _load_curated_parquet_preview(
    dataset_root: Path,
    clips: Sequence[dict[str, Any]],
    source_by_id: dict[str, Episode],
    fps: int,
    limit: int = PREVIEW_ROW_LIMIT,
) -> tuple[list[ParquetColumnInfo], list[dict[str, object]]]:
    """Read Parquet schema and the first ``limit`` rows across ordered active clip slices.

    Why: when an episode is trimmed or merged, the Data tab must preview rows starting at
    the first curated frame (with renumbered ``frame_index`` and ``timestamp``) rather than
    stale raw frame 0 of the underlying source shard.
    """
    columns: list[ParquetColumnInfo] = []
    preview_rows: list[dict[str, object]] = []
    table_cache: dict[tuple[str, int], pa.Table] = {}
    safe_fps = float(fps) if fps > 0 else 30.0
    curated_frame_idx = 0

    for clip in clips:
        if len(preview_rows) >= limit:
            break

        src_id = str(clip["source_episode_id"])
        src_ep = source_by_id.get(src_id)
        if src_ep is None:
            continue

        rel_path = src_ep.data_relative_path
        parquet_path = dataset_root / rel_path
        if not parquet_path.is_file():
            continue

        if not columns:
            schema = pq.read_schema(parquet_path)
            columns = [
                ParquetColumnInfo(name=field.name, arrow_type=str(field.type))
                for field in schema
            ]

        cache_key = (rel_path, int(src_ep.episode_index))
        ep_table = table_cache.get(cache_key)
        if ep_table is None:
            ep_table = pq.read_table(
                parquet_path,
                filters=[("episode_index", "==", int(src_ep.episode_index))],
            )
            table_cache[cache_key] = ep_table

        start_frame = int(clip["start_frame"])
        end_frame = int(clip["end_frame"])
        clip_len = max(0, end_frame - start_frame + 1)
        remaining = limit - len(preview_rows)
        take_count = min(clip_len, remaining, max(0, ep_table.num_rows - start_frame))
        if take_count <= 0:
            continue

        raw_rows = ep_table.slice(start_frame, take_count).to_pylist()
        for row in raw_rows:
            converted = {str(col): _to_json_compatible(val) for col, val in row.items()}
            if "frame_index" in converted:
                converted["frame_index"] = curated_frame_idx
            if "timestamp" in converted:
                converted["timestamp"] = round(curated_frame_idx / safe_fps, 6)
            preview_rows.append(converted)
            curated_frame_idx += 1

    return columns, preview_rows


def _resolve_clips_metadata(
    dataset_id: str,
    fps: int,
    raw_clips: Sequence[dict[str, Any]],
    source_by_id: dict[str, Episode],
) -> tuple[list[ResolvedClipItem], list[int], bool]:
    """Resolve clip array entries into global timeline bounds and physical MP4 stream URLs."""
    resolved_clips: list[ResolvedClipItem] = []
    clip_boundaries: list[int] = []
    is_trimmed = False
    timeline_cursor = 0
    safe_fps = float(fps) if fps > 0 else 30.0

    for idx, clip in enumerate(raw_clips):
        src_id = str(clip["source_episode_id"])
        src_ep = source_by_id.get(src_id)
        if src_ep is None:
            continue

        start_frame = int(clip["start_frame"])
        end_frame = int(clip["end_frame"])
        frame_count = max(1, end_frame - start_frame + 1)
        if _is_clip_trimmed(clip, src_ep):
            is_trimmed = True

        if idx > 0:
            clip_boundaries.append(timeline_cursor)

        raw_segments: list[dict[str, Any]] = json.loads(src_ep.video_segments_json)
        resolved_cameras: list[ResolvedClipCamera] = []
        for seg in raw_segments:
            src_from = float(seg["from_timestamp"])
            src_to = float(seg["to_timestamp"])
            clip_from = src_from + start_frame / safe_fps
            raw_clip_to = src_from + (end_frame + 1) / safe_fps
            clip_to = min(src_to, raw_clip_to) if src_to > clip_from else (clip_from + frame_count / safe_fps)
            chunk_idx = int(seg["chunk_index"])
            file_idx = int(seg["file_index"])
            cam_key = str(seg["camera_key"])
            resolved_cameras.append(
                ResolvedClipCamera(
                    camera_key=cam_key,
                    label=str(seg["label"]),
                    chunk_index=chunk_idx,
                    file_index=file_idx,
                    relative_path=str(seg["relative_path"]),
                    from_timestamp=clip_from,
                    to_timestamp=clip_to,
                    source_from_timestamp=src_from,
                    source_to_timestamp=src_to,
                    width=seg.get("width"),
                    height=seg.get("height"),
                    fps=seg.get("fps"),
                    codec=seg.get("codec"),
                    stream_url=(
                        f"/api/datasets/{quote(dataset_id, safe='')}"
                        f"/videos/{quote(cam_key, safe='')}"
                        f"/{chunk_idx}/{file_idx}"
                    ),
                )
            )

        lead_cam = resolved_cameras[0] if resolved_cameras else None
        resolved_clips.append(
            ResolvedClipItem(
                clip_index=idx,
                source_episode_id=src_id,
                source_episode_index=int(src_ep.episode_index),
                source_total_frames=int(src_ep.length),
                start_frame=start_frame,
                end_frame=end_frame,
                frame_count=frame_count,
                timeline_start_frame=timeline_cursor,
                timeline_end_frame=timeline_cursor + frame_count - 1,
                fps=fps,
                chunk_index=lead_cam.chunk_index if lead_cam else int(src_ep.data_chunk_index),
                file_index=lead_cam.file_index if lead_cam else int(src_ep.data_file_index),
                from_timestamp=lead_cam.from_timestamp if lead_cam else 0.0,
                to_timestamp=lead_cam.to_timestamp if lead_cam else (frame_count / safe_fps),
                cameras=resolved_cameras,
            )
        )
        timeline_cursor += frame_count

    return resolved_clips, clip_boundaries, is_trimmed


def get_episode_detail(
    episode_id: str,
    session: Session | None = None,
) -> CuratedEpisodeDetail | None:
    """Return full curated episode metadata, resolved clips, Parquet preview, and history."""
    try:
        curated_uuid = parse_curated_id(episode_id)
    except EditNotFoundError:
        return None

    with session_scope(session) as db:
        ce = db.scalar(
            select(CuratedEpisode)
            .options(joinedload(CuratedEpisode.dataset))
            .where(CuratedEpisode.id == curated_uuid)
        )
        if ce is None:
            return None

        dataset = ce.dataset
        source_ids = [str(c["source_episode_id"]) for c in ce.clips]
        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all()
        }
        history = get_history_state(ce.dataset_id, session=db)

        dataset_id = dataset.id
        dataset_root_path = dataset.root_path
        dataset_robot_type = dataset.robot_type
        dataset_fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        dataset_state_info_json = dataset.state_info_json
        dataset_action_info_json = dataset.action_info_json
        ce_id_str = str(ce.id)
        ce_display_order = int(ce.display_order)
        ce_task_text = ce.task_text
        ce_is_deleted = bool(ce.is_deleted)
        raw_clips = list(ce.clips)

    try:
        dataset_root = resolve_dataset_root(dataset_root_path)
    except ValueError:
        return None

    parquet_columns, preview_rows = _load_curated_parquet_preview(
        dataset_root=dataset_root,
        clips=raw_clips,
        source_by_id=source_by_id,
        fps=dataset_fps,
    )
    resolved_clips, clip_boundaries, is_trimmed = _resolve_clips_metadata(
        dataset_id=dataset_id,
        fps=dataset_fps,
        raw_clips=raw_clips,
        source_by_id=source_by_id,
    )
    total_length = sum(c.frame_count for c in resolved_clips)

    first_cameras: list[EpisodeVideoSegment] = []
    if resolved_clips:
        first_cameras = [
            EpisodeVideoSegment(
                camera_key=cam.camera_key,
                label=cam.label,
                chunk_index=cam.chunk_index,
                file_index=cam.file_index,
                relative_path=cam.relative_path,
                from_timestamp=cam.from_timestamp,
                to_timestamp=cam.to_timestamp,
                width=cam.width,
                height=cam.height,
                fps=cam.fps,
                codec=cam.codec,
                stream_url=cam.stream_url,
            )
            for cam in resolved_clips[0].cameras
        ]

    return CuratedEpisodeDetail(
        id=ce_id_str,
        dataset_id=dataset_id,
        display_order=ce_display_order,
        episode_index=ce_display_order,
        robot_type=dataset_robot_type,
        fps=dataset_fps,
        length=total_length,
        duration_s=total_length / float(dataset_fps),
        tasks=[ce_task_text],
        task_summary=ce_task_text,
        is_deleted=ce_is_deleted,
        clips=resolved_clips,
        clip_boundaries=clip_boundaries,
        is_trimmed=is_trimmed,
        is_merged=len(resolved_clips) > 1,
        cameras=first_cameras,
        state_info=_parse_axis_info(dataset_state_info_json),
        action_info=_parse_axis_info(dataset_action_info_json),
        parquet_columns=parquet_columns,
        preview_rows=preview_rows,
        history=history,
    )


def set_episode_deleted(
    episode_id: str,
    is_deleted: bool,
    session: Session | None = None,
) -> EpisodeStatusResult | None:
    """Toggle logical ``is_deleted`` on a curated episode (returning ``None`` when missing)."""
    try:
        return set_curated_episode_deleted(episode_id, is_deleted=is_deleted, session=session)
    except EditNotFoundError:
        return None


def resolve_episode_video_path(
    episode_id: str,
    camera_key: str,
    session: Session | None = None,
) -> Path | None:
    """Resolve the physical MP4 file path for a curated or source episode + camera."""
    with session_scope(session) as db:
        source_ep: Episode | None = None
        try:
            curated_uuid = parse_curated_id(episode_id)
            ce = db.get(CuratedEpisode, curated_uuid)
            if ce is not None and ce.clips:
                first_src_id = str(ce.clips[0]["source_episode_id"])
                source_ep = db.scalar(
                    select(Episode)
                    .options(joinedload(Episode.dataset))
                    .where(Episode.id == first_src_id)
                )
        except EditNotFoundError:
            source_ep = db.scalar(
                select(Episode)
                .options(joinedload(Episode.dataset))
                .where(Episode.id == episode_id)
            )

        if source_ep is None:
            return None
        dataset_root_path = source_ep.dataset.root_path
        video_segments_json = source_ep.video_segments_json

    segments: list[dict[str, Any]] = json.loads(video_segments_json)
    matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
    if matched is None:
        return None

    try:
        dataset_root = resolve_dataset_root(dataset_root_path)
    except ValueError:
        return None
    candidate = (dataset_root / str(matched["relative_path"])).resolve()
    if not candidate.is_relative_to(dataset_root) or not candidate.is_file():
        return None
    return candidate


def resolve_dataset_video_path(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    session: Session | None = None,
) -> Path | None:
    """Resolve the physical MP4 file path for ``(dataset_id, camera_key, chunk_index, file_index)``."""
    if chunk_index < 0 or file_index < 0:
        return None

    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        root_path = dataset.root_path
        video_path_template = dataset.video_path_template
        cameras_json = dataset.cameras_json

    registered_cameras = json.loads(cameras_json)
    if not any(str(cam.get("key")) == camera_key for cam in registered_cameras):
        return None

    try:
        dataset_root = resolve_dataset_root(root_path)
    except ValueError:
        return None

    rel_path = resolve_video_rel_path(
        video_path_template,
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
    """Parse an RFC 9110 single-range ``Range: bytes=...`` header into inclusive ``(start, end)``."""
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
