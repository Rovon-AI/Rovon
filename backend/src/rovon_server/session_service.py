"""User registration, login, session lifecycle, credential changes, and FastAPI dependencies."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from .auth_security import (
    DEV_NON_LOGINABLE_HASH,
    LAST_SEEN_UPDATE_INTERVAL,
    RESERVED_USERNAMES,
    SESSION_COOKIE_NAME,
    AuthConflictError,
    AuthCredentialsError,
    AuthDisabledError,
    AuthenticatedContext,
    AuthForbiddenError,
    AuthValidationError,
    generate_session_token,
    get_session_ttl_hours,
    hash_password,
    hash_session_token,
    is_dev_auth_mode_enabled,
    is_registration_enabled,
    verify_password,
    verify_same_origin_request,
)
from .database import Dataset, Team, TeamMember, User, UserSession, get_db
from .models import (
    AuthSessionResponse,
    AuthUserResponse,
    ChangePasswordResponse,
    DeleteAccountResponse,
)


def _as_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def build_auth_user_response(user: User) -> AuthUserResponse:
    """Serialize a ``User`` ORM instance into ``AuthUserResponse``."""
    from .profile import build_avatar_url

    return AuthUserResponse(
        id=str(user.id),
        username=str(user.username),
        display_name=str(user.display_name),
        email=str(user.email) if user.email else None,
        show_email_to_team=bool(user.show_email_to_team),
        avatar_url=build_avatar_url(user.id, user.avatar_version),
        role=str(user.role),
        is_dev_account=bool(user.is_dev_account),
        created_at=_as_utc(user.created_at).isoformat(),
        last_login_at=_as_utc(user.last_login_at).isoformat() if user.last_login_at else None,
    )


def build_auth_session_response(user: User, session: UserSession) -> AuthSessionResponse:
    """Serialize a ``User`` + ``UserSession`` pair into ``AuthSessionResponse``."""
    return AuthSessionResponse(
        user=build_auth_user_response(user),
        auth_mode=str(session.auth_mode),
        expires_at=_as_utc(session.expires_at).isoformat(),
    )


def _create_user_session(
    db: Session,
    user: User,
    *,
    auth_mode: str,
    ip_address: str | None,
    user_agent: str | None,
) -> tuple[UserSession, str, int]:
    now = datetime.now(UTC)
    ttl_hours = get_session_ttl_hours(auth_mode)
    max_age_seconds = ttl_hours * 3600
    raw_token = generate_session_token()
    session_row = UserSession(
        user_id=user.id,
        token_hash=hash_session_token(raw_token),
        auth_mode=auth_mode,
        ip_address=ip_address,
        user_agent=user_agent,
        created_at=now,
        last_seen_at=now,
        expires_at=now + timedelta(seconds=max_age_seconds),
    )
    db.add(session_row)
    db.flush()
    return session_row, raw_token, max_age_seconds


def register_user(
    db: Session,
    username: str,
    password: str,
    display_name: str | None,
    *,
    ip_address: str | None,
    user_agent: str | None,
) -> tuple[AuthSessionResponse, str, int]:
    """Create a new member account and issue an authenticated session."""
    if not is_registration_enabled():
        raise AuthDisabledError("Account registration is currently disabled.")

    normalized = username.lower()
    if normalized in RESERVED_USERNAMES:
        raise AuthValidationError(f"Username '{username}' is reserved and cannot be registered.")

    existing = db.scalar(select(User.id).where(User.username_normalized == normalized))
    if existing is not None:
        raise AuthConflictError("This username is already taken.")

    now = datetime.now(UTC)
    user = User(
        username=username,
        username_normalized=normalized,
        display_name=display_name or username,
        password_hash=hash_password(password),
        role="member",
        is_active=True,
        is_dev_account=False,
        created_at=now,
        updated_at=now,
        last_login_at=now,
    )
    db.add(user)
    try:
        db.flush()
    except IntegrityError as exc:
        raise AuthConflictError("This username is already taken.") from exc

    from .teams import ensure_user_initial_teams

    ensure_user_initial_teams(db, user)

    session_row, raw_token, max_age = _create_user_session(
        db,
        user,
        auth_mode="password",
        ip_address=ip_address,
        user_agent=user_agent,
    )
    return build_auth_session_response(user, session_row), raw_token, max_age


def authenticate_user(
    db: Session,
    username: str,
    password: str,
    *,
    ip_address: str | None,
    user_agent: str | None,
) -> tuple[AuthSessionResponse, str, int]:
    """Verify username and password, then create a new DB-backed session."""
    normalized = username.lower()
    user = db.scalar(select(User).where(User.username_normalized == normalized))

    if user is None or not user.is_active or user.is_dev_account:
        verify_password(password, "")
        raise AuthCredentialsError("Invalid username or password.")

    if not verify_password(password, user.password_hash):
        raise AuthCredentialsError("Invalid username or password.")

    now = datetime.now(UTC)
    user.last_login_at = now
    user.updated_at = now

    session_row, raw_token, max_age = _create_user_session(
        db,
        user,
        auth_mode="password",
        ip_address=ip_address,
        user_agent=user_agent,
    )
    return build_auth_session_response(user, session_row), raw_token, max_age


def login_dev_user(
    db: Session,
    *,
    ip_address: str | None,
    user_agent: str | None,
) -> tuple[AuthSessionResponse, str, int]:
    """Issue a session for the dedicated system dev user when ``ROVON_DEV_AUTH_MODE`` is active."""
    if not is_dev_auth_mode_enabled():
        raise AuthDisabledError("Development mode login is disabled on this server.")

    now = datetime.now(UTC)
    stmt = (
        pg_insert(User)
        .values(
            username="dev",
            username_normalized="dev",
            display_name="Developer",
            password_hash=DEV_NON_LOGINABLE_HASH,
            role="dev",
            is_active=True,
            is_dev_account=True,
            created_at=now,
            updated_at=now,
            last_login_at=now,
        )
        .on_conflict_do_nothing(index_elements=[User.username_normalized])
    )
    db.execute(stmt)

    dev_user = db.scalar(select(User).where(User.username_normalized == "dev"))
    if dev_user is None or not dev_user.is_dev_account or not dev_user.is_active:
        raise AuthDisabledError("Development account is unavailable.")

    from .teams import ensure_user_initial_teams

    ensure_user_initial_teams(db, dev_user)

    dev_user.last_login_at = now
    dev_user.updated_at = now
    session_row, raw_token, max_age = _create_user_session(
        db,
        dev_user,
        auth_mode="dev",
        ip_address=ip_address,
        user_agent=user_agent,
    )
    return build_auth_session_response(dev_user, session_row), raw_token, max_age


def resolve_session(db: Session, raw_token: str | None) -> tuple[User, UserSession] | None:
    """Validate an opaque cookie token against active non-expired DB sessions."""
    if not raw_token or not raw_token.strip():
        return None

    token_hash = hash_session_token(raw_token.strip())
    session_row = db.scalar(
        select(UserSession)
        .options(joinedload(UserSession.user))
        .where(UserSession.token_hash == token_hash)
    )
    if session_row is None:
        return None

    now = datetime.now(UTC)
    if session_row.revoked_at is not None or _as_utc(session_row.expires_at) <= now:
        return None

    user = session_row.user
    if user is None or not user.is_active:
        return None

    if (session_row.auth_mode == "dev" or user.is_dev_account) and not is_dev_auth_mode_enabled():
        return None

    if now - _as_utc(session_row.last_seen_at) >= LAST_SEEN_UPDATE_INTERVAL:
        session_row.last_seen_at = now
        db.flush()

    return user, session_row


def revoke_session_by_token(db: Session, raw_token: str | None) -> None:
    """Revoke an existing session by raw cookie token if present and not yet revoked."""
    if not raw_token or not raw_token.strip():
        return

    token_hash = hash_session_token(raw_token.strip())
    session_row = db.scalar(
        select(UserSession).where(
            UserSession.token_hash == token_hash,
            UserSession.revoked_at.is_(None),
        )
    )
    if session_row is not None:
        session_row.revoked_at = datetime.now(UTC)
        from .realtime import emit_access_change_in_tx

        emit_access_change_in_tx(
            db,
            user_id=session_row.user_id,
            session_id=session_row.id,
            reason="session_revoked",
        )
        db.flush()


def change_username(
    db: Session,
    ctx: AuthenticatedContext,
    new_username: str,
    current_password: str,
) -> AuthSessionResponse:
    """Change the authenticated user's login username after verifying current password."""
    if ctx.user.is_dev_account or ctx.session.auth_mode == "dev":
        raise AuthForbiddenError("Development account username cannot be changed.")

    if not verify_password(current_password, ctx.user.password_hash):
        raise AuthCredentialsError("Current password is incorrect.")

    user = db.scalar(select(User).where(User.id == ctx.user.id).with_for_update())
    if user is None:
        raise AuthCredentialsError("Authentication required.")

    if new_username == user.username:
        raise AuthValidationError("New username must be different from your current username.")

    normalized = new_username.lower()
    if normalized in RESERVED_USERNAMES:
        raise AuthValidationError(f"Username '{new_username}' is reserved and cannot be used.")

    existing = db.scalar(
        select(User.id).where(
            User.username_normalized == normalized,
            User.id != user.id,
        )
    )
    if existing is not None:
        raise AuthConflictError("This username is already taken.")

    user.username = new_username
    user.username_normalized = normalized
    user.updated_at = datetime.now(UTC)
    try:
        db.flush()
    except IntegrityError as exc:
        raise AuthConflictError("This username is already taken.") from exc

    return build_auth_session_response(user, ctx.session)


def change_password(
    db: Session,
    ctx: AuthenticatedContext,
    current_password: str,
    new_password: str,
    *,
    ip_address: str | None,
    user_agent: str | None,
) -> tuple[ChangePasswordResponse, str, int]:
    """Update password, revoke all existing sessions, and issue a rotated session for current browser."""
    if ctx.user.is_dev_account or ctx.session.auth_mode == "dev":
        raise AuthForbiddenError("Development account password cannot be changed.")

    if not verify_password(current_password, ctx.user.password_hash):
        raise AuthCredentialsError("Current password is incorrect.")

    if new_password == current_password:
        raise AuthValidationError("New password must be different from current password.")

    user = db.scalar(select(User).where(User.id == ctx.user.id).with_for_update())
    if user is None:
        raise AuthCredentialsError("Authentication required.")

    now = datetime.now(UTC)
    user.password_hash = hash_password(new_password)
    user.updated_at = now

    active_sessions = list(
        db.scalars(
            select(UserSession).where(
                UserSession.user_id == user.id,
                UserSession.revoked_at.is_(None),
            )
        ).all()
    )

    from .realtime import emit_access_change_in_tx

    revoked_other_sessions = 0
    for active_session in active_sessions:
        active_session.revoked_at = now
        if active_session.id != ctx.session.id:
            revoked_other_sessions += 1
        emit_access_change_in_tx(
            db,
            user_id=user.id,
            session_id=active_session.id,
            reason="session_revoked",
        )

    new_session, raw_token, max_age = _create_user_session(
        db,
        user,
        auth_mode="password",
        ip_address=ip_address,
        user_agent=user_agent,
    )
    db.flush()

    return (
        ChangePasswordResponse(
            session=build_auth_session_response(user, new_session),
            revoked_other_sessions=revoked_other_sessions,
        ),
        raw_token,
        max_age,
    )


def delete_user_account(
    db: Session,
    ctx: AuthenticatedContext,
    password: str,
) -> DeleteAccountResponse:
    """Physically delete the authenticated user, their sessions, and Personal workspace."""
    if ctx.user.is_dev_account or ctx.session.auth_mode == "dev":
        raise AuthForbiddenError("Development account cannot be deleted.")

    if not verify_password(password, ctx.user.password_hash):
        raise AuthCredentialsError("Current password is incorrect.")

    user = db.scalar(select(User).where(User.id == ctx.user.id).with_for_update())
    if user is None:
        raise AuthCredentialsError("Authentication required.")

    owned_shared_team_id = db.scalar(
        select(Team.id)
        .join(TeamMember, TeamMember.team_id == Team.id)
        .where(
            TeamMember.user_id == user.id,
            TeamMember.role == "owner",
            Team.is_personal.is_(False),
        )
        .limit(1)
    )
    if owned_shared_team_id is not None:
        raise AuthConflictError(
            "Transfer ownership of or delete shared teams you own before deleting your account."
        )

    personal_teams = list(
        db.scalars(
            select(Team).where(
                Team.is_personal.is_(True),
                (Team.created_by == user.id)
                | (Team.id.in_(select(TeamMember.team_id).where(TeamMember.user_id == user.id))),
            )
        ).all()
    )
    personal_team_ids = [team.id for team in personal_teams]

    personal_datasets = (
        list(db.scalars(select(Dataset).where(Dataset.team_id.in_(personal_team_ids))).all())
        if personal_team_ids
        else []
    )
    datasets_to_cleanup = [
        (ds.id, ds.cameras_json, ds.root_path, ds.team_id) for ds in personal_datasets
    ]
    personal_dataset_ids = [ds.id for ds in personal_datasets]
    deleted_username = str(user.username)

    from .database import ExportJob
    from .export_artifacts import delete_export_artifact
    from .realtime import emit_access_change_in_tx
    from .teams import cleanup_dataset_storage, remove_empty_team_dir_safely
    from .tx_hooks import defer_after_commit

    # Collect export artifact keys before CASCADE deletes export_jobs rows to avoid orphan ZIPs.
    export_artifacts_to_cleanup = (
        list(
            db.execute(
                select(ExportJob.artifact_backend, ExportJob.artifact_key).where(
                    ExportJob.dataset_id.in_(personal_dataset_ids),
                    ExportJob.artifact_key.is_not(None),
                )
            ).all()
        )
        if personal_dataset_ids
        else []
    )

    # Delete datasets and flush before teams because datasets.team_id has ON DELETE RESTRICT.
    for ds in personal_datasets:
        ds_id = ds.id
        ds_team_id = ds.team_id
        db.delete(ds)
        emit_access_change_in_tx(
            db,
            team_id=ds_team_id,
            dataset_id=ds_id,
            reason="dataset_deleted",
        )
    if personal_datasets:
        db.flush()

    for team in personal_teams:
        db.delete(team)
    if personal_teams:
        db.flush()

    emit_access_change_in_tx(
        db,
        user_id=user.id,
        reason="account_deleted",
    )
    db.delete(user)
    db.flush()

    def _run_account_storage_cleanup() -> None:
        for artifact_backend, artifact_key in export_artifacts_to_cleanup:
            delete_export_artifact(artifact_backend, artifact_key)
        for ds_id, cameras_json, stored_root_path, _ in datasets_to_cleanup:
            cleanup_dataset_storage(
                ds_id,
                cameras_json,
                stored_root_path,
                delete_files=True,
            )
        for team_id in personal_team_ids:
            remove_empty_team_dir_safely(team_id)

    # Only delete physical files and S3 export artifacts after DB commit succeeds.
    defer_after_commit(db, _run_account_storage_cleanup)

    return DeleteAccountResponse(
        ok=True,
        deleted_username=deleted_username,
        deleted_personal_datasets=len(datasets_to_cleanup),
    )


def require_authenticated_context(
    request: Request,
    db: Session = Depends(get_db),
) -> AuthenticatedContext:
    """FastAPI dependency enforcing same-origin CSRF checks and a valid session cookie."""
    verify_same_origin_request(request)
    raw_token = request.cookies.get(SESSION_COOKIE_NAME)
    resolved = resolve_session(db, raw_token)
    if resolved is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required.",
        )
    user, session_row = resolved
    return AuthenticatedContext(user=user, session=session_row)


def require_authenticated_user(
    ctx: AuthenticatedContext = Depends(require_authenticated_context),
) -> User:
    """FastAPI dependency returning the authenticated ``User`` for protected API routes."""
    return ctx.user
