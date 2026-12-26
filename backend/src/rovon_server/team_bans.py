"""Domain service for per-team blacklist (ban) management."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from .authorization import AuthorizedTeamContext
from .database import Team, TeamBan, TeamMember, User
from .models import TeamBanSummary
from .presence import sync_member_presence_permissions
from .profile import build_avatar_url
from .realtime import emit_access_change_in_tx
from .team_activity import record_team_audit_log
from .team_common import (
    TeamConflictError,
    TeamNotFoundError,
    TeamPermissionError,
    TeamValidationError,
    as_utc_iso,
)


def is_user_banned_from_team(db: Session, team_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """Return True when ``user_id`` is currently on ``team_id``'s blacklist."""
    exists = db.scalar(
        select(TeamBan.user_id).where(
            TeamBan.team_id == team_id,
            TeamBan.user_id == user_id,
        )
    )
    return exists is not None


def _build_ban_summary(ban: TeamBan, target_user: User) -> TeamBanSummary:
    return TeamBanSummary(
        team_id=str(ban.team_id),
        user_id=str(ban.user_id),
        username=target_user.username,
        display_name=target_user.display_name,
        avatar_url=build_avatar_url(target_user.id, target_user.avatar_version),
        reason=ban.reason,
        banned_by_username=ban.banned_by_username,
        created_at=as_utc_iso(ban.created_at),
    )


def list_team_bans(db: Session, auth_ctx: AuthorizedTeamContext) -> list[TeamBanSummary]:
    """Return blacklist entries for ``auth_ctx.team`` ordered newest-first."""
    rows = db.execute(
        select(TeamBan, User)
        .join(User, User.id == TeamBan.user_id)
        .where(TeamBan.team_id == auth_ctx.team.id)
        .order_by(TeamBan.created_at.desc(), User.username_normalized.asc())
    ).all()
    return [_build_ban_summary(ban, usr) for ban, usr in rows]


def _resolve_target_user(
    db: Session,
    *,
    user_id: str | None,
    username: str | None,
) -> User:
    if user_id is not None:
        try:
            target_uuid = uuid.UUID(user_id)
        except (ValueError, AttributeError) as exc:
            raise TeamNotFoundError("User not found.") from exc
        target_user = db.scalar(
            select(User).where(User.id == target_uuid, User.is_active.is_(True))
        )
    elif username is not None:
        target_user = db.scalar(
            select(User).where(
                User.username_normalized == username.strip().lower(),
                User.is_active.is_(True),
            )
        )
    else:
        raise TeamValidationError("Either 'user_id' or 'username' is required.")

    if target_user is None:
        raise TeamNotFoundError("User not found.")
    return target_user


def ban_team_user(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    *,
    user_id: str | None = None,
    username: str | None = None,
    reason: str | None = None,
) -> TeamBanSummary:
    """Add a user to a team blacklist, automatically kicking them if currently a member."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Cannot ban users from a Personal team.")

    target_user = _resolve_target_user(db, user_id=user_id, username=username)

    if target_user.id == auth_ctx.user.id:
        raise TeamValidationError("You cannot ban yourself from a team.")

    # Lock Team row first (matching accept_team_invitation / add_team_member / update_team)
    # so a concurrent invite redemption cannot slip past the ban check.
    locked_team = db.scalar(
        select(Team)
        .where(Team.id == auth_ctx.team.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if locked_team is None:
        raise TeamNotFoundError("Team not found.")

    existing_member = db.scalar(
        select(TeamMember).where(
            TeamMember.team_id == auth_ctx.team.id,
            TeamMember.user_id == target_user.id,
        )
    )
    if existing_member is not None:
        if existing_member.role == "owner":
            raise TeamPermissionError("The team owner cannot be banned.")
        if auth_ctx.member.role != "owner" and existing_member.role == "admin":
            raise TeamPermissionError("Only the team owner can ban an admin member.")

    if is_user_banned_from_team(db, auth_ctx.team.id, target_user.id):
        raise TeamConflictError(f"User '{target_user.username}' is already banned from this team.")

    was_member = existing_member is not None
    if existing_member is not None:
        db.delete(existing_member)
        sync_member_presence_permissions(
            db,
            team_id=auth_ctx.team.id,
            user_id=target_user.id,
            can_view=False,
            can_edit=False,
        )
        emit_access_change_in_tx(
            db,
            team_id=auth_ctx.team.id,
            user_id=target_user.id,
            reason="member_banned",
        )

    now = datetime.now(UTC)
    ban = TeamBan(
        team_id=auth_ctx.team.id,
        user_id=target_user.id,
        banned_by=auth_ctx.user.id,
        banned_by_username=auth_ctx.user.username,
        reason=reason,
        created_at=now,
    )
    db.add(ban)
    record_team_audit_log(
        db,
        team_id=auth_ctx.team.id,
        category="member",
        action="member.banned",
        actor=auth_ctx.user,
        target_type="user",
        target_id=str(target_user.id),
        target_name=target_user.username,
        details={
            "reason": reason,
            "was_member": was_member,
        },
        created_at=now,
    )
    db.flush()
    return _build_ban_summary(ban, target_user)


def unban_team_user(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    target_user_id: str,
) -> None:
    """Remove a user from ``auth_ctx.team``'s blacklist."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Cannot modify bans on a Personal team.")

    try:
        target_uuid = uuid.UUID(target_user_id)
    except (ValueError, AttributeError) as exc:
        raise TeamNotFoundError("Banned user not found.") from exc

    row = db.execute(
        select(TeamBan, User)
        .join(User, User.id == TeamBan.user_id)
        .where(TeamBan.team_id == auth_ctx.team.id, TeamBan.user_id == target_uuid)
    ).first()
    if row is None:
        raise TeamNotFoundError("Banned user not found.")

    ban, target_user = row
    db.delete(ban)
    record_team_audit_log(
        db,
        team_id=auth_ctx.team.id,
        category="member",
        action="member.unbanned",
        actor=auth_ctx.user,
        target_type="user",
        target_id=str(target_user.id),
        target_name=target_user.username,
        details={},
    )
    db.flush()
