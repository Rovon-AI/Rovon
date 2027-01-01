"""Authentication configuration, password/token cryptography, cookie handling, and CSRF protection."""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import os
import secrets
from dataclasses import dataclass
from datetime import timedelta
from urllib.parse import urlparse

from fastapi import HTTPException, Request, Response, status

from .database import User, UserSession
from .models import (
    PASSWORD_MAX_LENGTH,
    PASSWORD_MIN_LENGTH,
    USERNAME_MAX_LENGTH,
    USERNAME_MIN_LENGTH,
    AuthConfigResponse,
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


def is_invite_links_enabled() -> bool:
    """Return whether team invite links are enabled server-wide.

    When set to false (``ROVON_ALLOW_INVITE_LINKS=false``), teams operate in
    username-only addition mode and invite link creation/copy/accept are blocked.
    """
    return _parse_bool_env("ROVON_ALLOW_INVITE_LINKS", True)


def get_session_ttl_hours(auth_mode: str) -> int:
    """Return session lifetime in hours for password or dev auth mode."""
    if auth_mode == "dev":
        return _parse_int_env("ROVON_DEV_SESSION_TTL_HOURS", DEFAULT_DEV_SESSION_TTL_HOURS, 1, 168)
    return _parse_int_env("ROVON_SESSION_TTL_HOURS", DEFAULT_SESSION_TTL_HOURS, 1, 720)


def get_auth_config() -> AuthConfigResponse:
    """Build the public auth configuration payload for the login UI."""
    from .storage_backend import get_storage_backend

    storage_backend = get_storage_backend()
    return AuthConfigResponse(
        dev_mode_enabled=is_dev_auth_mode_enabled(),
        registration_enabled=is_registration_enabled(),
        invite_links_enabled=is_invite_links_enabled(),
        storage_backend=storage_backend.backend_name,
        supports_local_scan=storage_backend.supports_local_scan,
        supports_local_link=storage_backend.supports_local_link,
        password_min_length=PASSWORD_MIN_LENGTH,
        password_max_length=PASSWORD_MAX_LENGTH,
        username_min_length=USERNAME_MIN_LENGTH,
        username_max_length=USERNAME_MAX_LENGTH,
    )


def is_trusted_proxy_ip(client_host: str | None) -> bool:
    """Return True when ``client_host`` matches an explicit ``ROVON_TRUSTED_PROXIES`` entry."""
    raw = os.getenv("ROVON_TRUSTED_PROXIES", "").strip()
    if not raw or not client_host:
        return False
    try:
        peer_ip = ipaddress.ip_address(client_host.strip())
    except ValueError:
        return False
    for entry in raw.split(","):
        token = entry.strip()
        if not token:
            continue
        try:
            if "/" in token:
                if peer_ip in ipaddress.ip_network(token, strict=False):
                    return True
            elif peer_ip == ipaddress.ip_address(token):
                return True
        except ValueError:
            continue
    return False


def is_trusted_proxy(request: Request) -> bool:
    """Return True when the immediate TCP peer is configured in ``ROVON_TRUSTED_PROXIES``."""
    return is_trusted_proxy_ip(request.client.host if request.client else None)


def should_set_secure_cookie(request: Request) -> bool:
    """Determine whether the session cookie should carry the ``Secure`` attribute."""
    raw = os.getenv("ROVON_COOKIE_SECURE", "auto").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False

    if is_trusted_proxy(request):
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


def _request_scheme_and_hosts(request: Request) -> tuple[str, set[str]]:
    scheme = (request.url.scheme or "http").lower()
    host_header = request.headers.get("host", "").strip().lower()
    request_hosts = {host_header} if host_header else set()
    if is_trusted_proxy(request):
        forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
        if forwarded_proto in ("http", "https"):
            scheme = forwarded_proto
        forwarded_host = request.headers.get("x-forwarded-host", "").split(",")[0].strip().lower()
        if forwarded_host:
            request_hosts.add(forwarded_host)
    return scheme, request_hosts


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

    candidate_origin = origin_norm
    if not candidate_origin and not sec_fetch_site:
        # Fallback to Referer when both Origin and Sec-Fetch-Site are absent.
        referer_raw = request.headers.get("referer", "").strip()
        if referer_raw:
            parsed_ref = urlparse(referer_raw)
            if parsed_ref.scheme and parsed_ref.netloc:
                candidate_origin = f"{parsed_ref.scheme}://{parsed_ref.netloc}"

    if candidate_origin and sec_fetch_site != "same-origin":
        if candidate_origin in allowed_origins:
            return
        parsed = urlparse(candidate_origin)
        origin_scheme = parsed.scheme.lower()
        origin_host = parsed.netloc.lower()
        req_scheme, request_hosts = _request_scheme_and_hosts(request)
        if (
            not origin_host
            or origin_host not in request_hosts
            or (origin_scheme and origin_scheme != req_scheme)
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Request origin is not allowed.",
            )
