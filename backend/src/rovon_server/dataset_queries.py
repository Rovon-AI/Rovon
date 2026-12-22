"""Dataset listing, paginated episode queries, and workspace bootstrap logic."""

from __future__ import annotations

import json
import uuid
from urllib.parse import quote

from sqlalchemy import String, cast, func, or_, select, text
from sqlalchemy.orm import Session

from .authorization import authorize_team_access
from .database import CuratedEpisode, Dataset, Episode, Team, TeamMember, User, session_scope
from .editor import compute_episode_ordinal_index, compute_total_frames, get_history_state
from .episode_queries import (
    _compute_episode_curation_flags,
    _format_iso_timestamp,
    _load_editors_by_id,
    get_episode_detail,
)
from .models import (
    CameraInfo,
    DatasetSummary,
    EpisodeEditorSummary,
    EpisodeSummary,
    PaginatedDatasetEpisodesResponse,
    WorkspaceBootstrapResponse,
)
from .teams import list_user_teams
from .telemetry_queries import _parse_axis_info

DEFAULT_EPISODE_PAGE_LIMIT = 200
MAX_EPISODE_PAGE_LIMIT = 1000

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
                hf_repo_id=ds.hf_repo_id,
                hf_revision=ds.hf_revision,
                updated_at=ds.updated_at,
            )
        )
    return summaries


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
