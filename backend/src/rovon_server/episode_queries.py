"""Curated episode detail, Parquet preview, and resolved clip metadata queries."""

from __future__ import annotations

import json
import math
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload

from .database import CuratedEpisode, Dataset, Episode, User, session_scope
from .editor import (
    EditNotFoundError,
    compute_episode_ordinal_index,
    get_history_state,
    parse_curated_id,
    set_curated_episode_deleted,
)
from .models import (
    CameraInfo,
    CompactResolvedClip,
    CompactResolvedClipCamera,
    CuratedEpisodeDetail,
    EpisodeEditorSummary,
    EpisodeStatusResult,
    EpisodeVideoSegment,
    ParquetColumnInfo,
    ParquetPreviewResponse,
    ResolvedClipCamera,
    ResolvedClipItem,
    ResolvedDatasetEpisodeItem,
    ResolvedDatasetEpisodesResponse,
)
from .profile import build_avatar_url
from .s3_virtual_root import materialize_s3_virtual_root
from .storage_backend import StorageKeyError, get_storage_backend, resolve_dataset_root_via_backend
from .storage_s3 import S3StorageBackend
from .telemetry_queries import (
    _BoundedLruCache,
    _clips_fingerprint,
    _load_curated_episode_source_snapshot,
    _parse_axis_info,
)

PREVIEW_ROW_LIMIT = 10
PREVIEW_CACHE_CAPACITY = 128

_preview_cache: _BoundedLruCache[tuple[str, str, int], tuple[list[ParquetColumnInfo], list[dict[str, object]]]] = _BoundedLruCache(
    PREVIEW_CACHE_CAPACITY
)


def _format_iso_timestamp(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    utc_dt = dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    return utc_dt.isoformat()


def _load_editors_by_id(
    db: Session,
    user_ids: set[uuid.UUID],
) -> dict[uuid.UUID, EpisodeEditorSummary]:
    if not user_ids:
        return {}
    users = list(db.scalars(select(User).where(User.id.in_(user_ids))).all())
    return {
        usr.id: EpisodeEditorSummary(
            user_id=str(usr.id),
            username=usr.username,
            display_name=usr.display_name,
            avatar_url=build_avatar_url(usr.id, usr.avatar_version),
        )
        for usr in users
    }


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


def _compute_episode_curation_flags(
    clips: Sequence[dict[str, Any]],
    task_text: str,
    source_by_id: dict[str, Episode],
) -> tuple[bool, bool, bool]:
    """Compute ``(is_trimmed, is_merged, is_edited)`` uniformly across list endpoints."""
    is_merged = len(clips) > 1
    is_trimmed = any(
        _is_clip_trimmed(c, source_by_id.get(str(c["source_episode_id"])))
        for c in clips
    )
    first_src = (
        source_by_id.get(str(clips[0]["source_episode_id"]))
        if clips
        else None
    )
    task_changed = first_src is not None and task_text != first_src.task_summary
    is_edited = is_merged or is_trimmed or task_changed
    return is_trimmed, is_merged, is_edited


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


def _get_cached_parquet_preview(
    dataset_root: Path,
    episode_id: str,
    raw_clips: Sequence[dict[str, Any]],
    source_by_id: dict[str, Episode],
    fps: int,
    *,
    cache_key_prefix: str | None = None,
) -> tuple[list[ParquetColumnInfo], list[dict[str, object]]]:
    """Return cached or freshly sliced Data-tab Parquet preview for a curated episode."""
    key_root = cache_key_prefix if cache_key_prefix is not None else str(dataset_root)
    cache_key = (episode_id, f"{key_root}:{_clips_fingerprint(raw_clips)}", fps)
    cached = _preview_cache.get(cache_key)
    if cached is not None:
        return cached

    columns, rows = _load_curated_parquet_preview(
        dataset_root=dataset_root,
        clips=raw_clips,
        source_by_id=source_by_id,
        fps=fps,
    )
    _preview_cache.set(cache_key, (columns, rows))
    return columns, rows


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


def list_resolved_dataset_episodes(
    dataset_id: str,
    actor_id: str | None = None,
    session: Session | None = None,
) -> ResolvedDatasetEpisodesResponse | None:
    """Return all curated episodes and resolved clip coordinates in one DB query (zero Parquet I/O)."""
    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None

        curated_rows = list(
            db.scalars(
                select(CuratedEpisode)
                .where(CuratedEpisode.dataset_id == dataset_id)
                .order_by(CuratedEpisode.sort_key.asc())
            ).all()
        )
        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.dataset_id == dataset_id)).all()
        }
        history = get_history_state(dataset_id, actor_id=actor_id, session=db)

        fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        robot_type = dataset.robot_type
        cameras = [CameraInfo.model_validate(c) for c in json.loads(dataset.cameras_json)]
        state_info = _parse_axis_info(dataset.state_info_json)
        action_info = _parse_axis_info(dataset.action_info_json)
        row_snapshots = [
            (
                str(ce.id),
                str(ce.sort_key),
                int(ce.version),
                idx,
                ce.task_text,
                bool(ce.is_deleted),
                list(ce.clips),
            )
            for idx, ce in enumerate(curated_rows)
        ]

    resolved_items: list[ResolvedDatasetEpisodeItem] = []
    for ce_id_str, sort_key, ce_version, ordinal_idx, task_text, is_deleted, raw_clips in row_snapshots:
        resolved_clips, clip_boundaries, _ = _resolve_clips_metadata(
            dataset_id=dataset_id,
            fps=fps,
            raw_clips=raw_clips,
            source_by_id=source_by_id,
        )
        is_trimmed, is_merged, is_edited = _compute_episode_curation_flags(
            raw_clips, task_text, source_by_id
        )
        length = sum(c.frame_count for c in resolved_clips)
        compact_clips = [
            CompactResolvedClip(
                clip_index=clip.clip_index,
                source_episode_id=clip.source_episode_id,
                source_episode_index=clip.source_episode_index,
                source_total_frames=clip.source_total_frames,
                start_frame=clip.start_frame,
                end_frame=clip.end_frame,
                frame_count=clip.frame_count,
                timeline_start_frame=clip.timeline_start_frame,
                timeline_end_frame=clip.timeline_end_frame,
                fps=clip.fps,
                chunk_index=clip.chunk_index,
                file_index=clip.file_index,
                from_timestamp=clip.from_timestamp,
                to_timestamp=clip.to_timestamp,
                cameras=[
                    CompactResolvedClipCamera(
                        camera_key=cam.camera_key,
                        chunk_index=cam.chunk_index,
                        file_index=cam.file_index,
                        from_timestamp=cam.from_timestamp,
                        to_timestamp=cam.to_timestamp,
                        source_from_timestamp=cam.source_from_timestamp,
                        source_to_timestamp=cam.source_to_timestamp,
                    )
                    for cam in clip.cameras
                ],
            )
            for clip in resolved_clips
        ]
        resolved_items.append(
            ResolvedDatasetEpisodeItem(
                id=ce_id_str,
                sort_key=sort_key,
                version=ce_version,
                display_order=ordinal_idx,
                episode_index=ordinal_idx,
                length=length,
                duration_s=length / float(fps),
                task_summary=task_text,
                is_deleted=is_deleted,
                clip_count=len(compact_clips),
                is_trimmed=is_trimmed,
                is_merged=is_merged,
                is_edited=is_edited,
                clip_boundaries=clip_boundaries,
                clips=compact_clips,
            )
        )

    url_template = (
        f"/api/datasets/{quote(dataset_id, safe='')}/videos/{{camera_key}}/{{chunk_index}}/{{file_index}}"
    )
    return ResolvedDatasetEpisodesResponse(
        dataset_id=dataset_id,
        robot_type=robot_type,
        fps=fps,
        video_stream_url_template=url_template,
        cameras=cameras,
        state_info=state_info,
        action_info=action_info,
        history=history,
        episodes=resolved_items,
    )


def get_episode_parquet_preview(
    episode_id: str,
    session: Session | None = None,
) -> ParquetPreviewResponse | None:
    """Return LRU-cached top Parquet preview rows on demand when viewing the Data tab."""
    snapshot = _load_curated_episode_source_snapshot(episode_id, session=session)
    if snapshot is None:
        return None

    columns, rows = _get_cached_parquet_preview(
        dataset_root=snapshot.dataset_root,
        episode_id=snapshot.episode_id,
        raw_clips=snapshot.raw_clips,
        source_by_id=snapshot.source_by_id,
        fps=snapshot.fps,
    )
    return ParquetPreviewResponse(
        episode_id=snapshot.episode_id,
        parquet_columns=columns,
        preview_rows=rows,
    )


def get_episode_detail(
    episode_id: str,
    session: Session | None = None,
    include_preview: bool = True,
    actor_id: str | None = None,
) -> CuratedEpisodeDetail | None:
    """Return curated episode metadata, resolved clips, optional Parquet preview, and history."""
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
        history = get_history_state(ce.dataset_id, actor_id=actor_id, session=db)

        dataset_id = dataset.id
        dataset_root_path = dataset.root_path
        dataset_robot_type = dataset.robot_type
        dataset_fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        dataset_state_info_json = dataset.state_info_json
        dataset_action_info_json = dataset.action_info_json
        ce_id_str = str(ce.id)
        ce_sort_key = str(ce.sort_key)
        ce_version = int(ce.version)
        ce_ordinal_index = compute_episode_ordinal_index(db, dataset_id, ce_sort_key)
        ce_task_text = ce.task_text
        ce_is_deleted = bool(ce.is_deleted)
        ce_updated_at = _format_iso_timestamp(ce.updated_at)
        ce_updated_by_user = (
            _load_editors_by_id(db, {ce.updated_by}).get(ce.updated_by)
            if ce.updated_by is not None
            else None
        )
        raw_clips = list(ce.clips)
        raw_subtasks = list(ce.subtasks) if ce.subtasks else []

    if include_preview:
        backend = get_storage_backend()
        if isinstance(backend, S3StorageBackend):
            try:
                root_key = backend.normalize_dataset_root_key(dataset_root_path)
            except StorageKeyError:
                return None
            s3_cache_prefix = f"s3:{root_key}"
            cache_key = (ce_id_str, f"{s3_cache_prefix}:{_clips_fingerprint(raw_clips)}", dataset_fps)
            cached_preview = _preview_cache.get(cache_key)
            if cached_preview is not None:
                parquet_columns, preview_rows = cached_preview
            else:
                rel_paths = [
                    str(source_by_id[str(c["source_episode_id"])].data_relative_path)
                    for c in raw_clips
                    if str(c["source_episode_id"]) in source_by_id
                ]
                with materialize_s3_virtual_root(backend, root_key, rel_paths) as view_root:
                    parquet_columns, preview_rows = _get_cached_parquet_preview(
                        dataset_root=view_root,
                        episode_id=ce_id_str,
                        raw_clips=raw_clips,
                        source_by_id=source_by_id,
                        fps=dataset_fps,
                        cache_key_prefix=s3_cache_prefix,
                    )
        else:
            try:
                dataset_root = resolve_dataset_root_via_backend(dataset_root_path)
            except ValueError:
                return None

            parquet_columns, preview_rows = _get_cached_parquet_preview(
                dataset_root=dataset_root,
                episode_id=ce_id_str,
                raw_clips=raw_clips,
                source_by_id=source_by_id,
                fps=dataset_fps,
            )
    else:
        parquet_columns, preview_rows = [], []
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
        sort_key=ce_sort_key,
        version=ce_version,
        display_order=ce_ordinal_index,
        episode_index=ce_ordinal_index,
        robot_type=dataset_robot_type,
        fps=dataset_fps,
        length=total_length,
        duration_s=total_length / float(dataset_fps),
        tasks=[ce_task_text],
        task_summary=ce_task_text,
        is_deleted=ce_is_deleted,
        clips=resolved_clips,
        clip_boundaries=clip_boundaries,
        subtasks=raw_subtasks,
        is_trimmed=is_trimmed,
        is_merged=len(resolved_clips) > 1,
        cameras=first_cameras,
        state_info=_parse_axis_info(dataset_state_info_json),
        action_info=_parse_axis_info(dataset_action_info_json),
        parquet_columns=parquet_columns,
        preview_rows=preview_rows,
        history=history,
        updated_at=ce_updated_at,
        updated_by_user=ce_updated_by_user,
    )


def set_episode_deleted(
    episode_id: str,
    is_deleted: bool,
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EpisodeStatusResult | None:
    """Toggle logical ``is_deleted`` on a curated episode (returning ``None`` when missing)."""
    try:
        return set_curated_episode_deleted(
            episode_id,
            is_deleted=is_deleted,
            expected_version=expected_version,
            actor_id=actor_id,
            editor_user_id=editor_user_id,
            session=session,
        )
    except EditNotFoundError:
        return None
