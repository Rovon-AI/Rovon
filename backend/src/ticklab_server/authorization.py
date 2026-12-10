"""Centralized team/dataset/episode RBAC authorization and actor-ID scoping."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal, TypeVar
import uuid

from fastapi import Depends, FastAPI, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .auth import is_dev_auth_mode_enabled, require_authenticated_user
from .database import CuratedEpisode, Dataset, Episode, Team, TeamMember, User, UserSession, get_db, session_scope
from .editor import MAX_ACTOR_ID_LENGTH, normalize_actor_id
from .models import TeamPermissions

_T = TypeVar("_T")

PermissionName = Literal[
    "can_view",
    "can_edit",
    "can_import",
    "can_export",
    "can_delete_dataset",
    "can_move_dataset",
    "can_manage_members",
    "can_manage_team",
]

OVERRIDABLE_PERMISSIONS: tuple[str, ...] = (
    "can_edit",
    "can_import",
    "can_export",
    "can_delete_dataset",
    "can_move_dataset",
    "can_manage_members",
)

ROLE_DEFAULT_PERMISSIONS: dict[str, dict[str, bool]] = {
    "owner": {
        "can_view": True,
        "can_edit": True,
        "can_import": True,
        "can_export": True,
        "can_delete_dataset": True,
        "can_move_dataset": True,
        "can_manage_members": True,
        "can_manage_team": True,
    },
    "admin": {
        "can_view": True,
        "can_edit": True,
        "can_import": True,
        "can_export": True,
        "can_delete_dataset": True,
        "can_move_dataset": True,
        "can_manage_members": True,
        "can_manage_team": False,
    },
    "editor": {
        "can_view": True,
        "can_edit": True,
        "can_import": True,
        "can_export": True,
        "can_delete_dataset": False,
        "can_move_dataset": False,
        "can_manage_members": False,
        "can_manage_team": False,
    },
    "viewer": {
        "can_view": True,
        "can_edit": False,
        "can_import": False,
        "can_export": False,
        "can_delete_dataset": False,
        "can_move_dataset": False,
        "can_manage_members": False,
        "can_manage_team": False,
    },
    "custom": {
        "can_view": True,
        "can_edit": False,
        "can_import": False,
        "can_export": False,
        "can_delete_dataset": False,
        "can_move_dataset": False,
        "can_manage_members": False,
        "can_manage_team": False,
    },
}


@dataclass(frozen=True)
class AuthorizedTeamContext:
    """Authenticated user verified against a team's membership and permissions."""

    user: User
    team: Team
    member: TeamMember
    permissions: TeamPermissions


@dataclass(frozen=True)
class AuthorizedDatasetContext:
    """Authenticated user verified against a dataset's owning team."""

    user: User
    dataset: Dataset
    team: Team
    member: TeamMember
    permissions: TeamPermissions


@dataclass(frozen=True)
class AuthorizedEpisodeContext:
    """Authenticated user verified against an episode's owning dataset and team."""

    user: User
    episode_id: str
    dataset: Dataset
    team: Team
    member: TeamMember
    permissions: TeamPermissions


def validate_custom_permissions(raw: dict[str, bool] | None) -> dict[str, bool] | None:
    """Validate and normalize per-member custom permission override flags."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("custom_permissions must be a JSON object.")

    normalized: dict[str, bool] = {}
    for key, val in raw.items():
        if key not in OVERRIDABLE_PERMISSIONS:
            raise ValueError(
                f"Unsupported custom permission '{key}'. Allowed keys: {', '.join(OVERRIDABLE_PERMISSIONS)}."
            )
        if not isinstance(val, bool):
            raise ValueError(f"Permission '{key}' must be a boolean.")
        normalized[key] = val

    return normalized or None


def resolve_member_permissions(
    role: str,
    permissions_json: dict[str, bool] | None = None,
) -> TeamPermissions:
    """Compute effective permissions from a base role and optional JSONB overrides."""
    if role == "owner":
        return TeamPermissions(**ROLE_DEFAULT_PERMISSIONS["owner"])

    base = dict(ROLE_DEFAULT_PERMISSIONS.get(role, ROLE_DEFAULT_PERMISSIONS["viewer"]))
    if isinstance(permissions_json, dict):
        for key, val in permissions_json.items():
            if key in OVERRIDABLE_PERMISSIONS and isinstance(val, bool):
                base[key] = val

    base["can_view"] = True
    base["can_manage_team"] = False
    return TeamPermissions(**base)


def build_scoped_actor_id(user_id: uuid.UUID, raw_actor_id: str | None) -> str:
    """Bind a client-supplied tab actor identifier to the authenticated user's UUID.

    Why user scoping: prevents client-header spoofing of another user's Undo/Redo stack
    and records which user performed each edit operation while keeping per-tab isolation.
    """
    normalized = normalize_actor_id(raw_actor_id)
    return f"{user_id}:{normalized}"[:MAX_ACTOR_ID_LENGTH]


def parse_team_uuid(raw_team_id: str | uuid.UUID) -> uuid.UUID:
    """Parse a team UUID string or raise 404 to avoid leaking identifier structure."""
    if isinstance(raw_team_id, uuid.UUID):
        return raw_team_id
    try:
        return uuid.UUID(str(raw_team_id))
    except (ValueError, AttributeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Team '{raw_team_id}' not found",
        ) from exc


def authorize_team_access(
    db: Session,
    user: User,
    team_id: str | uuid.UUID,
    permission: PermissionName = "can_view",
) -> AuthorizedTeamContext:
    """Verify ``user`` belongs to ``team_id`` (404 otherwise) and holds ``permission`` (403 otherwise)."""
    team_uuid = parse_team_uuid(team_id)
    row = db.execute(
        select(Team, TeamMember)
        .join(TeamMember, TeamMember.team_id == Team.id)
        .where(Team.id == team_uuid, TeamMember.user_id == user.id)
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Team '{team_id}' not found",
        )

    team, member = row
    permissions = resolve_member_permissions(member.role, member.permissions_json)
    if not getattr(permissions, permission, False):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Insufficient team permissions ({permission} required).",
        )
    return AuthorizedTeamContext(user=user, team=team, member=member, permissions=permissions)


def authorize_dataset_access(
    db: Session,
    user: User,
    dataset_id: str,
    permission: PermissionName = "can_view",
) -> AuthorizedDatasetContext:
    """Verify ``user`` belongs to ``dataset_id``'s team (404 otherwise) and holds ``permission``."""
    row = db.execute(
        select(Dataset, Team, TeamMember)
        .join(Team, Dataset.team_id == Team.id)
        .join(TeamMember, TeamMember.team_id == Team.id)
        .where(Dataset.id == dataset_id, TeamMember.user_id == user.id)
    ).first()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Dataset '{dataset_id}' not found",
        )

    dataset, team, member = row
    permissions = resolve_member_permissions(member.role, member.permissions_json)
    if not getattr(permissions, permission, False):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Insufficient dataset permissions ({permission} required).",
        )
    return AuthorizedDatasetContext(
        user=user,
        dataset=dataset,
        team=team,
        member=member,
        permissions=permissions,
    )


def authorize_episode_access(
    db: Session,
    user: User,
    episode_id: str,
    permission: PermissionName = "can_view",
) -> AuthorizedEpisodeContext:
    """Resolve ``episode_id`` -> ``dataset_id`` and verify ``user``'s team permissions."""
    dataset_id: str | None = None
    try:
        curated_uuid = uuid.UUID(episode_id)
    except (ValueError, AttributeError):
        curated_uuid = None

    if curated_uuid is not None:
        dataset_id = db.scalar(
            select(CuratedEpisode.dataset_id).where(CuratedEpisode.id == curated_uuid)
        )
    if dataset_id is None:
        dataset_id = db.scalar(select(Episode.dataset_id).where(Episode.id == episode_id))

    if dataset_id is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Episode '{episode_id}' not found",
        )

    try:
        ds_ctx = authorize_dataset_access(db, user, dataset_id, permission)
    except HTTPException as exc:
        if exc.status_code == status.HTTP_404_NOT_FOUND:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Episode '{episode_id}' not found",
            ) from exc
        raise

    return AuthorizedEpisodeContext(
        user=user,
        episode_id=episode_id,
        dataset=ds_ctx.dataset,
        team=ds_ctx.team,
        member=ds_ctx.member,
        permissions=ds_ctx.permissions,
    )


def require_team_permission(
    permission: PermissionName,
) -> Callable[..., AuthorizedTeamContext]:
    """FastAPI dependency factory enforcing ``permission`` on ``/api/teams/{team_id}/*``."""

    def _dependency(
        team_id: str,
        current_user: User = Depends(require_authenticated_user),
        db: Session = Depends(get_db),
    ) -> AuthorizedTeamContext:
        return authorize_team_access(db, current_user, team_id, permission)

    return _dependency


def require_dataset_permission(
    permission: PermissionName,
) -> Callable[..., AuthorizedDatasetContext]:
    """FastAPI dependency factory enforcing ``permission`` on ``/api/datasets/{dataset_id}/*``."""

    def _dependency(
        dataset_id: str,
        current_user: User = Depends(require_authenticated_user),
        db: Session = Depends(get_db),
    ) -> AuthorizedDatasetContext:
        return authorize_dataset_access(db, current_user, dataset_id, permission)

    return _dependency


def require_episode_permission(
    permission: PermissionName,
) -> Callable[..., AuthorizedEpisodeContext]:
    """FastAPI dependency factory enforcing ``permission`` on ``/api/episodes/{episode_id}/*``."""

    def _dependency(
        episode_id: str,
        current_user: User = Depends(require_authenticated_user),
        db: Session = Depends(get_db),
    ) -> AuthorizedEpisodeContext:
        return authorize_episode_access(db, current_user, episode_id, permission)

    return _dependency


def run_with_short_lived_db_sync(
    app: FastAPI,
    fn: Callable[..., _T],
    *args: object,
    **kwargs: object,
) -> _T:
    """Execute ``fn(db, *args, **kwargs)`` in a short-lived DB session (respecting test overrides)."""
    override = app.dependency_overrides.get(get_db)
    if override is None:
        with session_scope() as session:
            return fn(session, *args, **kwargs)

    db_gen = override()  # type: ignore[operator]
    session = next(db_gen)  # type: ignore[arg-type]
    try:
        result = fn(session, *args, **kwargs)
    except BaseException as exc:
        try:
            db_gen.throw(exc)  # type: ignore[attr-defined]
        except StopIteration:
            pass
        raise
    else:
        try:
            next(db_gen)  # type: ignore[arg-type]
        except StopIteration:
            pass
        return result


async def run_with_short_lived_db(
    app: FastAPI,
    fn: Callable[..., _T],
    *args: object,
    **kwargs: object,
) -> _T:
    """Async helper running ``fn(db, *args, **kwargs)`` without holding DB locks across I/O."""
    override = app.dependency_overrides.get(get_db)
    if override is None:
        return await run_in_threadpool(run_with_short_lived_db_sync, app, fn, *args, **kwargs)
    return run_with_short_lived_db_sync(app, fn, *args, **kwargs)


async def authorize_dataset_access_short_lived(
    app: FastAPI,
    user: User,
    dataset_id: str,
    permission: PermissionName = "can_view",
) -> TeamPermissions:
    """Verify dataset access in a short-lived DB session and return resolved permissions."""
    _, permissions = await authorize_dataset_access_with_team_short_lived(
        app, user, dataset_id, permission
    )
    return permissions


async def authorize_dataset_access_with_team_short_lived(
    app: FastAPI,
    user: User,
    dataset_id: str,
    permission: PermissionName = "can_view",
) -> tuple[uuid.UUID, TeamPermissions]:
    """Verify dataset access in a short-lived DB session and return ``(team_id, permissions)``."""
    user_id = user.id

    def _check(db: Session) -> tuple[uuid.UUID, TeamPermissions]:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required.",
            )
        ctx = authorize_dataset_access(db, fresh_user, dataset_id, permission)
        return ctx.team.id, ctx.permissions

    return await run_with_short_lived_db(app, _check)


async def verify_sse_dataset_access_short_lived(
    app: FastAPI,
    *,
    user_id: uuid.UUID,
    session_id: uuid.UUID,
    dataset_id: str,
) -> bool:
    """Re-verify both active user session and team ``can_view`` access for an open SSE stream."""

    def _verify(db: Session) -> bool:
        session_row = db.get(UserSession, session_id)
        if session_row is None or session_row.user_id != user_id:
            return False
        now = datetime.now(UTC)
        expires_at = (
            session_row.expires_at.replace(tzinfo=UTC)
            if session_row.expires_at.tzinfo is None
            else session_row.expires_at.astimezone(UTC)
        )
        if session_row.revoked_at is not None or expires_at <= now:
            return False

        fresh_user = db.get(User, user_id)
        if fresh_user is None or not fresh_user.is_active:
            return False
        if (session_row.auth_mode == "dev" or fresh_user.is_dev_account) and not is_dev_auth_mode_enabled():
            return False

        row = db.execute(
            select(TeamMember)
            .join(Team, TeamMember.team_id == Team.id)
            .join(Dataset, Dataset.team_id == Team.id)
            .where(Dataset.id == dataset_id, TeamMember.user_id == user_id)
        ).first()
        if row is None:
            return False
        member = row[0]
        perms = resolve_member_permissions(member.role, member.permissions_json)
        return bool(perms.can_view)

    return await run_with_short_lived_db(app, _verify)
