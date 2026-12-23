"""Domain helpers for recording and querying team workspace audit logs."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import cast

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .authorization import AuthorizedTeamContext
from .database import CuratedEpisode, Dataset, Episode, TeamAuditLog, User
from .episode_queries import _compute_episode_curation_flags, _format_iso_timestamp
from .models import (
    EpisodeEditorSummary,
    RecentEpisodeEditItem,
    TeamActivityResponse,
    TeamAuditAction,
    TeamAuditActor,
    TeamAuditCategory,
    TeamAuditLogEntry,
    TeamAuditTargetType,
    TeamRecentEditsResponse,
)
from .profile import build_avatar_url


def _escape_like_pattern(value: str) -> str:
    """Escape SQL LIKE wildcards so user-provided queries match literally."""
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def record_team_audit_log(
    db: Session,
    *,
    team_id: uuid.UUID,
    category: TeamAuditCategory,
    action: TeamAuditAction,
    actor: User | None,
    target_type: TeamAuditTargetType,
    target_id: str | None,
    target_name: str,
    details: dict[str, object] | None = None,
    created_at: datetime | None = None,
) -> TeamAuditLog:
    """Insert a team audit log entry within the caller's active transaction."""
    entry = TeamAuditLog(
        id=uuid.uuid4(),
        team_id=team_id,
        category=category,
        action=action,
        actor_user_id=actor.id if actor is not None else None,
        actor_username=actor.username if actor is not None else None,
        actor_display_name=actor.display_name if actor is not None else None,
        target_type=target_type,
        target_id=target_id,
        target_name=target_name,
        details=dict(details or {}),
        created_at=created_at or datetime.now(UTC),
    )
    db.add(entry)
    return entry


def list_team_activity(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    *,
    category: TeamAuditCategory | None = None,
    query: str | None = None,
    offset: int = 0,
    limit: int = 50,
) -> TeamActivityResponse:
    """Return paginated audit log entries for ``auth_ctx.team`` ordered newest-first."""
    filters = [TeamAuditLog.team_id == auth_ctx.team.id]
    if category is not None:
        filters.append(TeamAuditLog.category == category)

    normalized_query = (query or "").strip()
    if normalized_query:
        pattern = f"%{_escape_like_pattern(normalized_query)}%"
        filters.append(
            or_(
                TeamAuditLog.target_name.ilike(pattern, escape="\\"),
                TeamAuditLog.actor_username.ilike(pattern, escape="\\"),
                TeamAuditLog.actor_display_name.ilike(pattern, escape="\\"),
                User.username.ilike(pattern, escape="\\"),
                User.display_name.ilike(pattern, escape="\\"),
            )
        )

    total_count = int(
        db.scalar(
            select(func.count(TeamAuditLog.id))
            .select_from(TeamAuditLog)
            .outerjoin(User, User.id == TeamAuditLog.actor_user_id)
            .where(*filters)
        )
        or 0
    )

    rows = db.execute(
        select(TeamAuditLog, User)
        .outerjoin(User, User.id == TeamAuditLog.actor_user_id)
        .where(*filters)
        .order_by(TeamAuditLog.created_at.desc(), TeamAuditLog.id.desc())
        .offset(offset)
        .limit(limit)
    ).all()

    items: list[TeamAuditLogEntry] = []
    for log_row, actor_user in rows:
        if actor_user is not None:
            actor = TeamAuditActor(
                user_id=str(actor_user.id),
                username=actor_user.username,
                display_name=actor_user.display_name,
                avatar_url=build_avatar_url(actor_user.id, actor_user.avatar_version),
            )
        else:
            actor = TeamAuditActor(
                user_id=str(log_row.actor_user_id) if log_row.actor_user_id else None,
                username=log_row.actor_username,
                display_name=log_row.actor_display_name,
                avatar_url=None,
            )

        items.append(
            TeamAuditLogEntry(
                id=str(log_row.id),
                team_id=str(log_row.team_id),
                category=cast(TeamAuditCategory, log_row.category),
                action=cast(TeamAuditAction, log_row.action),
                actor=actor,
                target_type=cast(TeamAuditTargetType, log_row.target_type),
                target_id=log_row.target_id,
                target_name=log_row.target_name,
                details=dict(log_row.details or {}),
                created_at=log_row.created_at.isoformat(),
            )
        )

    has_more = offset + len(items) < total_count
    return TeamActivityResponse(
        team_id=str(auth_ctx.team.id),
        items=items,
        total_count=total_count,
        offset=offset,
        limit=limit,
        has_more=has_more,
        next_cursor=None,
    )


def list_recent_episode_edits(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    *,
    limit: int = 5,
) -> TeamRecentEditsResponse:
    """Return the most recently edited curated episodes across ``auth_ctx.team``."""
    safe_limit = max(1, min(20, limit))
    ordinal_subq = (
        select(
            CuratedEpisode.id.label("ce_id"),
            (
                func.row_number().over(
                    partition_by=CuratedEpisode.dataset_id,
                    order_by=(CuratedEpisode.sort_key.asc(), CuratedEpisode.id.asc()),
                )
                - 1
            ).label("episode_index"),
        )
        .join(Dataset, Dataset.id == CuratedEpisode.dataset_id)
        .where(Dataset.team_id == auth_ctx.team.id)
        .subquery()
    )

    rows = db.execute(
        select(CuratedEpisode, Dataset, User, ordinal_subq.c.episode_index)
        .join(Dataset, Dataset.id == CuratedEpisode.dataset_id)
        .join(User, User.id == CuratedEpisode.updated_by)
        .join(ordinal_subq, ordinal_subq.c.ce_id == CuratedEpisode.id)
        .where(
            Dataset.team_id == auth_ctx.team.id,
            CuratedEpisode.updated_by.is_not(None),
        )
        .order_by(CuratedEpisode.updated_at.desc(), CuratedEpisode.id.desc())
        .limit(safe_limit)
    ).all()

    if not rows:
        return TeamRecentEditsResponse(team_id=str(auth_ctx.team.id), items=[])

    source_ids: set[str] = set()
    for ce, _ds, _user, _idx in rows:
        for clip in ce.clips or []:
            src_id = clip.get("source_episode_id")
            if src_id:
                source_ids.add(str(src_id))

    source_by_id: dict[str, Episode] = {}
    if source_ids:
        for src_ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all():
            source_by_id[str(src_ep.id)] = src_ep

    items: list[RecentEpisodeEditItem] = []
    for ce, ds, editor, episode_index in rows:
        is_trimmed, is_merged, _is_edited = _compute_episode_curation_flags(
            ce.clips or [], ce.task_text, source_by_id
        )
        items.append(
            RecentEpisodeEditItem(
                episode_id=str(ce.id),
                dataset_id=ds.id,
                dataset_name=ds.name or ds.id,
                episode_index=int(episode_index),
                is_trimmed=is_trimmed,
                is_merged=is_merged,
                is_deleted=bool(ce.is_deleted),
                updated_at=_format_iso_timestamp(ce.updated_at) or ce.updated_at.isoformat(),
                updated_by_user=EpisodeEditorSummary(
                    user_id=str(editor.id),
                    username=editor.username,
                    display_name=editor.display_name,
                    avatar_url=build_avatar_url(editor.id, editor.avatar_version),
                ),
            )
        )

    return TeamRecentEditsResponse(team_id=str(auth_ctx.team.id), items=items)
