"""Domain service for shareable, encrypted-for-copy team invite links."""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from urllib.parse import urlparse

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.orm import Session

from .auth import is_invite_links_enabled
from .authorization import AuthorizedTeamContext
from .database import Team, TeamInvitation, TeamMember, User, session_scope
from .invite_crypto import (
    InviteTokenDecryptError,
    decrypt_invite_token,
    encrypt_invite_token,
)
from .models import (
    INVITE_TOKEN_MAX_LENGTH,
    INVITE_TOKEN_MIN_LENGTH,
    AcceptInviteResponse,
    CreateTeamInviteResponse,
    InviteExpiryPreset,
    InviteLinkResponse,
    InvitePreviewResponse,
    InviteRole,
    InviteStatus,
    TeamInviteSummary,
    TeamRole,
)
from .realtime import emit_access_change_in_tx
from .team_activity import record_team_audit_log
from .team_bans import is_user_banned_from_team
from .team_common import (
    TeamConflictError,
    TeamNotFoundError,
    TeamPermissionError,
    TeamValidationError,
    as_utc_iso,
)
from .team_members import _enforce_assignable_permissions

logger = logging.getLogger(__name__)

MAX_ACTIVE_INVITES_PER_TEAM = 25
INVITE_TOKEN_BYTES = 32
DEFAULT_INVITE_RETENTION_DAYS = 30
MIN_INVITE_RETENTION_DAYS = 1
MAX_INVITE_RETENTION_DAYS = 365
INVITE_FRAGMENT_PATH_PREFIX = "/invites#"
INVITE_GENERIC_INVALID_MESSAGE = "Invite link is invalid or no longer available."

_TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9_-]+$")
_EXPIRY_PRESET_DELTAS: dict[InviteExpiryPreset, timedelta | None] = {
    "1h": timedelta(hours=1),
    "24h": timedelta(hours=24),
    "7d": timedelta(days=7),
    "30d": timedelta(days=30),
    "never": None,
}


class InviteInvalidError(LookupError):
    """Raised with a uniform message when an invite cannot be previewed or redeemed."""

    def __init__(self) -> None:
        super().__init__(INVITE_GENERIC_INVALID_MESSAGE)


def get_invite_retention_days() -> int:
    """Return how many days expired/revoked/exhausted invites remain before auto-sweep."""
    raw = os.getenv("ROVON_INVITE_RETENTION_DAYS")
    if raw is None or not raw.strip():
        return DEFAULT_INVITE_RETENTION_DAYS
    try:
        parsed = int(raw.strip())
    except ValueError:
        return DEFAULT_INVITE_RETENTION_DAYS
    return max(MIN_INVITE_RETENTION_DAYS, min(MAX_INVITE_RETENTION_DAYS, parsed))


def get_validated_public_base_url() -> str | None:
    """Return validated ``ROVON_PUBLIC_BASE_URL`` origin, never reading request ``Host`` headers."""
    raw = os.getenv("ROVON_PUBLIC_BASE_URL", "").strip()
    if not raw:
        return None
    parsed = urlparse(raw)
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or parsed.params
        or parsed.path not in ("", "/")
    ):
        logger.warning(
            "Ignoring invalid ROVON_PUBLIC_BASE_URL value (must be an http/https origin without path, query, fragment, or credentials)."
        )
        return None
    return f"{parsed.scheme}://{parsed.netloc}"


def generate_invite_token() -> str:
    """Generate a 256-bit cryptographically random URL-safe invite token."""
    return secrets.token_urlsafe(INVITE_TOKEN_BYTES)


def hash_invite_token(raw_token: str) -> str:
    """Hash a raw invite token with SHA-256 for indexed DB lookup."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def is_invite_token_well_formed(raw_token: str) -> bool:
    """Validate invite token length and URL-safe base64 alphabet before querying the DB."""
    if not isinstance(raw_token, str):
        return False
    length = len(raw_token)
    if length < INVITE_TOKEN_MIN_LENGTH or length > INVITE_TOKEN_MAX_LENGTH:
        return False
    return _TOKEN_PATTERN.fullmatch(raw_token) is not None


def _build_invite_path(raw_token: str) -> str:
    return f"{INVITE_FRAGMENT_PATH_PREFIX}{raw_token}"


def _build_invite_url(invite_path: str) -> str | None:
    base_url = get_validated_public_base_url()
    if base_url is None:
        return None
    return f"{base_url}{invite_path}"


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def compute_invite_status(invite: TeamInvitation, now: datetime) -> InviteStatus:
    """Derive current invite status from revocation, expiry, and usage counters."""
    if invite.revoked_at is not None:
        return "revoked"
    expires_at = _ensure_utc(invite.expires_at)
    if expires_at is not None and expires_at <= now:
        return "expired"
    if invite.max_uses is not None and invite.use_count >= invite.max_uses:
        return "exhausted"
    return "active"


INVITE_CREATOR_ROLES = frozenset({"owner", "admin"})


def _can_manage_invite_secrets(auth_ctx: AuthorizedTeamContext) -> bool:
    """Only team owners and admins may mint or decrypt shareable invite links."""
    return auth_ctx.member.role in INVITE_CREATOR_ROLES


def _invite_links_allowed_for_team(team: Team) -> bool:
    return is_invite_links_enabled() and bool(team.allow_invite_links)


def _build_invite_summary(
    invite: TeamInvitation,
    team: Team,
    now: datetime,
    *,
    allow_copy: bool = True,
) -> TeamInviteSummary:
    status_val = compute_invite_status(invite, now)
    can_copy = (
        allow_copy
        and status_val == "active"
        and bool(invite.token_encrypted)
        and _invite_links_allowed_for_team(team)
    )
    role_val: InviteRole = "editor" if invite.role == "editor" else "viewer"
    return TeamInviteSummary(
        id=str(invite.id),
        team_id=str(invite.team_id),
        role=role_val,
        label=invite.label,
        token_hint=invite.token_hint,
        max_uses=invite.max_uses,
        use_count=int(invite.use_count),
        status=status_val,
        can_copy=can_copy,
        expires_at=as_utc_iso(invite.expires_at) if invite.expires_at is not None else None,
        last_used_at=as_utc_iso(invite.last_used_at) if invite.last_used_at is not None else None,
        revoked_at=as_utc_iso(invite.revoked_at) if invite.revoked_at is not None else None,
        created_by_username=invite.created_by_username,
        created_at=as_utc_iso(invite.created_at),
    )


def _count_active_invites(db: Session, team_id: uuid.UUID, now: datetime) -> int:
    rows = db.scalars(
        select(TeamInvitation).where(
            TeamInvitation.team_id == team_id,
            TeamInvitation.revoked_at.is_(None),
            or_(TeamInvitation.expires_at.is_(None), TeamInvitation.expires_at > now),
        )
    ).all()
    return sum(
        1
        for row in rows
        if row.max_uses is None or row.use_count < row.max_uses
    )


def _find_invite_by_token(
    db: Session,
    raw_token: str,
    *,
    for_update: bool = False,
) -> tuple[TeamInvitation, Team] | None:
    if not is_invite_token_well_formed(raw_token):
        # Compute a dummy digest to avoid skipping work on malformed tokens.
        hash_invite_token("0" * INVITE_TOKEN_MIN_LENGTH)
        return None

    candidate_hash = hash_invite_token(raw_token)
    stmt = (
        select(TeamInvitation, Team)
        .join(Team, Team.id == TeamInvitation.team_id)
        .where(TeamInvitation.token_hash == candidate_hash)
    )
    if for_update:
        stmt = stmt.with_for_update(of=TeamInvitation)
    row = db.execute(stmt).first()
    if row is None:
        return None
    invite, team = row
    if not hmac.compare_digest(invite.token_hash, candidate_hash):
        return None
    return invite, team


def list_team_invitations(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    *,
    include_inactive: bool = True,
) -> list[TeamInviteSummary]:
    """Return invite link summaries for ``auth_ctx.team`` without exposing tokens or hashes."""
    now = datetime.now(UTC)
    rows = db.scalars(
        select(TeamInvitation)
        .where(TeamInvitation.team_id == auth_ctx.team.id)
        .order_by(TeamInvitation.created_at.desc(), TeamInvitation.id.desc())
    ).all()
    allow_copy = _can_manage_invite_secrets(auth_ctx)
    summaries = [
        _build_invite_summary(row, auth_ctx.team, now, allow_copy=allow_copy)
        for row in rows
    ]
    if include_inactive:
        return summaries
    return [item for item in summaries if item.status == "active"]


def create_team_invitation(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    *,
    role: InviteRole,
    expires_in: InviteExpiryPreset,
    max_uses: int | None,
    label: str | None,
) -> CreateTeamInviteResponse:
    """Create a low-privilege invite link for ``auth_ctx.team`` with encrypted copy storage."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Cannot create invite links for a Personal team.")
    if not _can_manage_invite_secrets(auth_ctx):
        raise TeamPermissionError("Only team owners and admins can create invite links.")
    if not is_invite_links_enabled():
        raise TeamPermissionError("Invite links are disabled server-wide (username-only mode).")
    if not auth_ctx.team.allow_invite_links:
        raise TeamPermissionError(
            "Invite links are disabled for this team (username-only mode)."
        )

    _enforce_assignable_permissions(auth_ctx, role, None)

    now = datetime.now(UTC)
    # Lock the team row to serialize concurrent creations against the active invite cap.
    locked_team = db.scalar(
        select(Team).where(Team.id == auth_ctx.team.id).with_for_update()
    )
    if locked_team is None:
        raise TeamNotFoundError("Team not found.")
    if _count_active_invites(db, locked_team.id, now) >= MAX_ACTIVE_INVITES_PER_TEAM:
        raise TeamConflictError(
            f"Maximum of {MAX_ACTIVE_INVITES_PER_TEAM} active invite links reached. Revoke an unused link first."
        )

    delta = _EXPIRY_PRESET_DELTAS[expires_in]
    expires_at = (now + delta) if delta is not None else None
    invite_id = uuid.uuid4()
    raw_token = generate_invite_token()
    token_hash = hash_invite_token(raw_token)
    token_encrypted = encrypt_invite_token(
        raw_token,
        team_id=locked_team.id,
        invite_id=invite_id,
    )
    token_hint = raw_token[-4:]

    invite = TeamInvitation(
        id=invite_id,
        team_id=locked_team.id,
        token_hash=token_hash,
        token_encrypted=token_encrypted,
        token_hint=token_hint,
        label=label,
        role=role,
        max_uses=max_uses,
        use_count=0,
        expires_at=expires_at,
        created_by=auth_ctx.user.id,
        created_by_username=auth_ctx.user.username,
        created_at=now,
    )
    db.add(invite)
    record_team_audit_log(
        db,
        team_id=locked_team.id,
        category="member",
        action="invite.created",
        actor=auth_ctx.user,
        target_type="invite",
        target_id=str(invite_id),
        target_name=label or f"invite ••••{token_hint}",
        details={
            "invite_id": str(invite_id),
            "role": role,
            "label": label,
            "max_uses": max_uses,
            "expires_at": as_utc_iso(expires_at) if expires_at is not None else None,
        },
        created_at=now,
    )
    db.flush()

    invite_path = _build_invite_path(raw_token)
    return CreateTeamInviteResponse(
        invite=_build_invite_summary(invite, locked_team, now),
        token=raw_token,
        invite_path=invite_path,
        invite_url=_build_invite_url(invite_path),
    )


def get_team_invitation_link(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    invite_id: str,
) -> InviteLinkResponse:
    """Decrypt and return an active invite link on demand for authorized team managers."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Personal teams do not have invite links.")
    if not _can_manage_invite_secrets(auth_ctx):
        raise TeamPermissionError("Only team owners and admins can copy invite links.")
    if not is_invite_links_enabled():
        raise TeamPermissionError("Invite links are disabled server-wide (username-only mode).")
    if not auth_ctx.team.allow_invite_links:
        raise TeamPermissionError(
            "Invite links are disabled for this team (username-only mode)."
        )

    try:
        invite_uuid = uuid.UUID(invite_id)
    except (ValueError, AttributeError) as exc:
        raise TeamNotFoundError("Invite link not found.") from exc

    invite = db.scalar(
        select(TeamInvitation).where(
            TeamInvitation.id == invite_uuid,
            TeamInvitation.team_id == auth_ctx.team.id,
        )
    )
    if invite is None:
        raise TeamNotFoundError("Invite link not found.")

    now = datetime.now(UTC)
    if compute_invite_status(invite, now) != "active":
        raise TeamConflictError("This invite link is no longer active.")
    if not invite.token_encrypted:
        raise TeamConflictError(
            "This invite link cannot be copied. Revoke it and create a new invite link."
        )

    try:
        raw_token = decrypt_invite_token(
            invite.token_encrypted,
            team_id=invite.team_id,
            invite_id=invite.id,
        )
    except InviteTokenDecryptError as exc:
        raise TeamConflictError(str(exc)) from exc

    invite_path = _build_invite_path(raw_token)
    return InviteLinkResponse(
        invite_id=str(invite.id),
        token=raw_token,
        invite_path=invite_path,
        invite_url=_build_invite_url(invite_path),
    )


def revoke_team_invitation(
    db: Session,
    auth_ctx: AuthorizedTeamContext,
    invite_id: str,
) -> TeamInviteSummary:
    """Revoke an invite link belonging to ``auth_ctx.team`` and record an audit entry."""
    if auth_ctx.team.is_personal:
        raise TeamValidationError("Personal teams do not have invite links.")

    try:
        invite_uuid = uuid.UUID(invite_id)
    except (ValueError, AttributeError) as exc:
        raise TeamNotFoundError("Invite link not found.") from exc

    invite = db.scalar(
        select(TeamInvitation)
        .where(
            TeamInvitation.id == invite_uuid,
            TeamInvitation.team_id == auth_ctx.team.id,
        )
        .with_for_update()
    )
    if invite is None:
        raise TeamNotFoundError("Invite link not found.")
    if invite.revoked_at is not None:
        raise TeamConflictError("This invite link has already been revoked.")

    now = datetime.now(UTC)
    invite.revoked_at = now
    invite.revoked_by = auth_ctx.user.id
    # Clear encrypted copy envelope on revocation so revoked secrets are not retained.
    invite.token_encrypted = None
    record_team_audit_log(
        db,
        team_id=auth_ctx.team.id,
        category="member",
        action="invite.revoked",
        actor=auth_ctx.user,
        target_type="invite",
        target_id=str(invite.id),
        target_name=invite.label or f"invite ••••{invite.token_hint}",
        details={
            "invite_id": str(invite.id),
            "role": invite.role,
            "label": invite.label,
            "use_count": int(invite.use_count),
            "max_uses": invite.max_uses,
        },
        created_at=now,
    )
    db.flush()
    return _build_invite_summary(
        invite,
        auth_ctx.team,
        now,
        allow_copy=_can_manage_invite_secrets(auth_ctx),
    )


def preview_team_invitation(
    db: Session,
    raw_token: str,
    current_user: User | None,
    auth_mode: str | None,
) -> InvitePreviewResponse:
    """Return minimal invite details, collapsing all invalid/banned/disabled states to 404."""
    if not is_invite_links_enabled():
        raise InviteInvalidError()

    found = _find_invite_by_token(db, raw_token, for_update=False)
    if found is None:
        raise InviteInvalidError()

    invite, team = found
    now = datetime.now(UTC)
    if team.is_personal or not team.allow_invite_links:
        raise InviteInvalidError()
    if compute_invite_status(invite, now) != "active":
        raise InviteInvalidError()

    already_member = False
    is_dev = False
    if current_user is not None:
        if is_user_banned_from_team(db, team.id, current_user.id):
            raise InviteInvalidError()
        already_member = (
            db.scalar(
                select(TeamMember.user_id).where(
                    TeamMember.team_id == team.id,
                    TeamMember.user_id == current_user.id,
                )
            )
            is not None
        )
        is_dev = bool(current_user.is_dev_account or auth_mode == "dev")

    role_val: InviteRole = "editor" if invite.role == "editor" else "viewer"
    return InvitePreviewResponse(
        team_name=team.name,
        # Expose team_id only when the authenticated caller is already a member.
        team_id=str(team.id) if already_member else None,
        role=role_val,
        expires_at=as_utc_iso(invite.expires_at) if invite.expires_at is not None else None,
        authenticated=current_user is not None,
        already_member=already_member,
        is_dev_account=is_dev,
    )


def accept_team_invitation(
    db: Session,
    raw_token: str,
    current_user: User,
    auth_mode: str,
) -> AcceptInviteResponse:
    """Atomically redeem an invite link via ``FOR UPDATE`` row lock and add ``current_user``."""
    # Reject dev accounts before token lookup so dev sessions cannot probe invite validity.
    if current_user.is_dev_account or auth_mode == "dev":
        raise TeamPermissionError("Development guest accounts cannot join teams via invite links.")
    if not is_invite_links_enabled():
        raise InviteInvalidError()

    found = _find_invite_by_token(db, raw_token, for_update=False)
    if found is None:
        raise InviteInvalidError()

    invite_ref, team_ref = found
    invite_id = invite_ref.id
    team_id = team_ref.id
    # Lock Team row BEFORE TeamInvitation row (same lock order as create_team_invitation,
    # ban_team_user, add_team_member, and update_team) to prevent deadlocks and TOCTOU races.
    # Why populate_existing=True: refresh SQLAlchemy's identity map with the latest committed
    # row values visible after acquiring the PostgreSQL FOR UPDATE lock.
    team = db.scalar(
        select(Team)
        .where(Team.id == team_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if team is None:
        raise InviteInvalidError()
    invite = db.scalar(
        select(TeamInvitation)
        .where(TeamInvitation.id == invite_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if invite is None:
        raise InviteInvalidError()

    now = datetime.now(UTC)
    if team.is_personal or not team.allow_invite_links:
        raise InviteInvalidError()
    if compute_invite_status(invite, now) != "active":
        raise InviteInvalidError()
    if is_user_banned_from_team(db, team.id, current_user.id):
        raise InviteInvalidError()

    role_val: InviteRole = "editor" if invite.role == "editor" else "viewer"
    existing_member = db.scalar(
        select(TeamMember).where(
            TeamMember.team_id == team.id,
            TeamMember.user_id == current_user.id,
        )
    )
    if existing_member is not None:
        existing_role: TeamRole = (
            existing_member.role
            if existing_member.role in ("owner", "admin", "editor", "viewer", "custom")
            else role_val
        )  # type: ignore[assignment]
        return AcceptInviteResponse(
            ok=True,
            team_id=str(team.id),
            team_name=team.name,
            role=existing_role,
            already_member=True,
        )

    member = TeamMember(
        team_id=team.id,
        user_id=current_user.id,
        role=role_val,
        permissions_json=None,
        joined_at=now,
    )
    db.add(member)
    invite.use_count = int(invite.use_count) + 1
    invite.last_used_at = now
    record_team_audit_log(
        db,
        team_id=team.id,
        category="member",
        action="invite.accepted",
        actor=current_user,
        target_type="invite",
        target_id=str(invite.id),
        target_name=invite.label or f"invite ••••{invite.token_hint}",
        details={
            "invite_id": str(invite.id),
            "role": role_val,
            "label": invite.label,
            "use_count": int(invite.use_count),
            "max_uses": invite.max_uses,
            "joined_user_id": str(current_user.id),
            "joined_username": current_user.username,
        },
        created_at=now,
    )
    emit_access_change_in_tx(
        db,
        team_id=team.id,
        user_id=current_user.id,
        reason="member_added",
    )
    db.flush()
    return AcceptInviteResponse(
        ok=True,
        team_id=str(team.id),
        team_name=team.name,
        role=role_val,
        already_member=False,
    )


def sweep_expired_team_invitations(
    db: Session | None = None,
    *,
    now: datetime | None = None,
    retention_days: int | None = None,
) -> int:
    """Delete revoked, expired, or exhausted invites older than the retention window.

    Active unlimited links and audit logs in ``team_audit_logs`` are never deleted.
    """
    current = _ensure_utc(now) or datetime.now(UTC)
    days = get_invite_retention_days() if retention_days is None else max(1, retention_days)
    cutoff = current - timedelta(days=days)

    stmt = delete(TeamInvitation).where(
        or_(
            and_(TeamInvitation.revoked_at.is_not(None), TeamInvitation.revoked_at < cutoff),
            and_(TeamInvitation.expires_at.is_not(None), TeamInvitation.expires_at < cutoff),
            and_(
                TeamInvitation.max_uses.is_not(None),
                TeamInvitation.use_count >= TeamInvitation.max_uses,
                func.coalesce(TeamInvitation.last_used_at, TeamInvitation.created_at) < cutoff,
            ),
        )
    )

    if db is not None:
        result = db.execute(stmt)
        db.flush()
        return int(result.rowcount or 0)

    with session_scope() as session:
        result = session.execute(stmt)
        return int(result.rowcount or 0)
