"""Authentication HTTP endpoints for Rovon."""

from __future__ import annotations

from typing import NoReturn

from fastapi import APIRouter, Depends, File, HTTPException, Request, Response, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy.orm import Session

from .auth import (
    SESSION_COOKIE_NAME,
    AuthConflictError,
    AuthCredentialsError,
    AuthDisabledError,
    AuthenticatedContext,
    AuthForbiddenError,
    AuthRateLimitError,
    AuthValidationError,
    authenticate_user,
    build_auth_session_response,
    change_password,
    change_username,
    check_change_password_rate_limit,
    check_change_username_rate_limit,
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
    ChangePasswordRequest,
    ChangePasswordResponse,
    ChangeUsernameRequest,
    DeleteAccountRequest,
    DeleteAccountResponse,
    LoginRequest,
    LogoutResponse,
    RegisterRequest,
    UpdateProfileRequest,
)
from .profile import (
    AVATAR_MAX_UPLOAD_BYTES,
    AVATAR_UPLOAD_READ_CHUNK_BYTES,
    AvatarPayloadTooLargeError,
    ProfileValidationError,
    check_avatar_upload_rate_limit,
    check_profile_update_rate_limit,
    delete_user_avatar,
    get_authorized_user_avatar,
    sanitize_and_encode_avatar,
    update_user_profile,
    upsert_user_avatar,
)

auth_router = APIRouter(prefix="/api/auth", tags=["auth"])
user_router = APIRouter(prefix="/api/users", tags=["users"])


def _apply_no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


def _raise_credential_http_error(exc: Exception) -> NoReturn:
    if isinstance(exc, AuthRateLimitError):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    if isinstance(exc, AuthForbiddenError):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    if isinstance(exc, AuthCredentialsError):
        status_code = (
            status.HTTP_401_UNAUTHORIZED
            if str(exc) == "Authentication required."
            else status.HTTP_403_FORBIDDEN
        )
        raise HTTPException(status_code=status_code, detail=str(exc)) from exc
    if isinstance(exc, AuthValidationError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    if isinstance(exc, AuthConflictError):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    raise exc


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
    """Sign into the development-only account when ``ROVON_DEV_AUTH_MODE=true``.

    Why 404 when disabled: prevents leaking dev-login route presence in production unless
    ``ROVON_DEV_AUTH_MODE`` is explicitly enabled.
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
    except (
        AuthRateLimitError,
        AuthForbiddenError,
        AuthCredentialsError,
        AuthConflictError,
    ) as exc:
        _raise_credential_http_error(exc)

    clear_session_cookie(response, request)
    return result


@auth_router.patch("/username", response_model=AuthSessionResponse)
def patch_username(
    payload: ChangeUsernameRequest,
    request: Request,
    response: Response,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> AuthSessionResponse:
    """Verify current password and update the authenticated user's login username."""
    _apply_no_store(response)
    client_ip = get_client_ip(request)
    try:
        check_change_username_rate_limit(client_ip, str(ctx.user.id))
        return change_username(db, ctx, payload.username, payload.current_password)
    except (
        AuthRateLimitError,
        AuthForbiddenError,
        AuthCredentialsError,
        AuthValidationError,
        AuthConflictError,
    ) as exc:
        _raise_credential_http_error(exc)


@auth_router.put("/password", response_model=ChangePasswordResponse)
def put_password(
    payload: ChangePasswordRequest,
    request: Request,
    response: Response,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> ChangePasswordResponse:
    """Verify current password, rotate the active session cookie, and revoke sibling sessions."""
    _apply_no_store(response)
    client_ip = get_client_ip(request)
    try:
        check_change_password_rate_limit(client_ip, str(ctx.user.id))
        result, raw_token, max_age = change_password(
            db,
            ctx,
            payload.current_password,
            payload.new_password,
            ip_address=client_ip,
            user_agent=get_user_agent(request),
        )
    except (
        AuthRateLimitError,
        AuthForbiddenError,
        AuthCredentialsError,
        AuthValidationError,
    ) as exc:
        _raise_credential_http_error(exc)

    set_session_cookie(response, request, raw_token, max_age)
    return result


@auth_router.patch("/profile", response_model=AuthSessionResponse)
def patch_profile(
    payload: UpdateProfileRequest,
    response: Response,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> AuthSessionResponse:
    """Update display name, optional email, and email team-visibility for the authenticated user."""
    _apply_no_store(response)
    try:
        check_profile_update_rate_limit(str(ctx.user.id))
        updated_user = update_user_profile(db, ctx.user.id, payload)
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except AuthCredentialsError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc

    return build_auth_session_response(updated_user, ctx.session)


@auth_router.put("/profile/avatar", response_model=AuthSessionResponse)
async def put_profile_avatar(
    response: Response,
    file: UploadFile = File(...),
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> AuthSessionResponse:
    """Validate, EXIF-strip, re-encode to WebP, and store the authenticated user's avatar."""
    _apply_no_store(response)
    try:
        check_avatar_upload_rate_limit(str(ctx.user.id))
        chunks: list[bytes] = []
        total_bytes = 0
        while True:
            chunk = await file.read(AVATAR_UPLOAD_READ_CHUNK_BYTES)
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > AVATAR_MAX_UPLOAD_BYTES:
                raise AvatarPayloadTooLargeError("Avatar image must be 5 MB or smaller.")
            chunks.append(chunk)
        raw_bytes = b"".join(chunks)

        webp_bytes, sha256_etag = await run_in_threadpool(sanitize_and_encode_avatar, raw_bytes)
        updated_user = upsert_user_avatar(db, ctx.user.id, webp_bytes, sha256_etag)
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except AvatarPayloadTooLargeError as exc:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=str(exc),
        ) from exc
    except ProfileValidationError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except AuthCredentialsError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc
    finally:
        await file.close()

    return build_auth_session_response(updated_user, ctx.session)


@auth_router.delete("/profile/avatar", response_model=AuthSessionResponse)
def delete_profile_avatar_endpoint(
    response: Response,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> AuthSessionResponse:
    """Remove the authenticated user's custom avatar image."""
    _apply_no_store(response)
    try:
        check_avatar_upload_rate_limit(str(ctx.user.id))
        updated_user = delete_user_avatar(db, ctx.user.id)
    except AuthRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=str(exc),
            headers={"Retry-After": str(exc.retry_after_seconds)},
        ) from exc
    except AuthCredentialsError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc

    return build_auth_session_response(updated_user, ctx.session)


@user_router.get("/{user_id}/avatar")
def get_user_avatar(
    user_id: str,
    request: Request,
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
    db: Session = Depends(get_db),
) -> Response:
    """Serve a user's sanitized WebP avatar only to self or shared-team members."""
    avatar = get_authorized_user_avatar(db, ctx.user.id, user_id)
    if avatar is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Avatar not found.")

    etag = f'"{avatar.sha256_etag}"'
    headers = {
        "Cache-Control": "private, no-cache",
        "Vary": "Cookie",
        "ETag": etag,
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": 'inline; filename="avatar.webp"',
        "Content-Security-Policy": "default-src 'none'; sandbox",
    }
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)

    return Response(
        content=avatar.image_bytes,
        media_type=avatar.content_type,
        headers=headers,
    )
