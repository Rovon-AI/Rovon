"""Business logic for curated dataset queries, Parquet preview, telemetry shards, and video lookup."""

from __future__ import annotations

import json
import math
import threading
import uuid
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Generic, TypeVar
from urllib.parse import quote

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from sqlalchemy import String, cast, func, or_, select, text
from sqlalchemy.orm import Session, joinedload

from .authorization import authorize_team_access
from .database import (
    CuratedEpisode,
    Dataset,
    Episode,
    Team,
    TeamMember,
    User,
    resolve_dataset_root,
    session_scope,
)
from .editor import (
    EditNotFoundError,
    compute_episode_ordinal_index,
    compute_total_frames,
    get_history_state,
    parse_curated_id,
    set_curated_episode_deleted,
)
from .models import (
    AxisGroupInfo,
    CameraInfo,
    CompactResolvedClip,
    CompactResolvedClipCamera,
    CuratedEpisodeDetail,
    DatasetSummary,
    EpisodeEditorSummary,
    EpisodeStatusResult,
    EpisodeSummary,
    EpisodeTelemetryResponse,
    EpisodeVideoSegment,
    PaginatedDatasetEpisodesResponse,
    ParquetColumnInfo,
    ParquetPreviewResponse,
    ResolvedClipCamera,
    ResolvedClipItem,
    ResolvedDatasetEpisodeItem,
    ResolvedDatasetEpisodesResponse,
    WorkspaceBootstrapResponse,
)
from .profile import build_avatar_url
from .scanner import resolve_video_rel_path
from .teams import list_user_teams
from .telemetry_blocks import TELEMETRY_BLOCK_SIZE, TelemetrySlotSpec
from .video_sprites import SPRITE_BLOCK_SIZE, SpriteSlotSpec

PREVIEW_ROW_LIMIT = 10
PREVIEW_CACHE_CAPACITY = 128
TELEMETRY_CACHE_CAPACITY = 128
EPISODE_TELEMETRY_CACHE_CAPACITY = 256
DEFAULT_EPISODE_PAGE_LIMIT = 200
MAX_EPISODE_PAGE_LIMIT = 1000
TELEMETRY_ROUND_DECIMALS = 6
EPISODE_INDEX_COLUMN = "episode_index"
STATE_FEATURE_KEY = "observation.state"
ACTION_FEATURE_KEY = "action"

_K = TypeVar("_K")
_V = TypeVar("_V")


@dataclass(frozen=True)
class _CachedEpisodeTelemetry:
    """In-memory transposed state/action sequences for one source episode."""

    state_series: list[list[float | None]]
    action_series: list[list[float | None]]
    frame_count: int


class _BoundedLruCache(Generic[_K, _V]):
    """Thread-safe bounded LRU cache for parsed Parquet previews and telemetry series."""

    def __init__(self, max_entries: int) -> None:
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._entries: OrderedDict[_K, _V] = OrderedDict()

    def get(self, key: _K) -> _V | None:
        with self._lock:
            value = self._entries.get(key)
            if value is None:
                return None
            self._entries.move_to_end(key)
            return value

    def set(self, key: _K, value: _V) -> None:
        with self._lock:
            if key in self._entries:
                self._entries.move_to_end(key)
            self._entries[key] = value
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)


_preview_cache: _BoundedLruCache[tuple[str, str, int], tuple[list[ParquetColumnInfo], list[dict[str, object]]]] = _BoundedLruCache(
    PREVIEW_CACHE_CAPACITY
)
_telemetry_cache: _BoundedLruCache[tuple[str, str, int], EpisodeTelemetryResponse] = _BoundedLruCache(
    TELEMETRY_CACHE_CAPACITY
)
_episode_telemetry_cache: _BoundedLruCache[tuple[str, int, int, int], _CachedEpisodeTelemetry] = _BoundedLruCache(
    EPISODE_TELEMETRY_CACHE_CAPACITY
)

_DATASET_STATS_SQL = text(
    """
    SELECT
        ce.dataset_id,
        COUNT(*) FILTER (WHERE NOT ce.is_deleted) AS active_episodes,
        COUNT(*) FILTER (WHERE ce.is_deleted) AS deleted_episodes,
        COUNT(DISTINCT ce.task_text) FILTER (WHERE NOT ce.is_deleted) AS total_tasks,
        COALESCE(SUM(ce.frame_count) FILTER (WHERE NOT ce.is_deleted), 0) AS total_frames
    FROM curated_episodes AS ce
    GROUP BY ce.dataset_id
    """
)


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


def list_datasets(
    session: Session | None = None,
    *,
    team_id: uuid.UUID | None = None,
    user_id: uuid.UUID | None = None,
) -> list[DatasetSummary]:
    """Return indexed datasets (optionally scoped to a team or user's teams) with aggregated counts."""
    with session_scope(session) as db:
        stmt = select(Dataset, Team.name).join(Team, Dataset.team_id == Team.id)
        if team_id is not None:
            stmt = stmt.where(Dataset.team_id == team_id)
        elif user_id is not None:
            stmt = stmt.join(TeamMember, TeamMember.team_id == Team.id).where(
                TeamMember.user_id == user_id
            )
        dataset_rows = list(db.execute(stmt.order_by(Dataset.name.asc(), Dataset.id.asc())).all())
        agg_rows = list(db.execute(_DATASET_STATS_SQL).all())

    stats_by_ds: dict[str, dict[str, int]] = {
        str(ds_id): {
            "active": int(active or 0),
            "deleted": int(deleted or 0),
            "tasks": int(tasks or 0),
            "frames": int(frames or 0),
        }
        for ds_id, active, deleted, tasks, frames in agg_rows
    }

    summaries: list[DatasetSummary] = []
    for ds, team_name in dataset_rows:
        ds_stats = stats_by_ds.get(ds.id)
        if ds_stats is not None:
            active_eps = ds_stats["active"]
            deleted_eps = ds_stats["deleted"]
            total_eps = active_eps + deleted_eps
            total_frames = ds_stats["frames"]
            total_tasks = ds_stats["tasks"]
        else:
            active_eps = 0
            deleted_eps = 0
            total_eps = int(ds.total_episodes)
            total_frames = int(ds.total_frames)
            total_tasks = int(ds.total_tasks)

        summaries.append(
            DatasetSummary(
                id=ds.id,
                name=ds.name,
                team_id=str(ds.team_id),
                team_name=str(team_name),
                created_by=str(ds.created_by) if ds.created_by else None,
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


def _build_episode_summary(
    ce: CuratedEpisode,
    ordinal_index: int,
    fps: int,
    source_by_id: dict[str, Episode],
    editor_by_id: dict[uuid.UUID, EpisodeEditorSummary] | None = None,
) -> EpisodeSummary:
    """Build a lightweight ``EpisodeSummary`` from a curated episode row."""
    length = compute_total_frames(ce.clips)
    clip_count = len(ce.clips)
    is_trimmed, is_merged, is_edited = _compute_episode_curation_flags(
        ce.clips, ce.task_text, source_by_id
    )
    first_src_episode_index: int | None = None
    first_start_frame = 0
    if ce.clips:
        first_clip = ce.clips[0]
        first_src_ep = source_by_id.get(str(first_clip["source_episode_id"]))
        if first_src_ep is not None:
            first_src_episode_index = int(first_src_ep.episode_index)
        first_start_frame = max(0, int(first_clip["start_frame"]))

    return EpisodeSummary(
        id=str(ce.id),
        dataset_id=ce.dataset_id,
        sort_key=str(ce.sort_key),
        version=int(ce.version),
        display_order=ordinal_index,
        episode_index=ordinal_index,
        length=length,
        duration_s=length / float(fps),
        tasks=[ce.task_text],
        task_summary=ce.task_text,
        is_deleted=bool(ce.is_deleted),
        clip_count=clip_count,
        is_trimmed=is_trimmed,
        is_merged=is_merged,
        is_edited=is_edited,
        preview_source_episode_index=first_src_episode_index,
        preview_start_frame=first_start_frame,
        updated_at=_format_iso_timestamp(ce.updated_at),
        updated_by_user=(
            editor_by_id.get(ce.updated_by)
            if (editor_by_id is not None and ce.updated_by is not None)
            else None
        ),
    )


def list_episodes(
    dataset_id: str,
    query: str | None = None,
    session: Session | None = None,
) -> list[EpisodeSummary] | None:
    """Return curated episodes for ``dataset_id`` ordered by ``sort_key``."""
    with session_scope(session) as db:
        ds = db.get(Dataset, dataset_id)
        if ds is None:
            return None
        fps = int(ds.fps) if int(ds.fps) > 0 else 30

        trimmed = query.strip() if query else ""
        if not trimmed:
            curated_rows = list(
                db.scalars(
                    select(CuratedEpisode)
                    .where(CuratedEpisode.dataset_id == dataset_id)
                    .order_by(CuratedEpisode.sort_key.asc())
                ).all()
            )
            ordered_pairs = [(ce, idx) for idx, ce in enumerate(curated_rows)]
        else:
            ranked_subq = (
                select(
                    CuratedEpisode.id.label("id"),
                    CuratedEpisode.sort_key.label("sort_key"),
                    CuratedEpisode.task_text.label("task_text"),
                    (
                        func.row_number().over(order_by=CuratedEpisode.sort_key.asc()) - 1
                    ).label("ordinal_index"),
                )
                .where(CuratedEpisode.dataset_id == dataset_id)
                .subquery()
            )
            like_pattern = f"%{trimmed}%"
            matched_rows = db.execute(
                select(ranked_subq.c.id, ranked_subq.c.ordinal_index)
                .where(
                    or_(
                        ranked_subq.c.task_text.ilike(like_pattern),
                        cast(ranked_subq.c.ordinal_index, String).like(like_pattern),
                    )
                )
                .order_by(ranked_subq.c.sort_key.asc())
            ).all()
            matched_ids = [row[0] for row in matched_rows]
            by_id = (
                {
                    ce.id: ce
                    for ce in db.scalars(
                        select(CuratedEpisode).where(CuratedEpisode.id.in_(matched_ids))
                    ).all()
                }
                if matched_ids
                else {}
            )
            ordered_pairs = [
                (by_id[ep_id], int(ordinal_idx))
                for ep_id, ordinal_idx in matched_rows
                if ep_id in by_id
            ]

        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.dataset_id == dataset_id)).all()
        }
        editor_ids = {ce.updated_by for ce, _ in ordered_pairs if ce.updated_by is not None}
        editor_by_id = _load_editors_by_id(db, editor_ids)

    return [
        _build_episode_summary(ce, ordinal_idx, fps, source_by_id, editor_by_id)
        for ce, ordinal_idx in ordered_pairs
    ]


def list_paginated_dataset_episodes(
    dataset_id: str,
    offset: int = 0,
    limit: int = DEFAULT_EPISODE_PAGE_LIMIT,
    query: str | None = None,
    include_deleted: bool = True,
    include_first_playback: bool = False,
    after_sort_key: str | None = None,
    actor_id: str | None = None,
    session: Session | None = None,
) -> PaginatedDatasetEpisodesResponse | None:
    """Return one paginated slice of curated episodes with keyset cursor & server-side search."""
    safe_offset = max(0, int(offset))
    safe_limit = max(1, min(MAX_EPISODE_PAGE_LIMIT, int(limit)))
    cursor = after_sort_key.strip() if after_sort_key and after_sort_key.strip() else None

    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None

        counts_row = db.execute(
            select(
                func.count().filter(CuratedEpisode.is_deleted.is_(False)),
                func.count().filter(CuratedEpisode.is_deleted.is_(True)),
            ).where(CuratedEpisode.dataset_id == dataset_id)
        ).one()
        active_count = int(counts_row[0] or 0)
        deleted_count = int(counts_row[1] or 0)

        trimmed = query.strip() if query else ""
        if not trimmed and include_deleted:
            total_count = active_count + deleted_count
            stmt = select(CuratedEpisode).where(CuratedEpisode.dataset_id == dataset_id)
            if cursor is not None:
                stmt = stmt.where(CuratedEpisode.sort_key > cursor)
            stmt = stmt.order_by(CuratedEpisode.sort_key.asc())
            if cursor is None and safe_offset > 0:
                stmt = stmt.offset(safe_offset)
            fetched = list(db.scalars(stmt.limit(safe_limit + 1)).all())
            has_more = len(fetched) > safe_limit
            page_rows = fetched[:safe_limit]
            if cursor is not None:
                base_ordinal = (
                    compute_episode_ordinal_index(db, dataset_id, str(page_rows[0].sort_key))
                    if page_rows
                    else total_count
                )
                ordered_pairs = [(ce, base_ordinal + idx) for idx, ce in enumerate(page_rows)]
            else:
                ordered_pairs = [(ce, safe_offset + idx) for idx, ce in enumerate(page_rows)]
        elif not trimmed and not include_deleted:
            total_count = active_count
            stmt = select(CuratedEpisode).where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.is_deleted.is_(False),
            )
            if cursor is not None:
                stmt = stmt.where(CuratedEpisode.sort_key > cursor)
            stmt = stmt.order_by(CuratedEpisode.sort_key.asc())
            if cursor is None and safe_offset > 0:
                stmt = stmt.offset(safe_offset)
            fetched = list(db.scalars(stmt.limit(safe_limit + 1)).all())
            has_more = len(fetched) > safe_limit
            page_rows = fetched[:safe_limit]
            if page_rows:
                first_sk = str(page_rows[0].sort_key)
                last_sk = str(page_rows[-1].sort_key)
                base_ordinal = compute_episode_ordinal_index(db, dataset_id, first_sk)
                window_keys = list(
                    db.scalars(
                        select(CuratedEpisode.sort_key)
                        .where(
                            CuratedEpisode.dataset_id == dataset_id,
                            CuratedEpisode.sort_key >= first_sk,
                            CuratedEpisode.sort_key <= last_sk,
                        )
                        .order_by(CuratedEpisode.sort_key.asc())
                    ).all()
                )
                ordinal_by_sk = {str(sk): base_ordinal + idx for idx, sk in enumerate(window_keys)}
                ordered_pairs = [
                    (ce, ordinal_by_sk.get(str(ce.sort_key), base_ordinal + idx))
                    for idx, ce in enumerate(page_rows)
                ]
            else:
                ordered_pairs = []
        else:
            ranked_subq = (
                select(
                    CuratedEpisode.id.label("id"),
                    CuratedEpisode.sort_key.label("sort_key"),
                    CuratedEpisode.task_text.label("task_text"),
                    CuratedEpisode.is_deleted.label("is_deleted"),
                    (
                        func.row_number().over(order_by=CuratedEpisode.sort_key.asc()) - 1
                    ).label("ordinal_index"),
                )
                .where(CuratedEpisode.dataset_id == dataset_id)
                .subquery()
            )
            page_stmt = select(ranked_subq.c.id, ranked_subq.c.ordinal_index)
            count_stmt = select(func.count()).select_from(ranked_subq)
            if not include_deleted:
                page_stmt = page_stmt.where(ranked_subq.c.is_deleted.is_(False))
                count_stmt = count_stmt.where(ranked_subq.c.is_deleted.is_(False))

            like_pattern = f"%{trimmed}%"
            search_filter = or_(
                ranked_subq.c.task_text.ilike(like_pattern),
                cast(ranked_subq.c.ordinal_index, String).like(like_pattern),
            )
            page_stmt = page_stmt.where(search_filter)
            count_stmt = count_stmt.where(search_filter)

            total_count = int(db.scalar(count_stmt) or 0)
            if cursor is not None:
                page_stmt = page_stmt.where(ranked_subq.c.sort_key > cursor)
            page_stmt = page_stmt.order_by(ranked_subq.c.sort_key.asc())
            if cursor is None and safe_offset > 0:
                page_stmt = page_stmt.offset(safe_offset)

            fetched_entries = db.execute(page_stmt.limit(safe_limit + 1)).all()
            has_more = len(fetched_entries) > safe_limit
            page_entries = fetched_entries[:safe_limit]
            page_ids = [row[0] for row in page_entries]
            by_id = (
                {
                    ce.id: ce
                    for ce in db.scalars(
                        select(CuratedEpisode).where(CuratedEpisode.id.in_(page_ids))
                    ).all()
                }
                if page_ids
                else {}
            )
            ordered_pairs = [
                (by_id[ep_id], int(ordinal_idx))
                for ep_id, ordinal_idx in page_entries
                if ep_id in by_id
            ]

        page_source_ids = {
            str(clip["source_episode_id"])
            for ce, _ in ordered_pairs
            for clip in ce.clips
        }
        source_by_id = (
            {
                ep.id: ep
                for ep in db.scalars(
                    select(Episode).where(Episode.id.in_(page_source_ids))
                ).all()
            }
            if page_source_ids
            else {}
        )
        history = get_history_state(dataset_id, actor_id=actor_id, session=db)
        editor_ids = {ce.updated_by for ce, _ in ordered_pairs if ce.updated_by is not None}
        editor_by_id = _load_editors_by_id(db, editor_ids)

        fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        robot_type = dataset.robot_type
        cameras = [CameraInfo.model_validate(c) for c in json.loads(dataset.cameras_json)]
        state_info = _parse_axis_info(dataset.state_info_json)
        action_info = _parse_axis_info(dataset.action_info_json)

        initial_detail = (
            get_episode_detail(
                str(ordered_pairs[0][0].id),
                session=db,
                include_preview=False,
                actor_id=actor_id,
            )
            if include_first_playback and ordered_pairs
            else None
        )

    summaries = [
        _build_episode_summary(ce, ordinal_idx, fps, source_by_id, editor_by_id)
        for ce, ordinal_idx in ordered_pairs
    ]
    next_cursor = summaries[-1].sort_key if (has_more and summaries) else None
    url_template = (
        f"/api/datasets/{quote(dataset_id, safe='')}/videos/{{camera_key}}/{{chunk_index}}/{{file_index}}"
    )
    return PaginatedDatasetEpisodesResponse(
        dataset_id=dataset_id,
        robot_type=robot_type,
        fps=fps,
        video_stream_url_template=url_template,
        cameras=cameras,
        state_info=state_info,
        action_info=action_info,
        history=history,
        total_count=total_count,
        active_count=active_count,
        deleted_count=deleted_count,
        offset=0 if cursor is not None else safe_offset,
        limit=safe_limit,
        has_more=has_more,
        next_cursor=next_cursor,
        episodes=summaries,
        initial_episode_detail=initial_detail,
    )


def get_workspace_bootstrap(
    dataset_id: str | None = None,
    limit: int = DEFAULT_EPISODE_PAGE_LIMIT,
    include_deleted: bool = True,
    actor_id: str | None = None,
    team_id: str | None = None,
    user: User | None = None,
    session: Session | None = None,
) -> WorkspaceBootstrapResponse:
    """Return teams, team-scoped datasets, and the initial episode page in one DB roundtrip."""
    with session_scope(session) as db:
        teams = list_user_teams(db, user) if user is not None else []
        selected_team = None

        if user is not None:
            if team_id and team_id.strip():
                auth_ctx = authorize_team_access(db, user, team_id.strip(), "can_view")
                target_id = str(auth_ctx.team.id)
                selected_team = next((t for t in teams if t.id == target_id), None)
            elif dataset_id:
                ds_team_id = db.scalar(select(Dataset.team_id).where(Dataset.id == dataset_id))
                if ds_team_id is not None:
                    selected_team = next((t for t in teams if t.id == str(ds_team_id)), None)

            if selected_team is None and teams:
                personal_team = next((t for t in teams if t.is_personal), None)
                selected_team = personal_team or teams[0]

            datasets = (
                list_datasets(session=db, team_id=uuid.UUID(selected_team.id))
                if selected_team is not None
                else []
            )
        else:
            datasets = list_datasets(session=db)

        selected_id = (
            dataset_id
            if dataset_id and any(ds.id == dataset_id for ds in datasets)
            else (datasets[0].id if datasets else None)
        )
        initial_page = (
            list_paginated_dataset_episodes(
                dataset_id=selected_id,
                offset=0,
                limit=limit,
                include_deleted=include_deleted,
                include_first_playback=True,
                actor_id=actor_id,
                session=db,
            )
            if selected_id
            else None
        )
    return WorkspaceBootstrapResponse(
        teams=teams,
        selected_team_id=selected_team.id if selected_team else None,
        selected_team_role=selected_team.my_role if selected_team else None,
        selected_team_permissions=selected_team.my_permissions if selected_team else None,
        datasets=datasets,
        selected_dataset_id=selected_id,
        initial_page=initial_page,
    )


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


def _clips_fingerprint(raw_clips: Sequence[dict[str, Any]]) -> str:
    """Compute a stable serialized fingerprint of inclusive clip bounds for cache invalidation."""
    return json.dumps(list(raw_clips), sort_keys=True, separators=(",", ":"))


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


def _get_cached_parquet_preview(
    dataset_root: Path,
    episode_id: str,
    raw_clips: Sequence[dict[str, Any]],
    source_by_id: dict[str, Episode],
    fps: int,
) -> tuple[list[ParquetColumnInfo], list[dict[str, object]]]:
    """Return cached or freshly sliced Data-tab Parquet preview for a curated episode."""
    cache_key = (episode_id, f"{dataset_root}:{_clips_fingerprint(raw_clips)}", fps)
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


def _normalize_telemetry_float(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float, np.integer, np.floating)):
        as_float = float(value)
        if math.isnan(as_float) or math.isinf(as_float):
            return None
        return round(as_float, TELEMETRY_ROUND_DECIMALS)
    return None


def _extract_numeric_vector(raw_val: object) -> list[float | None]:
    if raw_val is None:
        return []
    if isinstance(raw_val, np.ndarray):
        return [_normalize_telemetry_float(item) for item in raw_val.tolist()]
    if isinstance(raw_val, (list, tuple)):
        return [_normalize_telemetry_float(item) for item in raw_val]
    scalar = _normalize_telemetry_float(raw_val)
    return [scalar] if scalar is not None else []


def _transpose_series(rows: list[list[float | None]], dimension: int) -> list[list[float | None]]:
    if dimension <= 0 or not rows:
        return []
    return [
        [row[dim_idx] if dim_idx < len(row) else None for row in rows]
        for dim_idx in range(dimension)
    ]


def _build_axis_names(axis_info: AxisGroupInfo | None, dimension: int, prefix: str) -> list[str]:
    names = list(axis_info.axis_names) if axis_info is not None else []
    if len(names) >= dimension:
        return names[:dimension]
    return names + [f"{prefix}_{idx}" for idx in range(len(names), dimension)]


def _arrow_column_to_series(
    col: pa.ChunkedArray,
    expected_rows: int,
) -> list[list[float | None]]:
    """Convert an Arrow state/action column to ``[dim][frame]`` series via vectorized NumPy."""
    if expected_rows <= 0:
        return []

    if (
        pa.types.is_fixed_size_list(col.type)
        and col.null_count == 0
        and (pa.types.is_integer(col.type.value_type) or pa.types.is_floating(col.type.value_type))
    ):
        dim = int(col.type.list_size)
        if dim <= 0:
            return []
        combined = col.combine_chunks()
        if combined.values.null_count == 0:
            arr = (
                combined.values.to_numpy(zero_copy_only=False)
                .astype(np.float64, copy=False)
                .reshape(expected_rows, dim)
            )
            transposed = np.round(arr, TELEMETRY_ROUND_DECIMALS).T
            if np.isfinite(transposed).all():
                return transposed.tolist()
            return [
                [None if not math.isfinite(val) else float(val) for val in row]
                for row in transposed.tolist()
            ]

    if (
        (pa.types.is_integer(col.type) or pa.types.is_floating(col.type))
        and col.null_count == 0
    ):
        arr = col.combine_chunks().to_numpy(zero_copy_only=False).astype(np.float64, copy=False)
        rounded = np.round(arr, TELEMETRY_ROUND_DECIMALS)
        if np.isfinite(rounded).all():
            return [rounded.tolist()]
        return [[None if not math.isfinite(val) else float(val) for val in rounded.tolist()]]

    rows = [_extract_numeric_vector(raw_val) for raw_val in col.to_pylist()]
    dim = max((len(row) for row in rows), default=0)
    return _transpose_series(rows, dim)


def _get_or_load_episode_telemetry(
    parquet_path: Path,
    episode_index: int,
) -> _CachedEpisodeTelemetry:
    """Read and LRU-cache state/action series for one source ``episode_index`` via Arrow filter."""
    if not parquet_path.is_file():
        return _CachedEpisodeTelemetry(state_series=[], action_series=[], frame_count=0)

    stat_res = parquet_path.stat()
    cache_key = (str(parquet_path), stat_res.st_mtime_ns, stat_res.st_size, int(episode_index))
    cached = _episode_telemetry_cache.get(cache_key)
    if cached is not None:
        return cached

    schema_names = set(pq.read_schema(parquet_path).names)
    has_state = STATE_FEATURE_KEY in schema_names
    has_action = ACTION_FEATURE_KEY in schema_names
    if EPISODE_INDEX_COLUMN not in schema_names or (not has_state and not has_action):
        empty_ep = _CachedEpisodeTelemetry(state_series=[], action_series=[], frame_count=0)
        _episode_telemetry_cache.set(cache_key, empty_ep)
        return empty_ep

    read_cols: list[str] = []
    if has_state:
        read_cols.append(STATE_FEATURE_KEY)
    if has_action:
        read_cols.append(ACTION_FEATURE_KEY)

    table = pq.read_table(
        parquet_path,
        columns=read_cols,
        filters=[(EPISODE_INDEX_COLUMN, "==", int(episode_index))],
    )
    frame_count = table.num_rows
    state_series = (
        _arrow_column_to_series(table.column(STATE_FEATURE_KEY), frame_count) if has_state else []
    )
    action_series = (
        _arrow_column_to_series(table.column(ACTION_FEATURE_KEY), frame_count) if has_action else []
    )
    ep_telemetry = _CachedEpisodeTelemetry(
        state_series=state_series,
        action_series=action_series,
        frame_count=frame_count,
    )
    _episode_telemetry_cache.set(cache_key, ep_telemetry)
    return ep_telemetry


def _append_clip_series(
    target_series: list[list[float | None]],
    clip_src_series: list[list[float | None]],
    start_frame: int,
    stop_frame: int,
    clip_len: int,
    prev_cursor: int,
) -> None:
    """Append one clip's sliced channels to ``target_series``, padding missing dimensions/tail."""
    if len(clip_src_series) > len(target_series):
        extra_dims = len(clip_src_series) - len(target_series)
        target_series.extend([[None] * prev_cursor for _ in range(extra_dims)])

    take_len = max(0, stop_frame - start_frame)
    missing_tail = clip_len - take_len
    for dim_idx in range(len(target_series)):
        if dim_idx < len(clip_src_series) and take_len > 0:
            target_series[dim_idx].extend(clip_src_series[dim_idx][start_frame:stop_frame])
        elif take_len > 0:
            target_series[dim_idx].extend([None] * take_len)
        if missing_tail > 0:
            target_series[dim_idx].extend([None] * missing_tail)


def _load_curated_telemetry(
    dataset_root: Path,
    episode_id: str,
    raw_clips: Sequence[dict[str, Any]],
    source_by_id: dict[str, Episode],
    fps: int,
    state_info: AxisGroupInfo | None,
    action_info: AxisGroupInfo | None,
) -> EpisodeTelemetryResponse:
    """Slice concatenated ``observation.state`` / ``action`` series from episode LRU caches."""
    state_series: list[list[float | None]] = []
    action_series: list[list[float | None]] = []
    clip_boundaries: list[int] = []
    local_episodes: dict[tuple[str, int], _CachedEpisodeTelemetry] = {}
    cursor = 0

    for clip_idx, clip in enumerate(raw_clips):
        src_id = str(clip["source_episode_id"])
        src_ep = source_by_id.get(src_id)
        if src_ep is None:
            continue

        start_frame = max(0, int(clip["start_frame"]))
        end_frame = int(clip["end_frame"])
        clip_len = max(0, end_frame - start_frame + 1)
        if clip_len <= 0:
            continue
        if clip_idx > 0:
            clip_boundaries.append(cursor)

        rel_path = src_ep.data_relative_path
        src_ep_idx = int(src_ep.episode_index)
        cache_key = (rel_path, src_ep_idx)
        ep_tel = local_episodes.get(cache_key)
        if ep_tel is None:
            ep_tel = _get_or_load_episode_telemetry(dataset_root / rel_path, src_ep_idx)
            local_episodes[cache_key] = ep_tel

        stop_frame = min(ep_tel.frame_count, start_frame + clip_len)
        if stop_frame < start_frame:
            stop_frame = start_frame

        _append_clip_series(state_series, ep_tel.state_series, start_frame, stop_frame, clip_len, cursor)
        _append_clip_series(action_series, ep_tel.action_series, start_frame, stop_frame, clip_len, cursor)
        cursor += clip_len

    if cursor > 0:
        resolved_state_dim = max(len(state_series), state_info.dimension if state_info else 0)
        if resolved_state_dim > len(state_series):
            state_series.extend([[None] * cursor for _ in range(resolved_state_dim - len(state_series))])
        resolved_action_dim = max(len(action_series), action_info.dimension if action_info else 0)
        if resolved_action_dim > len(action_series):
            action_series.extend([[None] * cursor for _ in range(resolved_action_dim - len(action_series))])
    else:
        resolved_state_dim = 0
        resolved_action_dim = 0
        state_series = []
        action_series = []

    return EpisodeTelemetryResponse(
        episode_id=episode_id,
        fps=fps,
        total_frames=cursor,
        clip_boundaries=clip_boundaries,
        state_axis_names=_build_axis_names(state_info, resolved_state_dim, "state"),
        action_axis_names=_build_axis_names(action_info, resolved_action_dim, "action"),
        state_series=state_series,
        action_series=action_series,
    )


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

        source_ids = [str(c["source_episode_id"]) for c in ce.clips]
        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all()
        }
        dataset_root_path = ce.dataset.root_path
        dataset_fps = int(ce.dataset.fps) if int(ce.dataset.fps) > 0 else 30
        ce_id_str = str(ce.id)
        raw_clips = list(ce.clips)

    try:
        dataset_root = resolve_dataset_root(dataset_root_path)
    except ValueError:
        return None

    columns, rows = _get_cached_parquet_preview(
        dataset_root=dataset_root,
        episode_id=ce_id_str,
        raw_clips=raw_clips,
        source_by_id=source_by_id,
        fps=dataset_fps,
    )
    return ParquetPreviewResponse(
        episode_id=ce_id_str,
        parquet_columns=columns,
        preview_rows=rows,
    )


def get_episode_telemetry(
    episode_id: str,
    session: Session | None = None,
) -> EpisodeTelemetryResponse | None:
    """Return LRU-cached ``observation.state`` / ``action`` arrays for a curated episode."""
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

        source_ids = [str(c["source_episode_id"]) for c in ce.clips]
        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all()
        }
        dataset = ce.dataset
        dataset_root_path = dataset.root_path
        dataset_fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        state_info = _parse_axis_info(dataset.state_info_json)
        action_info = _parse_axis_info(dataset.action_info_json)
        ce_id_str = str(ce.id)
        raw_clips = list(ce.clips)

    try:
        dataset_root = resolve_dataset_root(dataset_root_path)
    except ValueError:
        return None

    cache_key = (ce_id_str, f"{dataset_root}:{_clips_fingerprint(raw_clips)}", dataset_fps)
    cached = _telemetry_cache.get(cache_key)
    if cached is not None:
        return cached

    telemetry = _load_curated_telemetry(
        dataset_root=dataset_root,
        episode_id=ce_id_str,
        raw_clips=raw_clips,
        source_by_id=source_by_id,
        fps=dataset_fps,
        state_info=state_info,
        action_info=action_info,
    )
    _telemetry_cache.set(cache_key, telemetry)
    return telemetry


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

    if include_preview:
        try:
            dataset_root = resolve_dataset_root(dataset_root_path)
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
    expected_version: int | None = None,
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


def resolve_episode_first_frame_target(
    episode_id: str,
    camera_key: str,
    session: Session | None = None,
) -> tuple[Path, float] | None:
    """Resolve the physical MP4 shard path and first-frame timestamp for a curated or source episode."""
    with session_scope(session) as db:
        source_ep: Episode | None = None
        start_frame = 0
        try:
            curated_uuid = parse_curated_id(episode_id)
            ce = db.get(CuratedEpisode, curated_uuid)
            if ce is not None and ce.clips:
                first_clip = ce.clips[0]
                start_frame = max(0, int(first_clip["start_frame"]))
                source_ep = db.scalar(
                    select(Episode)
                    .options(joinedload(Episode.dataset))
                    .where(Episode.id == str(first_clip["source_episode_id"]))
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
        fps = int(source_ep.dataset.fps) if int(source_ep.dataset.fps) > 0 else 30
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

    target_ts = max(0.0, float(matched["from_timestamp"]) + start_frame / float(fps))
    return candidate, target_ts


def resolve_dataset_sprite_block_specs(
    dataset_id: str,
    camera_key: str,
    block_index: int,
    session: Session | None = None,
) -> list[SpriteSlotSpec] | None:
    """Resolve up to 100 Layer-1 source episode frame targets for one camera sprite sheet block."""
    if block_index < 0:
        return None

    start_ep = block_index * SPRITE_BLOCK_SIZE
    end_ep = start_ep + SPRITE_BLOCK_SIZE

    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        registered_cameras = json.loads(dataset.cameras_json)
        if not any(str(cam.get("key")) == camera_key for cam in registered_cameras):
            return None
        root_path = dataset.root_path
        ep_rows = list(
            db.execute(
                select(Episode.episode_index, Episode.video_segments_json)
                .where(
                    Episode.dataset_id == dataset_id,
                    Episode.episode_index >= start_ep,
                    Episode.episode_index < end_ep,
                )
                .order_by(Episode.episode_index.asc())
            ).all()
        )

    try:
        dataset_root = resolve_dataset_root(root_path)
    except ValueError:
        return None

    specs: list[SpriteSlotSpec] = []
    for ep_idx, video_segments_json in ep_rows:
        segments: list[dict[str, Any]] = json.loads(str(video_segments_json))
        matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
        if matched is None:
            continue
        candidate = (dataset_root / str(matched["relative_path"])).resolve()
        if not candidate.is_relative_to(dataset_root):
            continue
        specs.append(
            SpriteSlotSpec(
                slot=int(ep_idx) - start_ep,
                video_path=candidate,
                from_timestamp=max(0.0, float(matched["from_timestamp"])),
            )
        )
    return specs


@dataclass(frozen=True, slots=True)
class ResolvedTelemetryBlockInput:
    """Resolved Layer-1 Parquet shard slots and axis metadata for one telemetry block."""

    slot_specs: list[TelemetrySlotSpec]
    state_names: list[str]
    action_names: list[str]
    fps: int


def resolve_dataset_telemetry_block_specs(
    dataset_id: str,
    block_index: int,
    session: Session | None = None,
) -> ResolvedTelemetryBlockInput | None:
    """Resolve up to 100 Layer-1 source episodes for a dataset's binary telemetry block."""
    if block_index < 0:
        return None

    start_ep = block_index * TELEMETRY_BLOCK_SIZE
    end_ep = start_ep + TELEMETRY_BLOCK_SIZE

    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        root_path = dataset.root_path
        fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        state_info = _parse_axis_info(dataset.state_info_json)
        action_info = _parse_axis_info(dataset.action_info_json)
        ep_rows = list(
            db.execute(
                select(Episode.episode_index, Episode.data_relative_path, Episode.length)
                .where(
                    Episode.dataset_id == dataset_id,
                    Episode.episode_index >= start_ep,
                    Episode.episode_index < end_ep,
                )
                .order_by(Episode.episode_index.asc())
            ).all()
        )

    try:
        dataset_root = resolve_dataset_root(root_path)
    except ValueError:
        return None

    slot_specs: list[TelemetrySlotSpec] = []
    for ep_idx, data_rel_path, length in ep_rows:
        candidate = (dataset_root / str(data_rel_path)).resolve()
        if not candidate.is_relative_to(dataset_root):
            continue
        slot_specs.append(
            TelemetrySlotSpec(
                slot=int(ep_idx) - start_ep,
                episode_index=int(ep_idx),
                parquet_path=candidate,
                length=max(0, int(length)),
            )
        )

    state_names = list(state_info.axis_names) if state_info is not None else []
    action_names = list(action_info.axis_names) if action_info is not None else []
    return ResolvedTelemetryBlockInput(
        slot_specs=slot_specs,
        state_names=state_names,
        action_names=action_names,
        fps=fps,
    )
