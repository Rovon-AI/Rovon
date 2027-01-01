"""Team workspace CRUD and membership role/permission management."""

from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.orm import Session, joinedload

from .authorization import (
    OVERRIDABLE_PERMISSIONS,
    AuthorizedTeamContext,
    resolve_member_permissions,
    validate_custom_permissions,
)
from .database import Dataset, Team, TeamMember, User
from .models import TeamDetailResponse, TeamMemberSummary, TeamSummary
from .presence import sync_member_presence_permissions
from .realtime import emit_access_change_in_tx
from .team_activity import record_team_audit_log
from .team_bans import is_user_banned_from_team
from .team_common import (
    ROLE_SORT_ORDER,
    TeamConflictError,
    TeamNotFoundError,
    TeamPermissionError,
    TeamValidationError,
    build_member_summary,
    build_team_summary,
    load_team_counts,
)

_SLUG_SANITIZE_RE = re.compile(r"[^a-z0-9-]+")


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


def list_user_teams(db: Session, user: User) -> list[TeamSummary]:
    """Return all teams ``user`` belongs to, ordered Personal -> Default -> name."""
    rows = db.execute(
        select(Team, TeamMember)
        .join(TeamMember, TeamMember.team_id == Team.id)
        .where(TeamMember.user_id == user.id)
    ).all()
    team_ids = [team.id for team, _ in rows]
    member_counts, dataset_counts = load_team_counts(db, team_ids)

    summaries = [
        build_team_summary(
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
    member_counts, dataset_counts = load_team_counts(db, [auth_ctx.team.id])
    summary = build_team_summary(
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
    members = [build_member_summary(member, usr) for member, usr in roster_rows]
    members.sort(
        key=lambda m: (ROLE_SORT_ORDER.get(m.role, 99), m.username.lower())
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
        episode_auto_lock=False,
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
    summary = build_team_summary(team, member, member_count=1, dataset_count=0)
    return summary


def update_team(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    name: str | None = None,
    *,
    allow_invite_links: bool | None = None,
) -> TeamSummary:
    """Update a shared team's name and/or invite-link policy."""
    if name is None and allow_invite_links is None:
        raise TeamValidationError("At least one field must be provided.")

    if name is not None:
        if auth_ctx.team.is_personal or auth_ctx.team.is_default:
            raise TeamValidationError("System Personal and Default teams cannot be renamed.")
        previous_name = auth_ctx.team.name
        if name != previous_name:
            auth_ctx.team.name = name
            record_team_audit_log(
                db,
                team_id=auth_ctx.team.id,
                category="team",
                action="team.renamed",
                actor=auth_ctx.user,
                target_type="team",
                target_id=str(auth_ctx.team.id),
                target_name=name,
                details={
                    "previous_name": previous_name,
                    "new_name": name,
                },
            )

    if allow_invite_links is not None:
        if auth_ctx.team.is_personal:
            raise TeamValidationError("Cannot modify invite settings on a Personal team.")
        # Lock Team row to serialize policy changes against concurrent invite redemptions.
        locked_team = db.scalar(
            select(Team)
            .where(Team.id == auth_ctx.team.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if locked_team is None:
            raise TeamNotFoundError("Team not found.")
        previous_allow = bool(locked_team.allow_invite_links)
        if allow_invite_links != previous_allow:
            locked_team.allow_invite_links = allow_invite_links
            record_team_audit_log(
                db,
                team_id=locked_team.id,
                category="team",
                action="team.settings_updated",
                actor=auth_ctx.user,
                target_type="team",
                target_id=str(locked_team.id),
                target_name=locked_team.name,
                details={
                    "setting": "allow_invite_links",
                    "previous_value": previous_allow,
                    "new_value": allow_invite_links,
                },
            )

    auth_ctx.team.updated_at = datetime.now(UTC)
    db.flush()
    member_counts, dataset_counts = load_team_counts(db, [auth_ctx.team.id])
    return build_team_summary(
        auth_ctx.team,
        auth_ctx.member,
        member_count=member_counts.get(auth_ctx.team.id, 0),
        dataset_count=dataset_counts.get(auth_ctx.team.id, 0),
    )


def delete_team(db: Session, auth_ctx: AuthorizedTeamContext) -> str:
    """Delete an empty user-created shared team workspace."""
    if auth_ctx.team.is_personal or auth_ctx.team.is_default:
        raise TeamValidationError("System Personal and Default teams cannot be deleted.")

    # Lock Team row to serialize against concurrent dataset imports/moves into this team.
    locked_team = db.scalar(
        select(Team)
        .where(Team.id == auth_ctx.team.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if locked_team is None:
        raise TeamNotFoundError("Team not found.")

    dataset_count = db.scalar(
        select(func.count()).select_from(Dataset).where(Dataset.team_id == locked_team.id)
    )
    if dataset_count and int(dataset_count) > 0:
        raise TeamConflictError(
            "Cannot delete a team that still owns datasets. Move or delete its datasets first."
        )

    deleted_id = str(locked_team.id)
    emit_access_change_in_tx(db, team_id=locked_team.id, reason="team_deleted")
    db.delete(locked_team)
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

    # Lock Team row first to serialize direct username addition against concurrent bans.
    locked_team = db.scalar(
        select(Team)
        .where(Team.id == auth_ctx.team.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if locked_team is None:
        raise TeamNotFoundError("Team not found.")

    if is_user_banned_from_team(db, locked_team.id, target_user.id):
        raise TeamConflictError(
            f"User '{target_user.username}' is banned from this team. Unban them first."
        )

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
    record_team_audit_log(
        db,
        team_id=auth_ctx.team.id,
        category="member",
        action="member.added",
        actor=auth_ctx.user,
        target_type="user",
        target_id=str(target_user.id),
        target_name=target_user.username,
        details={
            "role": role,
            "method": "username",
            "custom_permissions": validated_custom or {},
        },
    )
    db.flush()
    return build_member_summary(member, target_user)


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

    previous_role = target_member.role
    previous_custom = dict(target_member.permissions_json or {})
    target_member.role = role
    target_member.permissions_json = validated_custom
    effective_perms = resolve_member_permissions(role, validated_custom)
    sync_member_presence_permissions(
        db,
        team_id=auth_ctx.team.id,
        user_id=target_uuid,
        can_view=bool(effective_perms.can_view),
        can_edit=bool(effective_perms.can_edit),
    )
    emit_access_change_in_tx(
        db,
        team_id=auth_ctx.team.id,
        user_id=target_uuid,
        reason="member_updated",
    )
    record_team_audit_log(
        db,
        team_id=auth_ctx.team.id,
        category="member",
        action="member.role_updated",
        actor=auth_ctx.user,
        target_type="user",
        target_id=str(target_uuid),
        target_name=target_member.user.username,
        details={
            "previous_role": previous_role,
            "new_role": role,
            "previous_custom_permissions": previous_custom,
            "new_custom_permissions": validated_custom or {},
        },
    )
    db.flush()
    return build_member_summary(target_member, target_member.user)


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
        select(TeamMember)
        .options(joinedload(TeamMember.user))
        .where(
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

    removed_username = target_member.user.username
    removed_role = target_member.role
    db.delete(target_member)
    sync_member_presence_permissions(
        db,
        team_id=auth_ctx.team.id,
        user_id=target_uuid,
        can_view=False,
        can_edit=False,
    )
    emit_access_change_in_tx(
        db,
        team_id=auth_ctx.team.id,
        user_id=target_uuid,
        reason="member_removed",
    )
    record_team_audit_log(
        db,
        team_id=auth_ctx.team.id,
        category="member",
        action="member.removed",
        actor=auth_ctx.user,
        target_type="user",
        target_id=str(target_uuid),
        target_name=removed_username,
        details={
            "role": removed_role,
            "self_leave": is_self,
        },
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
