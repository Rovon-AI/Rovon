"""HTTP API route handlers for Rovon team workspaces and membership management."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy.orm import Session

from .auth import (
    AuthRateLimitError,
    check_invite_create_rate_limit,
    check_invite_link_rate_limit,
    check_team_ban_rate_limit,
    require_authenticated_user,
    verify_same_origin_request,
)
from .authorization import AuthorizedTeamContext, require_team_permission
from .database import User, get_db
from .models import (
    AddTeamMemberRequest,
    CreateTeamBanRequest,
    CreateTeamInviteRequest,
    CreateTeamInviteResponse,
    CreateTeamRequest,
    DeleteTeamResponse,
    InviteLinkResponse,
    RemoveTeamBanResponse,
    RemoveTeamMemberResponse,
    RevokeTeamInviteResponse,
    TeamActivityResponse,
    TeamAuditCategory,
    TeamBanSummary,
    TeamDetailResponse,
    TeamInviteSummary,
    TeamMemberSummary,
    TeamRecentEditsResponse,
    TeamSummary,
    TransferOwnershipRequest,
    UpdateTeamMemberRequest,
    UpdateTeamRequest,
)
from .team_activity import list_recent_episode_edits, list_team_activity
from .team_bans import ban_team_user, list_team_bans, unban_team_user
from .team_invitations import (
    create_team_invitation,
    get_team_invitation_link,
    list_team_invitations,
    revoke_team_invitation,
)
from .teams import (
    TeamConflictError,
    TeamNotFoundError,
    TeamPermissionError,
    TeamValidationError,
    add_team_member,
    create_team,
    delete_team,
    get_team_detail,
    list_user_teams,
    remove_team_member,
    transfer_team_ownership,
    update_team,
    update_team_member,
)

team_router = APIRouter(
    prefix="/api/teams",
    tags=["teams"],
    dependencies=[Depends(require_authenticated_user)],
)


def _raise_team_http_error(exc: Exception) -> None:
    if isinstance(exc, AuthRateLimitError):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    if isinstance(exc, TeamNotFoundError):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    if isinstance(exc, TeamPermissionError):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    if isinstance(exc, TeamConflictError):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    if isinstance(exc, TeamValidationError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    raise exc


@team_router.get("", response_model=list[TeamSummary])
def get_teams(
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> list[TeamSummary]:
    """List all team workspaces the authenticated user belongs to."""
    return list_user_teams(db, current_user)


@team_router.post("", response_model=TeamSummary, status_code=status.HTTP_201_CREATED)
def post_create_team(
    payload: CreateTeamRequest,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> TeamSummary:
    """Create a new shared team workspace owned by the authenticated user."""
    res = create_team(db, current_user, payload.name)
    db.commit()
    return res


@team_router.get("/{team_id}", response_model=TeamDetailResponse)
def get_team(
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_view")),
    db: Session = Depends(get_db),
) -> TeamDetailResponse:
    """Fetch team workspace metadata and member roster."""
    return get_team_detail(db, auth_ctx)


@team_router.get("/{team_id}/activity", response_model=TeamActivityResponse)
def get_team_activity(
    category: TeamAuditCategory | None = Query(default=None),
    q: str | None = Query(default=None),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_view")),
    db: Session = Depends(get_db),
) -> TeamActivityResponse:
    """Fetch paginated audit activity logs for a team workspace."""
    return list_team_activity(
        db,
        auth_ctx,
        category=category,
        query=q,
        offset=offset,
        limit=limit,
    )


@team_router.get("/{team_id}/recent-edits", response_model=TeamRecentEditsResponse)
def get_team_recent_edits(
    limit: int = Query(default=5, ge=1, le=20),
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_view")),
    db: Session = Depends(get_db),
) -> TeamRecentEditsResponse:
    """Fetch the most recently edited curated episodes across a team workspace."""
    return list_recent_episode_edits(db, auth_ctx, limit=limit)


@team_router.patch("/{team_id}", response_model=TeamSummary)
def patch_team(
    payload: UpdateTeamRequest,
    request: Request,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_team")),
    db: Session = Depends(get_db),
) -> TeamSummary:
    """Update a team workspace name and/or invite-link policy (owner only)."""
    verify_same_origin_request(request)
    try:
        res = update_team(
            db,
            auth_ctx,
            payload.name,
            allow_invite_links=payload.allow_invite_links,
        )
        db.commit()
        return res
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@team_router.delete("/{team_id}", response_model=DeleteTeamResponse)
def delete_team_endpoint(
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_team")),
    db: Session = Depends(get_db),
) -> DeleteTeamResponse:
    """Delete an empty user-created team workspace (owner only)."""
    try:
        deleted_id = delete_team(db, auth_ctx)
        resp = DeleteTeamResponse(ok=True, deleted_team_id=deleted_id)
        db.commit()
        return resp
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@team_router.post(
    "/{team_id}/members",
    response_model=TeamMemberSummary,
    status_code=status.HTTP_201_CREATED,
)
def post_add_team_member(
    payload: AddTeamMemberRequest,
    request: Request,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> TeamMemberSummary:
    """Add an existing user to a team by username with a role and optional custom flags."""
    verify_same_origin_request(request)
    try:
        res = add_team_member(
            db,
            auth_ctx,
            payload.username,
            payload.role,
            payload.custom_permissions,
        )
        db.commit()
        return res
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@team_router.patch("/{team_id}/members/{user_id}", response_model=TeamMemberSummary)
def patch_update_team_member(
    user_id: str,
    payload: UpdateTeamMemberRequest,
    request: Request,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> TeamMemberSummary:
    """Update a team member's role and/or partial permission overrides."""
    verify_same_origin_request(request)
    try:
        res = update_team_member(
            db,
            auth_ctx,
            user_id,
            payload.role,
            payload.custom_permissions,
        )
        db.commit()
        return res
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@team_router.delete("/{team_id}/members/{user_id}", response_model=RemoveTeamMemberResponse)
def delete_remove_team_member(
    user_id: str,
    request: Request,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_view")),
    db: Session = Depends(get_db),
) -> RemoveTeamMemberResponse:
    """Remove a member (requires ``can_manage_members``) or leave the team voluntarily."""
    verify_same_origin_request(request)
    try:
        remove_team_member(db, auth_ctx, user_id)
        resp = RemoveTeamMemberResponse(ok=True, team_id=str(auth_ctx.team.id), user_id=user_id)
        db.commit()
        return resp
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@team_router.post("/{team_id}/transfer-ownership", response_model=TeamDetailResponse)
def post_transfer_ownership(
    payload: TransferOwnershipRequest,
    request: Request,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_team")),
    db: Session = Depends(get_db),
) -> TeamDetailResponse:
    """Transfer team ownership to another existing team member (owner only)."""
    verify_same_origin_request(request)
    try:
        res = transfer_team_ownership(db, auth_ctx, payload.target_user_id)
        db.commit()
        return res
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@team_router.get("/{team_id}/bans", response_model=list[TeamBanSummary])
def get_team_bans(
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> list[TeamBanSummary]:
    """List blacklisted users for a team workspace."""
    return list_team_bans(db, auth_ctx)


@team_router.post(
    "/{team_id}/bans",
    response_model=TeamBanSummary,
    status_code=status.HTTP_201_CREATED,
)
def post_ban_team_user(
    payload: CreateTeamBanRequest,
    request: Request,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> TeamBanSummary:
    """Ban a user from a team, kicking them immediately if they are a member."""
    verify_same_origin_request(request)
    try:
        check_team_ban_rate_limit(str(auth_ctx.team.id), str(auth_ctx.user.id))
        res = ban_team_user(
            db,
            auth_ctx,
            user_id=payload.user_id,
            username=payload.username,
            reason=payload.reason,
        )
        db.commit()
        return res
    except (
        AuthRateLimitError,
        TeamNotFoundError,
        TeamPermissionError,
        TeamConflictError,
        TeamValidationError,
    ) as exc:
        _raise_team_http_error(exc)


@team_router.delete("/{team_id}/bans/{user_id}", response_model=RemoveTeamBanResponse)
def delete_unban_team_user(
    user_id: str,
    request: Request,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> RemoveTeamBanResponse:
    """Remove a user from a team's blacklist."""
    verify_same_origin_request(request)
    try:
        unban_team_user(db, auth_ctx, user_id)
        resp = RemoveTeamBanResponse(ok=True, team_id=str(auth_ctx.team.id), user_id=user_id)
        db.commit()
        return resp
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


def _apply_invite_no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    response.headers["Referrer-Policy"] = "no-referrer"


@team_router.get("/{team_id}/invites", response_model=list[TeamInviteSummary])
def get_team_invites(
    response: Response,
    include_inactive: bool = Query(default=True),
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> list[TeamInviteSummary]:
    """List invite link metadata for a team without exposing tokens, hashes, or ciphertext."""
    _apply_invite_no_store(response)
    return list_team_invitations(db, auth_ctx, include_inactive=include_inactive)


@team_router.post(
    "/{team_id}/invites",
    response_model=CreateTeamInviteResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_create_team_invite(
    payload: CreateTeamInviteRequest,
    request: Request,
    response: Response,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> CreateTeamInviteResponse:
    """Create a low-privilege invite link for a shared team workspace."""
    verify_same_origin_request(request)
    _apply_invite_no_store(response)
    try:
        check_invite_create_rate_limit(str(auth_ctx.team.id), str(auth_ctx.user.id))
        res = create_team_invitation(
            db,
            auth_ctx,
            role=payload.role,
            expires_in=payload.expires_in,
            max_uses=payload.max_uses,
            label=payload.label,
        )
        db.commit()
        return res
    except (
        AuthRateLimitError,
        TeamNotFoundError,
        TeamPermissionError,
        TeamConflictError,
        TeamValidationError,
    ) as exc:
        _raise_team_http_error(exc)


@team_router.post("/{team_id}/invites/{invite_id}/link", response_model=InviteLinkResponse)
def post_reveal_team_invite_link(
    invite_id: str,
    request: Request,
    response: Response,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> InviteLinkResponse:
    """Decrypt and return an active invite link on demand for copying."""
    verify_same_origin_request(request)
    _apply_invite_no_store(response)
    try:
        check_invite_link_rate_limit(str(auth_ctx.team.id), str(auth_ctx.user.id))
        return get_team_invitation_link(db, auth_ctx, invite_id)
    except (
        AuthRateLimitError,
        TeamNotFoundError,
        TeamPermissionError,
        TeamConflictError,
        TeamValidationError,
    ) as exc:
        _raise_team_http_error(exc)


@team_router.delete("/{team_id}/invites/{invite_id}", response_model=RevokeTeamInviteResponse)
def delete_revoke_team_invite(
    invite_id: str,
    request: Request,
    response: Response,
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_manage_members")),
    db: Session = Depends(get_db),
) -> RevokeTeamInviteResponse:
    """Revoke an existing team invite link."""
    verify_same_origin_request(request)
    _apply_invite_no_store(response)
    try:
        summary = revoke_team_invitation(db, auth_ctx, invite_id)
        db.commit()
        return RevokeTeamInviteResponse(ok=True, invite=summary)
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)
