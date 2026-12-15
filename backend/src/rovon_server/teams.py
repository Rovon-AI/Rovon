"""Team workspace bootstrap, initial team resolution, and domain facade."""

from __future__ import annotations

import os
import uuid
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from .authorization import AuthorizedTeamContext, authorize_team_access, resolve_member_permissions
from .database import Team, TeamMember, User
from .models import TeamDetailResponse
from .presence import is_default_episode_auto_lock_enabled
from .team_common import (
    DEFAULT_TEAM_NAME,
    DEFAULT_TEAM_SLUG,
    ENV_DEFAULT_TEAM_AUTO_JOIN,
    ENV_INITIAL_OWNER_USERNAME,
    PERSONAL_TEAM_NAME,
    TeamConflictError,
    TeamNotFoundError,
    TeamPermissionError,
    TeamValidationError,
)
from .team_datasets import (
    cleanup_dataset_storage,
    delete_dataset,
    move_dataset_to_team,
    remove_empty_team_dir_safely,
)
from .team_members import (
    add_team_member,
    create_team,
    delete_team,
    get_team_detail,
    list_user_teams,
    remove_team_member,
    transfer_team_ownership,
    update_team,
    update_team_member,
    update_team_settings,
)


def is_default_team_auto_join_enabled() -> bool:
    """Return True only when ``ROVON_DEFAULT_TEAM_AUTO_JOIN`` is explicitly enabled."""
    raw = os.getenv(ENV_DEFAULT_TEAM_AUTO_JOIN)
    if raw is None or not raw.strip():
        return False
    return raw.strip().lower() in ("1", "true", "yes", "on")


def get_initial_default_owner_username() -> str | None:
    """Return normalized ``ROVON_INITIAL_OWNER_USERNAME`` if configured."""
    raw = os.getenv(ENV_INITIAL_OWNER_USERNAME)
    if raw is None:
        return None
    cleaned = raw.strip().lower()
    return cleaned or None


def ensure_default_team(db: Session) -> Team:
    """Idempotently ensure the shared Default workspace team exists."""
    now = datetime.now(UTC)
    db.execute(
        pg_insert(Team)
        .values(
            id=uuid.uuid4(),
            slug=DEFAULT_TEAM_SLUG,
            name=DEFAULT_TEAM_NAME,
            is_personal=False,
            is_default=True,
            episode_auto_lock=is_default_episode_auto_lock_enabled(),
            created_by=None,
            created_at=now,
            updated_at=now,
        )
        .on_conflict_do_nothing(index_elements=[Team.slug])
    )
    team = db.scalar(select(Team).where(Team.slug == DEFAULT_TEAM_SLUG))
    assert team is not None
    if not team.is_default:
        team.is_default = True
        db.flush()
    return team


def ensure_personal_team(db: Session, user: User) -> tuple[Team, bool]:
    """Ensure ``user`` has an owned personal team, returning ``(team, created)``."""
    existing = db.scalar(
        select(Team).where(Team.is_personal.is_(True), Team.created_by == user.id)
    )
    now = datetime.now(UTC)
    if existing is not None:
        db.execute(
            pg_insert(TeamMember)
            .values(
                team_id=existing.id,
                user_id=user.id,
                role="owner",
                permissions_json=None,
                joined_at=now,
            )
            .on_conflict_do_nothing(index_elements=[TeamMember.team_id, TeamMember.user_id])
        )
        return existing, False

    base_slug = f"personal-{user.username_normalized}"
    slug_taken = db.scalar(select(Team.id).where(Team.slug == base_slug)) is not None
    slug = f"{base_slug}-{str(user.id)[:8]}" if slug_taken else base_slug
    if db.scalar(select(Team.id).where(Team.slug == slug)) is not None:
        slug = f"personal-{uuid.uuid4().hex[:12]}"

    team = Team(
        id=uuid.uuid4(),
        slug=slug,
        name=PERSONAL_TEAM_NAME,
        is_personal=True,
        is_default=False,
        episode_auto_lock=False,
        created_by=user.id,
        created_at=now,
        updated_at=now,
    )
    db.add(team)
    db.flush()
    db.add(
        TeamMember(
            team_id=team.id,
            user_id=user.id,
            role="owner",
            permissions_json=None,
            joined_at=now,
        )
    )
    db.flush()
    return team, True


def ensure_user_initial_teams(db: Session, user: User) -> Team:
    """Create Personal team and apply optional opt-in / explicit-owner Default team membership."""
    personal_team, created = ensure_personal_team(db, user)
    default_team = ensure_default_team(db)
    now = datetime.now(UTC)

    initial_owner = get_initial_default_owner_username()
    if initial_owner is not None and user.username_normalized == initial_owner:
        existing_owner = db.scalar(
            select(TeamMember.user_id)
            .where(TeamMember.team_id == default_team.id, TeamMember.role == "owner")
            .limit(1)
        )
        if existing_owner is None:
            stmt = (
                pg_insert(TeamMember)
                .values(
                    team_id=default_team.id,
                    user_id=user.id,
                    role="owner",
                    permissions_json=None,
                    joined_at=now,
                )
                .on_conflict_do_update(
                    index_elements=[TeamMember.team_id, TeamMember.user_id],
                    set_={"role": "owner", "permissions_json": None},
                )
            )
            db.execute(stmt)
            db.flush()
            return personal_team

    if created and is_default_team_auto_join_enabled():
        db.execute(
            pg_insert(TeamMember)
            .values(
                team_id=default_team.id,
                user_id=user.id,
                role="viewer",
                permissions_json=None,
                joined_at=now,
            )
            .on_conflict_do_nothing(index_elements=[TeamMember.team_id, TeamMember.user_id])
        )
        db.flush()

    return personal_team


def assign_default_team_owner(db: Session, username: str) -> TeamDetailResponse:
    """Explicitly set ``username`` as the owner of the shared Default team."""
    cleaned = username.strip()
    if not cleaned:
        raise TeamValidationError("Username is required.")

    target_user = db.scalar(
        select(User).where(
            User.username_normalized == cleaned.lower(),
            User.is_active.is_(True),
        )
    )
    if target_user is None:
        raise TeamNotFoundError(f"User '{username}' not found.")

    default_team = ensure_default_team(db)
    existing_owners = list(
        db.scalars(
            select(TeamMember).where(
                TeamMember.team_id == default_team.id,
                TeamMember.role == "owner",
                TeamMember.user_id != target_user.id,
            )
        ).all()
    )
    for prior in existing_owners:
        prior.role = "admin"
        prior.permissions_json = None

    stmt = (
        pg_insert(TeamMember)
        .values(
            team_id=default_team.id,
            user_id=target_user.id,
            role="owner",
            permissions_json=None,
            joined_at=datetime.now(UTC),
        )
        .on_conflict_do_update(
            index_elements=[TeamMember.team_id, TeamMember.user_id],
            set_={"role": "owner", "permissions_json": None},
        )
    )
    db.execute(stmt)
    db.flush()

    target_member = db.scalar(
        select(TeamMember).where(
            TeamMember.team_id == default_team.id,
            TeamMember.user_id == target_user.id,
        )
    )
    assert target_member is not None
    auth_ctx = AuthorizedTeamContext(
        user=target_user,
        team=default_team,
        member=target_member,
        permissions=resolve_member_permissions(target_member.role, target_member.permissions_json),
    )
    return get_team_detail(db, auth_ctx)


def resolve_import_target_team(
    db: Session,
    user: User,
    requested_team_id: str | None,
    *,
    prefer_default: bool = False,
) -> AuthorizedTeamContext:
    """Resolve and authorize the destination team for an import or scan operation."""
    if requested_team_id and requested_team_id.strip():
        return authorize_team_access(db, user, requested_team_id.strip(), "can_import")

    def _find_default() -> AuthorizedTeamContext | None:
        row = db.execute(
            select(Team, TeamMember)
            .join(TeamMember, TeamMember.team_id == Team.id)
            .where(Team.slug == DEFAULT_TEAM_SLUG, TeamMember.user_id == user.id)
        ).first()
        if row is None:
            return None
        team, member = row
        perms = resolve_member_permissions(member.role, member.permissions_json)
        return AuthorizedTeamContext(user=user, team=team, member=member, permissions=perms) if perms.can_import else None

    def _find_personal() -> AuthorizedTeamContext | None:
        row = db.execute(
            select(Team, TeamMember)
            .join(TeamMember, TeamMember.team_id == Team.id)
            .where(Team.is_personal.is_(True), Team.created_by == user.id, TeamMember.user_id == user.id)
        ).first()
        if row is None:
            return None
        team, member = row
        perms = resolve_member_permissions(member.role, member.permissions_json)
        return AuthorizedTeamContext(user=user, team=team, member=member, permissions=perms) if perms.can_import else None

    candidates = (_find_default, _find_personal) if prefer_default else (_find_personal, _find_default)
    for finder in candidates:
        ctx = finder()
        if ctx is not None:
            return ctx

    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Insufficient team permissions (can_import required).",
    )


__all__ = [
    "DEFAULT_TEAM_NAME",
    "DEFAULT_TEAM_SLUG",
    "ENV_DEFAULT_TEAM_AUTO_JOIN",
    "ENV_INITIAL_OWNER_USERNAME",
    "PERSONAL_TEAM_NAME",
    "TeamConflictError",
    "TeamNotFoundError",
    "TeamPermissionError",
    "TeamValidationError",
    "add_team_member",
    "assign_default_team_owner",
    "cleanup_dataset_storage",
    "create_team",
    "delete_dataset",
    "delete_team",
    "ensure_default_team",
    "ensure_personal_team",
    "ensure_user_initial_teams",
    "get_initial_default_owner_username",
    "get_team_detail",
    "is_default_team_auto_join_enabled",
    "list_user_teams",
    "move_dataset_to_team",
    "remove_empty_team_dir_safely",
    "remove_team_member",
    "resolve_import_target_team",
    "transfer_team_ownership",
    "update_team",
    "update_team_member",
    "update_team_settings",
]
