"""HTTP API route handlers for previewing and accepting team invite links."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.orm import Session

from .auth import (
    SESSION_COOKIE_NAME,
    AuthenticatedContext,
    AuthRateLimitError,
    check_invite_accept_rate_limit,
    check_invite_preview_rate_limit,
    get_client_ip,
    require_authenticated_context,
    resolve_session,
    verify_same_origin_request,
)
from .database import get_db
from .models import AcceptInviteResponse, InvitePreviewResponse, InviteTokenRequest
from .team_common import TeamPermissionError
from .team_invitations import (
    InviteInvalidError,
    accept_team_invitation,
    preview_team_invitation,
)

invite_router = APIRouter(prefix="/api/invites", tags=["invites"])


def _apply_invite_security_headers(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    response.headers["Referrer-Policy"] = "no-referrer"


@invite_router.post("/preview", response_model=InvitePreviewResponse)
def post_preview_invite(
    payload: InviteTokenRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> InvitePreviewResponse:
    """Return minimal invite info via POST body so tokens never appear in logs or query strings."""
    verify_same_origin_request(request)
    _apply_invite_security_headers(response)
    try:
        check_invite_preview_rate_limit(get_client_ip(request))
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc

    raw_cookie = request.cookies.get(SESSION_COOKIE_NAME)
    resolved = resolve_session(db, raw_cookie) if raw_cookie else None
    current_user = resolved[0] if resolved is not None else None
    auth_mode = resolved[1].auth_mode if resolved is not None else None

    try:
        return preview_team_invitation(db, payload.token, current_user, auth_mode)
    except InviteInvalidError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@invite_router.post("/accept", response_model=AcceptInviteResponse)
def post_accept_invite(
    payload: InviteTokenRequest,
    request: Request,
    response: Response,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> AcceptInviteResponse:
    """Explicitly redeem an invite link and add the authenticated user to the team."""
    verify_same_origin_request(request)
    _apply_invite_security_headers(response)
    try:
        check_invite_accept_rate_limit(get_client_ip(request), str(ctx.user.id))
        res = accept_team_invitation(db, payload.token, ctx.user, ctx.session.auth_mode)
        db.commit()
        return res
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except TeamPermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    except InviteInvalidError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
