"""Authentication HTTP endpoints for TickLab."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.orm import Session

from .auth import (
    SESSION_COOKIE_NAME,
    AuthConflictError,
    AuthCredentialsError,
    AuthDisabledError,
    AuthForbiddenError,
    AuthRateLimitError,
    AuthValidationError,
    AuthenticatedContext,
    authenticate_user,
    build_auth_session_response,
    check_delete_account_rate_limit,
    check_login_rate_limit,
    check_register_rate_limit,
    clear_session_cookie,
    delete_user_account,
    get_auth_config,
    get_client_ip,
    get_user_agent,
    is_dev_auth_mode_enabled,
    login_dev_user,
    register_user,
    require_authenticated_context,
    revoke_session_by_token,
    set_session_cookie,
    verify_same_origin_request,
)
from .database import get_db
from .models import (
    AuthConfigResponse,
    AuthSessionResponse,
    DeleteAccountRequest,
    DeleteAccountResponse,
    LoginRequest,
    LogoutResponse,
    RegisterRequest,
)

auth_router = APIRouter(prefix="/api/auth", tags=["auth"])


def _apply_no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


@auth_router.get("/config", response_model=AuthConfigResponse)
def get_auth_config_endpoint(response: Response) -> AuthConfigResponse:
    """Return public authentication capabilities and input constraints."""
    _apply_no_store(response)
    return get_auth_config()


@auth_router.get("/me", response_model=AuthSessionResponse)
def get_current_session(
    response: Response,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
) -> AuthSessionResponse:
    """Return the active authenticated user and session details."""
    _apply_no_store(response)
    return build_auth_session_response(ctx.user, ctx.session)


@auth_router.post(
    "/register",
    response_model=AuthSessionResponse,
    status_code=status.HTTP_201_CREATED,
)
def post_register(
    payload: RegisterRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> AuthSessionResponse:
    """Register a new user account and set an HttpOnly session cookie."""
    verify_same_origin_request(request)
    _apply_no_store(response)
    client_ip = get_client_ip(request)
    try:
        check_register_rate_limit(client_ip)
        revoke_session_by_token(db, request.cookies.get(SESSION_COOKIE_NAME))
        session_resp, raw_token, max_age = register_user(
            db,
            payload.username,
            payload.password,
            payload.display_name,
            ip_address=client_ip,
            user_agent=get_user_agent(request),
        )
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except AuthDisabledError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    except AuthValidationError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except AuthConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

    set_session_cookie(response, request, raw_token, max_age)
    return session_resp


@auth_router.post("/login", response_model=AuthSessionResponse)
def post_login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> AuthSessionResponse:
    """Authenticate an existing account and set an HttpOnly session cookie."""
    verify_same_origin_request(request)
    _apply_no_store(response)
    client_ip = get_client_ip(request)
    try:
        check_login_rate_limit(client_ip, payload.username.lower())
        revoke_session_by_token(db, request.cookies.get(SESSION_COOKIE_NAME))
        session_resp, raw_token, max_age = authenticate_user(
            db,
            payload.username,
            payload.password,
            ip_address=client_ip,
            user_agent=get_user_agent(request),
        )
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except AuthCredentialsError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc

    set_session_cookie(response, request, raw_token, max_age)
    return session_resp


@auth_router.post("/dev-login", response_model=AuthSessionResponse)
def post_dev_login(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> AuthSessionResponse:
    """Sign into the development-only account when ``TICKLAB_DEV_AUTH_MODE=true``.

    Why 404 when disabled: prevents leaking dev-login route presence in production unless
    ``TICKLAB_DEV_AUTH_MODE`` is explicitly enabled.
    """
    if not is_dev_auth_mode_enabled():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")

    verify_same_origin_request(request)
    _apply_no_store(response)
    try:
        revoke_session_by_token(db, request.cookies.get(SESSION_COOKIE_NAME))
        session_resp, raw_token, max_age = login_dev_user(
            db,
            ip_address=get_client_ip(request),
            user_agent=get_user_agent(request),
        )
    except AuthDisabledError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found") from exc

    set_session_cookie(response, request, raw_token, max_age)
    return session_resp


@auth_router.post("/logout", response_model=LogoutResponse)
def post_logout(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
) -> LogoutResponse:
    """Revoke the active session in PostgreSQL and clear the session cookie."""
    verify_same_origin_request(request)
    _apply_no_store(response)
    revoke_session_by_token(db, request.cookies.get(SESSION_COOKIE_NAME))
    clear_session_cookie(response, request)
    return LogoutResponse(ok=True)


@auth_router.post("/delete-account", response_model=DeleteAccountResponse)
def post_delete_account(
    payload: DeleteAccountRequest,
    request: Request,
    response: Response,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> DeleteAccountResponse:
    """Verify current password and physically delete the authenticated user account."""
    _apply_no_store(response)
    client_ip = get_client_ip(request)
    try:
        check_delete_account_rate_limit(client_ip, str(ctx.user.id))
        result = delete_user_account(db, ctx, payload.password)
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except AuthForbiddenError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    except AuthCredentialsError as exc:
        status_code = (
            status.HTTP_401_UNAUTHORIZED
            if str(exc) == "Authentication required."
            else status.HTTP_403_FORBIDDEN
        )
        raise HTTPException(status_code=status_code, detail=str(exc)) from exc
    except AuthConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc

    clear_session_cookie(response, request)
    return result
