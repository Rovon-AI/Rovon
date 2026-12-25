"""Shared team domain exceptions, constants, and summary builders."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .authorization import OVERRIDABLE_PERMISSIONS, resolve_member_permissions
from .database import Dataset, Team, TeamMember, User
from .models import TeamMemberSummary, TeamRole, TeamSummary
from .profile import build_avatar_url

DEFAULT_TEAM_SLUG = "default"
DEFAULT_TEAM_NAME = "Default"
PERSONAL_TEAM_NAME = "Personal"
ENV_DEFAULT_TEAM_AUTO_JOIN = "ROVON_DEFAULT_TEAM_AUTO_JOIN"
ENV_INITIAL_OWNER_USERNAME = "ROVON_INITIAL_OWNER_USERNAME"

ROLE_SORT_ORDER: dict[str, int] = {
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


def as_utc_iso(dt: datetime) -> str:
    """Serialize a naive or aware datetime as an ISO-8601 UTC timestamp string."""
    utc_dt = dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    return utc_dt.isoformat()


def build_team_summary(
    team: Team,
    member: TeamMember,
    *,
    member_count: int,
    dataset_count: int,
) -> TeamSummary:
    """Build a ``TeamSummary`` response payload for an authorized member."""
    role_val: TeamRole = member.role if member.role in ROLE_SORT_ORDER else "viewer"  # type: ignore[assignment]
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
        episode_auto_lock=False,
        allow_invite_links=bool(team.allow_invite_links),
        created_at=as_utc_iso(team.created_at),
        updated_at=as_utc_iso(team.updated_at),
    )


def build_member_summary(member: TeamMember, user: User) -> TeamMemberSummary:
    """Build a ``TeamMemberSummary`` response payload for team roster views."""
    role_val: TeamRole = member.role if member.role in ROLE_SORT_ORDER else "viewer"  # type: ignore[assignment]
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
        joined_at=as_utc_iso(member.joined_at),
    )


def load_team_counts(
    db: Session,
    team_ids: list[uuid.UUID],
) -> tuple[dict[uuid.UUID, int], dict[uuid.UUID, int]]:
    """Load member counts and dataset counts keyed by team UUID."""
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
