"""In-memory sliding-window rate limiting and client request metadata helpers."""

from __future__ import annotations

import math
import threading
import time
from collections import deque

from fastapi import Request

LOGIN_WINDOW_SECONDS = 300
LOGIN_MAX_ATTEMPTS_PER_ACCOUNT = 10
LOGIN_MAX_ATTEMPTS_PER_ACCOUNT_GLOBAL = 30
LOGIN_MAX_ATTEMPTS_PER_IP = 30
REGISTER_WINDOW_SECONDS = 900
REGISTER_MAX_ATTEMPTS_PER_IP = 10
DELETE_ACCOUNT_WINDOW_SECONDS = 300
DELETE_ACCOUNT_MAX_ATTEMPTS_PER_USER = 5
DELETE_ACCOUNT_MAX_ATTEMPTS_PER_IP = 20
ACCOUNT_CREDENTIAL_WINDOW_SECONDS = 300
ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_USER = 5
ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_IP = 20
TEAM_BAN_WINDOW_SECONDS = 300
TEAM_BAN_MAX_ATTEMPTS_PER_TEAM = 30
TEAM_BAN_MAX_ATTEMPTS_PER_USER = 20
INVITE_PREVIEW_WINDOW_SECONDS = 300
INVITE_PREVIEW_MAX_ATTEMPTS_PER_IP = 30
INVITE_ACCEPT_WINDOW_SECONDS = 300
INVITE_ACCEPT_MAX_ATTEMPTS_PER_IP = 20
INVITE_ACCEPT_MAX_ATTEMPTS_PER_USER = 10
INVITE_CREATE_WINDOW_SECONDS = 600
INVITE_CREATE_MAX_ATTEMPTS_PER_TEAM = 30
INVITE_CREATE_MAX_ATTEMPTS_PER_USER = 20
INVITE_LINK_WINDOW_SECONDS = 300
INVITE_LINK_MAX_ATTEMPTS_PER_TEAM = 60
INVITE_LINK_MAX_ATTEMPTS_PER_USER = 30


class AuthRateLimitError(PermissionError):
    """Raised when a client exceeds login or registration rate limits."""

    def __init__(self, retry_after_seconds: int) -> None:
        self.retry_after_seconds = max(1, int(retry_after_seconds))
        super().__init__(
            f"Too many authentication attempts. Please try again in {self.retry_after_seconds} seconds."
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
_team_ban_limiter = SlidingWindowRateLimiter()
_invite_preview_limiter = SlidingWindowRateLimiter()
_invite_accept_limiter = SlidingWindowRateLimiter()
_invite_create_limiter = SlidingWindowRateLimiter()
_invite_link_limiter = SlidingWindowRateLimiter()


def reset_rate_limiters() -> None:
    """Reset in-memory auth rate limiters (intended for unit/integration tests)."""
    from .profile import reset_profile_rate_limiters

    _login_limiter.clear()
    _register_limiter.clear()
    _delete_account_limiter.clear()
    _change_username_limiter.clear()
    _change_password_limiter.clear()
    _team_ban_limiter.clear()
    _invite_preview_limiter.clear()
    _invite_accept_limiter.clear()
    _invite_create_limiter.clear()
    _invite_link_limiter.clear()
    reset_profile_rate_limiters()


def get_client_ip(request: Request) -> str:
    """Extract client IP address, honoring ``X-Forwarded-For`` only from trusted proxies."""
    from .auth_security import is_trusted_proxy

    if is_trusted_proxy(request):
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

    # IP-independent cap mitigates distributed credential stuffing against a single account.
    allowed_global, retry_global = _login_limiter.check_and_record(
        f"acct_global:{username_normalized}",
        limit=LOGIN_MAX_ATTEMPTS_PER_ACCOUNT_GLOBAL,
        window_seconds=LOGIN_WINDOW_SECONDS,
    )
    if not allowed_global:
        raise AuthRateLimitError(retry_global)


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


def check_team_ban_rate_limit(team_id: str, user_id: str) -> None:
    """Enforce per-team and per-user rate limits on blacklist mutations."""
    allowed_team, retry_team = _team_ban_limiter.check_and_record(
        f"ban_team:{team_id}",
        limit=TEAM_BAN_MAX_ATTEMPTS_PER_TEAM,
        window_seconds=TEAM_BAN_WINDOW_SECONDS,
    )
    if not allowed_team:
        raise AuthRateLimitError(retry_team)

    allowed_user, retry_user = _team_ban_limiter.check_and_record(
        f"ban_user:{user_id}",
        limit=TEAM_BAN_MAX_ATTEMPTS_PER_USER,
        window_seconds=TEAM_BAN_WINDOW_SECONDS,
    )
    if not allowed_user:
        raise AuthRateLimitError(retry_user)


def check_invite_preview_rate_limit(client_ip: str) -> None:
    """Enforce per-IP rate limiting on invite preview lookups to thwart brute-force probing."""
    allowed, retry_after = _invite_preview_limiter.check_and_record(
        f"inv_prev_ip:{client_ip}",
        limit=INVITE_PREVIEW_MAX_ATTEMPTS_PER_IP,
        window_seconds=INVITE_PREVIEW_WINDOW_SECONDS,
    )
    if not allowed:
        raise AuthRateLimitError(retry_after)


def check_invite_accept_rate_limit(client_ip: str, user_id: str) -> None:
    """Enforce per-IP and per-user rate limits on invite redemptions."""
    allowed_ip, retry_ip = _invite_accept_limiter.check_and_record(
        f"inv_acc_ip:{client_ip}",
        limit=INVITE_ACCEPT_MAX_ATTEMPTS_PER_IP,
        window_seconds=INVITE_ACCEPT_WINDOW_SECONDS,
    )
    if not allowed_ip:
        raise AuthRateLimitError(retry_ip)

    allowed_user, retry_user = _invite_accept_limiter.check_and_record(
        f"inv_acc_user:{user_id}",
        limit=INVITE_ACCEPT_MAX_ATTEMPTS_PER_USER,
        window_seconds=INVITE_ACCEPT_WINDOW_SECONDS,
    )
    if not allowed_user:
        raise AuthRateLimitError(retry_user)


def check_invite_create_rate_limit(team_id: str, user_id: str) -> None:
    """Enforce per-team and per-user rate limits on invite link creation."""
    allowed_team, retry_team = _invite_create_limiter.check_and_record(
        f"inv_new_team:{team_id}",
        limit=INVITE_CREATE_MAX_ATTEMPTS_PER_TEAM,
        window_seconds=INVITE_CREATE_WINDOW_SECONDS,
    )
    if not allowed_team:
        raise AuthRateLimitError(retry_team)

    allowed_user, retry_user = _invite_create_limiter.check_and_record(
        f"inv_new_user:{user_id}",
        limit=INVITE_CREATE_MAX_ATTEMPTS_PER_USER,
        window_seconds=INVITE_CREATE_WINDOW_SECONDS,
    )
    if not allowed_user:
        raise AuthRateLimitError(retry_user)


def check_invite_link_rate_limit(team_id: str, user_id: str) -> None:
    """Enforce per-team and per-user rate limits on on-demand invite link decryption."""
    allowed_team, retry_team = _invite_link_limiter.check_and_record(
        f"inv_link_team:{team_id}",
        limit=INVITE_LINK_MAX_ATTEMPTS_PER_TEAM,
        window_seconds=INVITE_LINK_WINDOW_SECONDS,
    )
    if not allowed_team:
        raise AuthRateLimitError(retry_team)

    allowed_user, retry_user = _invite_link_limiter.check_and_record(
        f"inv_link_user:{user_id}",
        limit=INVITE_LINK_MAX_ATTEMPTS_PER_USER,
        window_seconds=INVITE_LINK_WINDOW_SECONDS,
    )
    if not allowed_user:
        raise AuthRateLimitError(retry_user)
