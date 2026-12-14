"""Team workspace domain operations, membership lifecycle, and dataset move/delete."""

from __future__ import annotations

import json
import os
import re
import shutil
import uuid
from datetime import UTC, datetime
from pathlib import Path

from fastapi import HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session, joinedload

from .authorization import (
    OVERRIDABLE_PERMISSIONS,
    AuthorizedDatasetContext,
    AuthorizedTeamContext,
    authorize_team_access,
    parse_team_uuid,
    resolve_member_permissions,
    validate_custom_permissions,
)
from .database import Dataset, Team, TeamMember, User, get_cache_dir, get_datasets_dir
from .models import (
    CameraInfo,
    DatasetSummary,
    DeleteDatasetResponse,
    TeamDetailResponse,
    TeamMemberSummary,
    TeamRole,
    TeamSummary,
)
from .presence import clear_team_locks, is_default_episode_auto_lock_enabled
from .profile import build_avatar_url
from .realtime import emit_access_change_in_tx
from .telemetry_blocks import get_telemetry_cache_namespace
from .video_sprites import get_sprite_cache_namespace

DEFAULT_TEAM_SLUG = "default"
DEFAULT_TEAM_NAME = "Default"
PERSONAL_TEAM_NAME = "Personal"
ENV_DEFAULT_TEAM_AUTO_JOIN = "ROVON_DEFAULT_TEAM_AUTO_JOIN"
ENV_INITIAL_OWNER_USERNAME = "ROVON_INITIAL_OWNER_USERNAME"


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

_SLUG_SANITIZE_RE = re.compile(r"[^a-z0-9-]+")
_ROLE_SORT_ORDER: dict[str, int] = {
    "owner": 0,
    "admin": 1,
    "editor": 2,
    "custom": 3,
    "viewer": 4,
}


class TeamNotFoundError(LookupError):
    """Raised when a target team or user does not exist."""


class TeamConflictError(ValueError):
    """Raised when a team or membership operation conflicts with current state."""


class TeamValidationError(ValueError):
    """Raised when a team operation violates domain invariants."""


class TeamPermissionError(PermissionError):
    """Raised when a member attempts a privileged membership mutation."""


def _as_utc_iso(dt: datetime) -> str:
    utc_dt = dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    return utc_dt.isoformat()


def _generate_unique_team_slug(db: Session, name: str) -> str:
    """Create a URL-safe unique slug from ``name`` with random hex disambiguation."""
    ascii_base = _SLUG_SANITIZE_RE.sub("-", name.lower()).strip("-")
    prefix = ascii_base[:40] if ascii_base else "team"
    for _ in range(10):
        candidate = f"{prefix}-{uuid.uuid4().hex[:8]}"
        exists = db.scalar(select(Team.id).where(Team.slug == candidate))
        if exists is None:
            return candidate
    return f"team-{uuid.uuid4().hex[:12]}"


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
    """Explicitly set ``username`` as the owner of the shared Default team.

    Demotes any previous Default team owner to ``admin`` and promotes or adds the
    target user as ``owner``. Used by the CLI initialization command and admin setup.
    """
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


def _build_team_summary(
    team: Team,
    member: TeamMember,
    *,
    member_count: int,
    dataset_count: int,
) -> TeamSummary:
    role_val: TeamRole = member.role if member.role in _ROLE_SORT_ORDER else "viewer"  # type: ignore[assignment]
    return TeamSummary(
        id=str(team.id),
        slug=team.slug,
        name=team.name,
        is_personal=bool(team.is_personal),
        is_default=bool(team.is_default),
        my_role=role_val,
        my_permissions=resolve_member_permissions(member.role, member.permissions_json),
        member_count=member_count,
        dataset_count=dataset_count,
        episode_auto_lock=bool(team.episode_auto_lock and not team.is_personal),
        created_at=_as_utc_iso(team.created_at),
        updated_at=_as_utc_iso(team.updated_at),
    )


def _build_member_summary(member: TeamMember, user: User) -> TeamMemberSummary:
    role_val: TeamRole = member.role if member.role in _ROLE_SORT_ORDER else "viewer"  # type: ignore[assignment]
    raw_custom = (
        {
            str(k): bool(v)
            for k, v in member.permissions_json.items()
            if k in OVERRIDABLE_PERMISSIONS and isinstance(v, bool)
        }
        if isinstance(member.permissions_json, dict)
        else {}
    )
    return TeamMemberSummary(
        user_id=str(user.id),
        username=user.username,
        display_name=user.display_name,
        email=str(user.email) if (user.show_email_to_team and user.email) else None,
        avatar_url=build_avatar_url(user.id, user.avatar_version),
        role=role_val,
        custom_permissions=raw_custom,
        effective_permissions=resolve_member_permissions(member.role, member.permissions_json),
        joined_at=_as_utc_iso(member.joined_at),
    )


def _load_team_counts(db: Session, team_ids: list[uuid.UUID]) -> tuple[dict[uuid.UUID, int], dict[uuid.UUID, int]]:
    if not team_ids:
        return {}, {}
    member_rows = db.execute(
        select(TeamMember.team_id, func.count())
        .where(TeamMember.team_id.in_(team_ids))
        .group_by(TeamMember.team_id)
    ).all()
    dataset_rows = db.execute(
        select(Dataset.team_id, func.count())
        .where(Dataset.team_id.in_(team_ids))
        .group_by(Dataset.team_id)
    ).all()
    return (
        {tid: int(cnt) for tid, cnt in member_rows},
        {tid: int(cnt) for tid, cnt in dataset_rows},
    )


def list_user_teams(db: Session, user: User) -> list[TeamSummary]:
    """Return all teams ``user`` belongs to, ordered Personal -> Default -> name."""
    rows = db.execute(
        select(Team, TeamMember)
        .join(TeamMember, TeamMember.team_id == Team.id)
        .where(TeamMember.user_id == user.id)
    ).all()
    team_ids = [team.id for team, _ in rows]
    member_counts, dataset_counts = _load_team_counts(db, team_ids)

    summaries = [
        _build_team_summary(
            team,
            member,
            member_count=member_counts.get(team.id, 0),
            dataset_count=dataset_counts.get(team.id, 0),
        )
        for team, member in rows
    ]
    summaries.sort(
        key=lambda t: (
            0 if t.is_personal else (1 if t.is_default else 2),
            t.name.lower(),
            t.id,
        )
    )
    return summaries


def get_team_detail(db: Session, auth_ctx: AuthorizedTeamContext) -> TeamDetailResponse:
    """Return team summary and ordered roster for an authorized team member."""
    member_counts, dataset_counts = _load_team_counts(db, [auth_ctx.team.id])
    summary = _build_team_summary(
        auth_ctx.team,
        auth_ctx.member,
        member_count=member_counts.get(auth_ctx.team.id, 0),
        dataset_count=dataset_counts.get(auth_ctx.team.id, 0),
    )

    roster_rows = db.execute(
        select(TeamMember, User)
        .join(User, TeamMember.user_id == User.id)
        .where(TeamMember.team_id == auth_ctx.team.id)
    ).all()
    members = [_build_member_summary(member, usr) for member, usr in roster_rows]
    members.sort(
        key=lambda m: (_ROLE_SORT_ORDER.get(m.role, 99), m.username.lower())
    )
    return TeamDetailResponse(team=summary, members=members)


def create_team(db: Session, user: User, name: str) -> TeamSummary:
    """Create a new collaborative team with ``user`` as its owner."""
    now = datetime.now(UTC)
    team = Team(
        id=uuid.uuid4(),
        slug=_generate_unique_team_slug(db, name),
        name=name,
        is_personal=False,
        is_default=False,
        episode_auto_lock=is_default_episode_auto_lock_enabled(),
        created_by=user.id,
        created_at=now,
        updated_at=now,
    )
    db.add(team)
    db.flush()

    member = TeamMember(
        team_id=team.id,
        user_id=user.id,
        role="owner",
        permissions_json=None,
        joined_at=now,
    )
    db.add(member)
    db.flush()
    return _build_team_summary(team, member, member_count=1, dataset_count=0)


def update_team(db: Session, auth_ctx: AuthorizedTeamContext, name: str) -> TeamSummary:
    """Rename a user-created shared team workspace."""
    if auth_ctx.team.is_personal or auth_ctx.team.is_default:
        raise TeamValidationError("System Personal and Default teams cannot be renamed.")

    auth_ctx.team.name = name
    auth_ctx.team.updated_at = datetime.now(UTC)
    db.flush()
    member_counts, dataset_counts = _load_team_counts(db, [auth_ctx.team.id])
    return _build_team_summary(
        auth_ctx.team,
        auth_ctx.member,
        member_count=member_counts.get(auth_ctx.team.id, 0),
        dataset_count=dataset_counts.get(auth_ctx.team.id, 0),
    )


def update_team_settings(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    *,
    episode_auto_lock: bool,
) -> TeamSummary:
    """Toggle collaboration settings (such as ``episode_auto_lock``) for a shared team."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Auto episode lock is not available for Personal teams.")

    auth_ctx.team.episode_auto_lock = bool(episode_auto_lock)
    auth_ctx.team.updated_at = datetime.now(UTC)
    db.flush()
    clear_team_locks(db, team_id=auth_ctx.team.id, episode_auto_lock=bool(episode_auto_lock))
    member_counts, dataset_counts = _load_team_counts(db, [auth_ctx.team.id])
    return _build_team_summary(
        auth_ctx.team,
        auth_ctx.member,
        member_count=member_counts.get(auth_ctx.team.id, 0),
        dataset_count=dataset_counts.get(auth_ctx.team.id, 0),
    )


def delete_team(db: Session, auth_ctx: AuthorizedTeamContext) -> str:
    """Delete an empty user-created shared team workspace."""
    if auth_ctx.team.is_personal or auth_ctx.team.is_default:
        raise TeamValidationError("System Personal and Default teams cannot be deleted.")

    dataset_count = db.scalar(
        select(func.count()).select_from(Dataset).where(Dataset.team_id == auth_ctx.team.id)
    )
    if dataset_count and int(dataset_count) > 0:
        raise TeamConflictError(
            "Cannot delete a team that still owns datasets. Move or delete its datasets first."
        )

    deleted_id = str(auth_ctx.team.id)
    db.delete(auth_ctx.team)
    db.flush()
    return deleted_id


def _enforce_assignable_permissions(
    actor_ctx: AuthorizedTeamContext,
    target_role: str,
    validated_custom: dict[str, bool] | None,
) -> None:
    """Prevent non-owners from escalating roles or granting permissions they do not hold."""
    if actor_ctx.member.role == "owner":
        return

    if target_role == "admin" and actor_ctx.member.role != "admin":
        raise TeamPermissionError("Only a team owner or admin can assign the admin role.")

    candidate_perms = resolve_member_permissions(target_role, validated_custom)
    for perm_name in OVERRIDABLE_PERMISSIONS:
        if getattr(candidate_perms, perm_name) and not getattr(actor_ctx.permissions, perm_name):
            raise TeamPermissionError(
                f"Cannot grant permission '{perm_name}' without holding it yourself."
            )


def add_team_member(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    username: str,
    role: str,
    custom_permissions: dict[str, bool] | None,
) -> TeamMemberSummary:
    """Add an existing Rovon user to a shared team by username."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Cannot add members to a Personal team.")

    try:
        validated_custom = validate_custom_permissions(custom_permissions)
    except ValueError as exc:
        raise TeamValidationError(str(exc)) from exc

    _enforce_assignable_permissions(auth_ctx, role, validated_custom)

    target_user = db.scalar(
        select(User).where(
            User.username_normalized == username.strip().lower(),
            User.is_active.is_(True),
        )
    )
    if target_user is None:
        raise TeamNotFoundError(f"User '{username}' not found.")

    existing = db.scalar(
        select(TeamMember).where(
            TeamMember.team_id == auth_ctx.team.id,
            TeamMember.user_id == target_user.id,
        )
    )
    if existing is not None:
        raise TeamConflictError(f"User '{target_user.username}' is already a member of this team.")

    member = TeamMember(
        team_id=auth_ctx.team.id,
        user_id=target_user.id,
        role=role,
        permissions_json=validated_custom,
        joined_at=datetime.now(UTC),
    )
    db.add(member)
    db.flush()
    return _build_member_summary(member, target_user)


def update_team_member(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    target_user_id: str,
    role: str,
    custom_permissions: dict[str, bool] | None,
) -> TeamMemberSummary:
    """Update an existing team member's role and/or partial permission overrides."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Cannot modify members of a Personal team.")

    try:
        target_uuid = uuid.UUID(target_user_id)
    except (ValueError, AttributeError) as exc:
        raise TeamNotFoundError(f"Member '{target_user_id}' not found.") from exc

    try:
        validated_custom = validate_custom_permissions(custom_permissions)
    except ValueError as exc:
        raise TeamValidationError(str(exc)) from exc

    target_member = db.scalar(
        select(TeamMember)
        .options(joinedload(TeamMember.user))
        .where(TeamMember.team_id == auth_ctx.team.id, TeamMember.user_id == target_uuid)
    )
    if target_member is None:
        raise TeamNotFoundError(f"Member '{target_user_id}' not found.")

    if target_member.role == "owner":
        raise TeamPermissionError(
            "Team owner role cannot be modified directly. Transfer ownership instead."
        )
    if auth_ctx.member.role != "owner" and target_member.role == "admin":
        raise TeamPermissionError("Only the team owner can modify an admin member.")

    _enforce_assignable_permissions(auth_ctx, role, validated_custom)

    target_member.role = role
    target_member.permissions_json = validated_custom
    emit_access_change_in_tx(
        db,
        team_id=auth_ctx.team.id,
        user_id=target_uuid,
        reason="member_updated",
    )
    db.flush()
    return _build_member_summary(target_member, target_member.user)


def remove_team_member(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    target_user_id: str,
) -> None:
    """Remove a member from a shared team or let a non-owner member leave."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Cannot remove members from a Personal team.")

    try:
        target_uuid = uuid.UUID(target_user_id)
    except (ValueError, AttributeError) as exc:
        raise TeamNotFoundError(f"Member '{target_user_id}' not found.") from exc

    is_self = target_uuid == auth_ctx.user.id
    if not is_self and not auth_ctx.permissions.can_manage_members:
        raise TeamPermissionError("Insufficient team permissions (can_manage_members required).")

    target_member = db.scalar(
        select(TeamMember).where(
            TeamMember.team_id == auth_ctx.team.id,
            TeamMember.user_id == target_uuid,
        )
    )
    if target_member is None:
        raise TeamNotFoundError(f"Member '{target_user_id}' not found.")

    if target_member.role == "owner":
        raise TeamValidationError(
            "The team owner cannot leave or be removed. Transfer ownership first."
        )
    if not is_self and auth_ctx.member.role != "owner" and target_member.role == "admin":
        raise TeamPermissionError("Only the team owner can remove an admin member.")

    db.delete(target_member)
    emit_access_change_in_tx(
        db,
        team_id=auth_ctx.team.id,
        user_id=target_uuid,
        reason="member_removed",
    )
    db.flush()


def transfer_team_ownership(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    target_user_id: str,
) -> TeamDetailResponse:
    """Transfer team ownership from the current owner to another team member."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Cannot transfer ownership of a Personal team.")

    try:
        target_uuid = uuid.UUID(target_user_id)
    except (ValueError, AttributeError) as exc:
        raise TeamNotFoundError(f"Member '{target_user_id}' not found.") from exc

    if target_uuid == auth_ctx.user.id:
        raise TeamValidationError("You are already the owner of this team.")

    target_member = db.scalar(
        select(TeamMember).where(
            TeamMember.team_id == auth_ctx.team.id,
            TeamMember.user_id == target_uuid,
        )
    )
    if target_member is None:
        raise TeamNotFoundError(f"Member '{target_user_id}' not found.")

    auth_ctx.member.role = "admin"
    auth_ctx.member.permissions_json = None
    target_member.role = "owner"
    target_member.permissions_json = None
    db.flush()
    return get_team_detail(db, auth_ctx)


def _dataset_to_summary(ds: Dataset, team: Team, db: Session) -> DatasetSummary:
    """Build a DatasetSummary after moving a dataset between teams."""
    from .database import CuratedEpisode
    from .services import _parse_axis_info

    active_eps, deleted_eps, total_tasks, total_frames = db.execute(
        select(
            func.count().filter(CuratedEpisode.is_deleted.is_(False)),
            func.count().filter(CuratedEpisode.is_deleted.is_(True)),
            func.count(func.distinct(CuratedEpisode.task_text)).filter(
                CuratedEpisode.is_deleted.is_(False)
            ),
            func.coalesce(
                func.sum(CuratedEpisode.frame_count).filter(CuratedEpisode.is_deleted.is_(False)),
                0,
            ),
        ).where(CuratedEpisode.dataset_id == ds.id)
    ).one()

    total_eps = int(active_eps or 0) + int(deleted_eps or 0)
    return DatasetSummary(
        id=ds.id,
        name=ds.name,
        team_id=str(ds.team_id),
        team_name=team.name,
        created_by=str(ds.created_by) if ds.created_by else None,
        codebase_version=ds.codebase_version,
        robot_type=ds.robot_type,
        fps=int(ds.fps),
        total_episodes=total_eps if total_eps > 0 else int(ds.total_episodes),
        active_episodes=int(active_eps or 0),
        deleted_episodes=int(deleted_eps or 0),
        total_frames=int(total_frames or 0) if total_eps > 0 else int(ds.total_frames),
        total_tasks=int(total_tasks or 0) if total_eps > 0 else int(ds.total_tasks),
        cameras=[CameraInfo.model_validate(c) for c in json.loads(ds.cameras_json)],
        state_info=_parse_axis_info(ds.state_info_json),
        action_info=_parse_axis_info(ds.action_info_json),
        updated_at=ds.updated_at,
    )


def _resolve_existing_dataset_entry_path(stored_root_path: str) -> Path | None:
    """Locate an existing lexical dataset directory or symlink inside ``datasets_dir``."""
    base_dir = get_datasets_dir().resolve()
    stored = Path(stored_root_path)
    if stored.is_absolute():
        lexical = Path(os.path.normpath(stored))
        if not lexical.is_relative_to(base_dir):
            lexical = Path(os.path.normpath(base_dir / stored.name))
    else:
        lexical = Path(os.path.normpath(base_dir / stored))

    if not lexical.is_relative_to(base_dir) or lexical == base_dir:
        return None
    if not lexical.parent.resolve().is_relative_to(base_dir):
        return None
    if lexical.is_symlink() or lexical.is_dir():
        return lexical
    return None


def move_dataset_to_team(
    db: Session,
    auth_ctx: AuthorizedDatasetContext,
    target_team_id: str,
) -> DatasetSummary:
    """Move ``auth_ctx.dataset`` to ``target_team_id`` on both PostgreSQL and disk."""
    target_uuid = parse_team_uuid(target_team_id)
    if target_uuid == auth_ctx.dataset.team_id:
        raise TeamValidationError("Dataset is already in the selected team.")

    target_ctx = authorize_team_access(db, auth_ctx.user, target_uuid, "can_import")
    name_conflict = db.scalar(
        select(Dataset.id).where(
            Dataset.team_id == target_ctx.team.id,
            Dataset.name == auth_ctx.dataset.name,
            Dataset.id != auth_ctx.dataset.id,
        )
    )
    if name_conflict is not None:
        raise TeamConflictError(
            f"A dataset named '{auth_ctx.dataset.name}' already exists in '{target_ctx.team.name}'."
        )

    base_dir = get_datasets_dir().resolve()
    src_entry = _resolve_existing_dataset_entry_path(auth_ctx.dataset.root_path)
    dest_entry: Path | None = None
    new_root_path = auth_ctx.dataset.root_path
    if src_entry is not None:
        target_team_dir = Path(os.path.normpath(base_dir / str(target_ctx.team.id)))
        if not target_team_dir.is_relative_to(base_dir) or target_team_dir == base_dir:
            raise TeamValidationError("Invalid destination team directory.")
        dest_entry = Path(os.path.normpath(target_team_dir / auth_ctx.dataset.id))
        if not dest_entry.is_relative_to(target_team_dir):
            raise TeamValidationError("Invalid destination dataset path.")
        if dest_entry != src_entry and (dest_entry.exists() or dest_entry.is_symlink()):
            raise TeamConflictError(
                f"Destination path already exists for dataset '{auth_ctx.dataset.id}'."
            )
        new_root_path = f"{target_ctx.team.id}/{auth_ctx.dataset.id}"

    old_team_id = auth_ctx.dataset.team_id
    auth_ctx.dataset.team_id = target_ctx.team.id
    auth_ctx.dataset.root_path = new_root_path
    auth_ctx.dataset.updated_at = datetime.now(UTC).isoformat()
    emit_access_change_in_tx(
        db,
        team_id=old_team_id,
        dataset_id=auth_ctx.dataset.id,
        reason="dataset_moved",
    )
    db.flush()

    if src_entry is not None and dest_entry is not None and src_entry != dest_entry:
        dest_entry.parent.mkdir(parents=True, exist_ok=True)
        os.replace(src_entry, dest_entry)

    return _dataset_to_summary(auth_ctx.dataset, target_ctx.team, db)


def _cleanup_dataset_caches(dataset_id: str, cameras_json: str) -> None:
    """Best-effort cleanup of sprite and telemetry block disk caches for ``dataset_id``."""
    cache_root = get_cache_dir()
    telemetry_ns = get_telemetry_cache_namespace(dataset_id)
    shutil.rmtree(cache_root / "telemetry" / telemetry_ns, ignore_errors=True)

    try:
        cameras = json.loads(cameras_json)
    except json.JSONDecodeError:
        cameras = []
    for cam in cameras:
        cam_key = cam.get("key") if isinstance(cam, dict) else None
        if not cam_key:
            continue
        sprite_ns = get_sprite_cache_namespace(dataset_id, cam_key)
        shutil.rmtree(cache_root / "sprites" / sprite_ns, ignore_errors=True)


def _remove_dataset_entry_safely(stored_root_path: str) -> bool:
    """Remove a dataset directory or unlink a symlink inside ``datasets_dir`` without deleting link targets."""
    base_dir = get_datasets_dir().resolve()
    stored = Path(stored_root_path)
    if stored.is_absolute():
        lexical = Path(os.path.normpath(stored))
        if not lexical.is_relative_to(base_dir):
            lexical = Path(os.path.normpath(base_dir / stored.name))
    else:
        lexical = Path(os.path.normpath(base_dir / stored))

    if not lexical.is_relative_to(base_dir) or lexical == base_dir:
        return False

    if lexical.is_symlink():
        lexical.unlink(missing_ok=True)
        return True

    if lexical.is_dir():
        resolved = lexical.resolve()
        if resolved.is_relative_to(base_dir) and resolved != base_dir:
            shutil.rmtree(resolved, ignore_errors=True)
            return True

    return False


def cleanup_dataset_storage(
    dataset_id: str,
    cameras_json: str,
    stored_root_path: str,
    *,
    delete_files: bool = True,
) -> bool:
    """Clean up disk caches and safely remove/unlink the dataset entry if requested."""
    _cleanup_dataset_caches(dataset_id, cameras_json)
    return _remove_dataset_entry_safely(stored_root_path) if delete_files else False


def remove_empty_team_dir_safely(team_id: uuid.UUID) -> None:
    """Remove an empty team directory strictly inside ``datasets_dir`` without following symlinks."""
    base_dir = get_datasets_dir().resolve()
    team_dir = Path(os.path.normpath(base_dir / str(team_id)))
    if not team_dir.is_relative_to(base_dir) or team_dir == base_dir:
        return
    if team_dir.is_symlink() or not team_dir.is_dir():
        return
    try:
        team_dir.rmdir()
    except OSError:
        pass


def delete_dataset(
    db: Session,
    auth_ctx: AuthorizedDatasetContext,
    *,
    delete_files: bool = True,
) -> DeleteDatasetResponse:
    """Delete a dataset's database records (and optionally local files/symlink)."""
    dataset_id = auth_ctx.dataset.id
    team_id = auth_ctx.team.id
    stored_root_path = auth_ctx.dataset.root_path
    cameras_json = auth_ctx.dataset.cameras_json

    db.delete(auth_ctx.dataset)
    emit_access_change_in_tx(
        db,
        team_id=team_id,
        dataset_id=dataset_id,
        reason="dataset_deleted",
    )
    db.flush()

    deleted_files = cleanup_dataset_storage(
        dataset_id,
        cameras_json,
        stored_root_path,
        delete_files=delete_files,
    )
    return DeleteDatasetResponse(
        ok=True,
        dataset_id=dataset_id,
        deleted_files=deleted_files,
    )
