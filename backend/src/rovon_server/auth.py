"""Authentication, password hashing, session management, CSRF protection, and rate limiting."""

from __future__ import annotations

import base64
import hashlib
import hmac
import math
import os
import secrets
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import urlparse

from fastapi import Depends, HTTPException, Request, Response, status
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from .database import Dataset, Team, TeamMember, User, UserSession, get_db
from .models import (
    PASSWORD_MAX_LENGTH,
    PASSWORD_MIN_LENGTH,
    USERNAME_MAX_LENGTH,
    USERNAME_MIN_LENGTH,
    AuthConfigResponse,
    AuthSessionResponse,
    AuthUserResponse,
    ChangePasswordResponse,
    DeleteAccountResponse,
)

SESSION_COOKIE_NAME = "rovon_session"
DEV_NON_LOGINABLE_HASH = "!dev-account-no-password-login!"
RESERVED_USERNAMES = frozenset({"dev", "guest", "system", "root", "admin", "anonymous"})

SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_DKLEN = 32
SCRYPT_MAXMEM = 33_554_432
SALT_BYTES = 16

DEFAULT_SESSION_TTL_HOURS = 168
DEFAULT_DEV_SESSION_TTL_HOURS = 24
LAST_SEEN_UPDATE_INTERVAL = timedelta(minutes=5)
UNSAFE_HTTP_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

DEFAULT_ALLOWED_ORIGINS = (
    "http://localhost:3000",
    "http://127.0.0.1:3000",
)

LOGIN_WINDOW_SECONDS = 300
LOGIN_MAX_ATTEMPTS_PER_ACCOUNT = 10
LOGIN_MAX_ATTEMPTS_PER_IP = 30
REGISTER_WINDOW_SECONDS = 900
REGISTER_MAX_ATTEMPTS_PER_IP = 10
DELETE_ACCOUNT_WINDOW_SECONDS = 300
DELETE_ACCOUNT_MAX_ATTEMPTS_PER_USER = 5
DELETE_ACCOUNT_MAX_ATTEMPTS_PER_IP = 20
ACCOUNT_CREDENTIAL_WINDOW_SECONDS = 300
ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_USER = 5
ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_IP = 20


class AuthConflictError(ValueError):
    """Raised when registering an already existing username or conflicting account state."""


class AuthValidationError(ValueError):
    """Raised when an auth input violates business rules such as reserved usernames."""


class AuthCredentialsError(PermissionError):
    """Raised when login credentials are invalid or the account cannot sign in."""


class AuthDisabledError(PermissionError):
    """Raised when a requested auth flow (e.g. registration or dev mode) is disabled."""


class AuthForbiddenError(PermissionError):
    """Raised when an authenticated user is not permitted to perform an auth action."""


class AuthRateLimitError(PermissionError):
    """Raised when a client exceeds login or registration rate limits."""

    def __init__(self, retry_after_seconds: int) -> None:
        self.retry_after_seconds = max(1, int(retry_after_seconds))
        super().__init__(
            f"Too many authentication attempts. Please try again in {self.retry_after_seconds} seconds."
        )


@dataclass(frozen=True)
class AuthenticatedContext:
    """Authenticated user and active session attached to the current request."""

    user: User
    session: UserSession


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    normalized = raw.strip().lower()
    if normalized in ("1", "true", "yes", "on"):
        return True
    if normalized in ("0", "false", "no", "off"):
        return False
    return default


def _parse_int_env(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        parsed = int(raw.strip())
    except ValueError:
        return default
    return max(minimum, min(maximum, parsed))


def is_dev_auth_mode_enabled() -> bool:
    """Return True only when ``ROVON_DEV_AUTH_MODE`` is explicitly enabled."""
    return _parse_bool_env("ROVON_DEV_AUTH_MODE", False)


def is_registration_enabled() -> bool:
    """Return whether public account registration is enabled."""
    return _parse_bool_env("ROVON_ALLOW_REGISTRATION", True)


def get_session_ttl_hours(auth_mode: str) -> int:
    """Return session lifetime in hours for password or dev auth mode."""
    if auth_mode == "dev":
        return _parse_int_env("ROVON_DEV_SESSION_TTL_HOURS", DEFAULT_DEV_SESSION_TTL_HOURS, 1, 168)
    return _parse_int_env("ROVON_SESSION_TTL_HOURS", DEFAULT_SESSION_TTL_HOURS, 1, 720)


def get_auth_config() -> AuthConfigResponse:
    """Build the public auth configuration payload for the login UI."""
    return AuthConfigResponse(
        dev_mode_enabled=is_dev_auth_mode_enabled(),
        registration_enabled=is_registration_enabled(),
        password_min_length=PASSWORD_MIN_LENGTH,
        password_max_length=PASSWORD_MAX_LENGTH,
        username_min_length=USERNAME_MIN_LENGTH,
        username_max_length=USERNAME_MAX_LENGTH,
    )


def should_set_secure_cookie(request: Request) -> bool:
    """Determine whether the session cookie should carry the ``Secure`` attribute."""
    raw = os.getenv("ROVON_COOKIE_SECURE", "auto").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False

    forwarded_proto = request.headers.get("x-forwarded-proto", "")
    if forwarded_proto:
        first_proto = forwarded_proto.split(",")[0].strip().lower()
        if first_proto == "https":
            return True
    return request.url.scheme.lower() == "https"


def _get_allowed_origins() -> set[str]:
    raw = os.getenv("ROVON_CORS_ORIGINS", "")
    if not raw.strip():
        return set(DEFAULT_ALLOWED_ORIGINS)
    return {origin.strip().rstrip("/") for origin in raw.split(",") if origin.strip()}


def hash_password(password: str) -> str:
    """Hash a validated password with per-user random salt using stdlib ``hashlib.scrypt``."""
    salt = os.urandom(SALT_BYTES)
    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        maxmem=SCRYPT_MAXMEM,
        dklen=SCRYPT_DKLEN,
    )
    salt_b64 = base64.b64encode(salt).decode("ascii")
    dk_b64 = base64.b64encode(derived).decode("ascii")
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${salt_b64}${dk_b64}"


_DUMMY_PASSWORD_HASH = hash_password("DummyPass12345")


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a password against a stored scrypt hash in constant time."""
    if not stored_hash or not stored_hash.startswith("scrypt$"):
        _run_dummy_verify(password)
        return False

    parts = stored_hash.split("$")
    if len(parts) != 6:
        _run_dummy_verify(password)
        return False

    try:
        n_val = int(parts[1])
        r_val = int(parts[2])
        p_val = int(parts[3])
        salt = base64.b64decode(parts[4].encode("ascii"), validate=True)
        expected_dk = base64.b64decode(parts[5].encode("ascii"), validate=True)
        if n_val <= 1 or r_val <= 0 or p_val <= 0 or not salt or not expected_dk:
            _run_dummy_verify(password)
            return False
        candidate_dk = hashlib.scrypt(
            password.encode("utf-8"),
            salt=salt,
            n=n_val,
            r=r_val,
            p=p_val,
            maxmem=SCRYPT_MAXMEM,
            dklen=len(expected_dk),
        )
    except (ValueError, MemoryError):
        _run_dummy_verify(password)
        return False

    return hmac.compare_digest(candidate_dk, expected_dk)


def _run_dummy_verify(password: str) -> None:
    """Execute a dummy scrypt computation to keep invalid-account response timing uniform."""
    parts = _DUMMY_PASSWORD_HASH.split("$")
    salt = base64.b64decode(parts[4].encode("ascii"))
    expected_dk = base64.b64decode(parts[5].encode("ascii"))
    candidate = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=SCRYPT_N,
        r=SCRYPT_R,
        p=SCRYPT_P,
        maxmem=SCRYPT_MAXMEM,
        dklen=len(expected_dk),
    )
    hmac.compare_digest(candidate, expected_dk)


def generate_session_token() -> str:
    """Generate a high-entropy URL-safe opaque session token."""
    return secrets.token_urlsafe(32)


def hash_session_token(raw_token: str) -> str:
    """Hash a raw session token using SHA-256 for server-side lookup."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def set_session_cookie(
    response: Response,
    request: Request,
    raw_token: str,
    max_age_seconds: int,
) -> None:
    """Attach the host-only ``HttpOnly`` session cookie to an HTTP response."""
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=raw_token,
        max_age=max_age_seconds,
        path="/",
        secure=should_set_secure_cookie(request),
        httponly=True,
        samesite="lax",
    )


def clear_session_cookie(response: Response, request: Request) -> None:
    """Delete the session cookie from the browser."""
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        secure=should_set_secure_cookie(request),
        httponly=True,
        samesite="lax",
    )


class SlidingWindowRateLimiter:
    """Thread-safe bounded in-memory sliding-window rate limiter."""

    def __init__(self, max_keys: int = 4096) -> None:
        self._max_keys = max_keys
        self._lock = threading.Lock()
        self._buckets: dict[str, deque[float]] = {}

    def check_and_record(
        self,
        key: str,
        limit: int,
        window_seconds: int,
        now: float | None = None,
    ) -> tuple[bool, int]:
        """Record an attempt if under limit, or return ``(False, retry_after_seconds)``."""
        current = time.monotonic() if now is None else now
        cutoff = current - window_seconds

        with self._lock:
            if key not in self._buckets and len(self._buckets) >= self._max_keys:
                self._evict_stale_locked(cutoff)
            bucket = self._buckets.setdefault(key, deque())
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()

            if len(bucket) >= limit:
                retry_after = max(1, math.ceil(window_seconds - (current - bucket[0])))
                return False, retry_after

            bucket.append(current)
            return True, 0

    def _evict_stale_locked(self, cutoff: float) -> None:
        stale_keys = [k for k, q in self._buckets.items() if not q or q[-1] <= cutoff]
        for k in stale_keys:
            self._buckets.pop(k, None)
        if len(self._buckets) >= self._max_keys:
            oldest_key = next(iter(self._buckets), None)
            if oldest_key is not None:
                self._buckets.pop(oldest_key, None)

    def clear(self) -> None:
        """Clear all recorded rate-limit buckets (used by tests)."""
        with self._lock:
            self._buckets.clear()


_login_limiter = SlidingWindowRateLimiter()
_register_limiter = SlidingWindowRateLimiter()
_delete_account_limiter = SlidingWindowRateLimiter()
_change_username_limiter = SlidingWindowRateLimiter()
_change_password_limiter = SlidingWindowRateLimiter()


def reset_rate_limiters() -> None:
    """Reset in-memory auth rate limiters (intended for unit/integration tests)."""
    from .profile import reset_profile_rate_limiters

    _login_limiter.clear()
    _register_limiter.clear()
    _delete_account_limiter.clear()
    _change_username_limiter.clear()
    _change_password_limiter.clear()
    reset_profile_rate_limiters()


def get_client_ip(request: Request) -> str:
    """Extract client IP address, respecting reverse-proxy ``X-Forwarded-For`` if present."""
    forwarded_for = request.headers.get("x-forwarded-for", "")
    if forwarded_for:
        first_ip = forwarded_for.split(",")[0].strip()
        if first_ip:
            return first_ip[:128]
    if request.client and request.client.host:
        return request.client.host[:128]
    return "unknown"


def get_user_agent(request: Request) -> str | None:
    """Extract bounded User-Agent header for session metadata."""
    ua = request.headers.get("user-agent", "").strip()
    return ua[:512] if ua else None


def check_login_rate_limit(client_ip: str, username_normalized: str) -> None:
    """Enforce per-IP and per-(IP, username) login rate limits."""
    allowed_ip, retry_ip = _login_limiter.check_and_record(
        f"ip:{client_ip}",
        limit=LOGIN_MAX_ATTEMPTS_PER_IP,
        window_seconds=LOGIN_WINDOW_SECONDS,
    )
    if not allowed_ip:
        raise AuthRateLimitError(retry_ip)

    allowed_acct, retry_acct = _login_limiter.check_and_record(
        f"acct:{client_ip}:{username_normalized}",
        limit=LOGIN_MAX_ATTEMPTS_PER_ACCOUNT,
        window_seconds=LOGIN_WINDOW_SECONDS,
    )
    if not allowed_acct:
        raise AuthRateLimitError(retry_acct)


def check_register_rate_limit(client_ip: str) -> None:
    """Enforce per-IP registration rate limit."""
    allowed, retry_after = _register_limiter.check_and_record(
        f"reg:{client_ip}",
        limit=REGISTER_MAX_ATTEMPTS_PER_IP,
        window_seconds=REGISTER_WINDOW_SECONDS,
    )
    if not allowed:
        raise AuthRateLimitError(retry_after)


def check_delete_account_rate_limit(client_ip: str, user_id: str) -> None:
    """Enforce per-IP and per-user rate limits on permanent account deletion."""
    allowed_ip, retry_ip = _delete_account_limiter.check_and_record(
        f"del_ip:{client_ip}",
        limit=DELETE_ACCOUNT_MAX_ATTEMPTS_PER_IP,
        window_seconds=DELETE_ACCOUNT_WINDOW_SECONDS,
    )
    if not allowed_ip:
        raise AuthRateLimitError(retry_ip)

    allowed_user, retry_user = _delete_account_limiter.check_and_record(
        f"del_user:{user_id}",
        limit=DELETE_ACCOUNT_MAX_ATTEMPTS_PER_USER,
        window_seconds=DELETE_ACCOUNT_WINDOW_SECONDS,
    )
    if not allowed_user:
        raise AuthRateLimitError(retry_user)


def _check_credential_change_rate_limit(
    limiter: SlidingWindowRateLimiter,
    prefix: str,
    client_ip: str,
    user_id: str,
) -> None:
    """Enforce per-IP and per-user rate limits on credential mutations."""
    allowed_ip, retry_ip = limiter.check_and_record(
        f"{prefix}_ip:{client_ip}",
        limit=ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_IP,
        window_seconds=ACCOUNT_CREDENTIAL_WINDOW_SECONDS,
    )
    if not allowed_ip:
        raise AuthRateLimitError(retry_ip)

    allowed_user, retry_user = limiter.check_and_record(
        f"{prefix}_user:{user_id}",
        limit=ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_USER,
        window_seconds=ACCOUNT_CREDENTIAL_WINDOW_SECONDS,
    )
    if not allowed_user:
        raise AuthRateLimitError(retry_user)


def check_change_username_rate_limit(client_ip: str, user_id: str) -> None:
    """Enforce per-IP and per-user rate limits on username changes."""
    _check_credential_change_rate_limit(_change_username_limiter, "chuser", client_ip, user_id)


def check_change_password_rate_limit(client_ip: str, user_id: str) -> None:
    """Enforce per-IP and per-user rate limits on password changes."""
    _check_credential_change_rate_limit(_change_password_limiter, "chpw", client_ip, user_id)


def verify_same_origin_request(request: Request) -> None:
    """Defense-in-depth CSRF check for state-changing requests using cookies."""
    if request.method.upper() not in UNSAFE_HTTP_METHODS:
        return

    allowed_origins = _get_allowed_origins()
    origin_raw = request.headers.get("origin", "").strip()
    origin_norm = origin_raw.rstrip("/")
    sec_fetch_site = request.headers.get("sec-fetch-site", "").strip().lower()

    if sec_fetch_site == "cross-site" and origin_norm not in allowed_origins:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cross-site request blocked.",
        )

    if origin_norm and sec_fetch_site != "same-origin":
        if origin_norm in allowed_origins:
            return
        parsed = urlparse(origin_norm)
        origin_host = parsed.netloc.lower()
        forwarded_host = request.headers.get("x-forwarded-host", "").split(",")[0].strip().lower()
        host_header = request.headers.get("host", "").strip().lower()
        request_hosts = {h for h in (forwarded_host, host_header) if h}
        if not origin_host or origin_host not in request_hosts:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Request origin is not allowed.",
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
        _run_dummy_verify(password)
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

    deleted_username = str(user.username)

    from .realtime import emit_access_change_in_tx
    from .teams import cleanup_dataset_storage, remove_empty_team_dir_safely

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

    # Only remove disk files/caches after all database deletes have flushed cleanly.
    for ds_id, cameras_json, stored_root_path, _ in datasets_to_cleanup:
        cleanup_dataset_storage(
            ds_id,
            cameras_json,
            stored_root_path,
            delete_files=True,
        )
    for team_id in personal_team_ids:
        remove_empty_team_dir_safely(team_id)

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
