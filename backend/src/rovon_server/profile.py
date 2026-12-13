"""Public profile management, secure image sanitization, and team-scoped avatar delivery."""

from __future__ import annotations

import hashlib
import secrets
import uuid
from datetime import UTC, datetime
from io import BytesIO

from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session, aliased

from .auth import AuthCredentialsError, AuthRateLimitError, SlidingWindowRateLimiter
from .database import TeamMember, User, UserAvatar
from .models import UpdateProfileRequest

AVATAR_MAX_UPLOAD_BYTES = 5 * 1024 * 1024
AVATAR_UPLOAD_READ_CHUNK_BYTES = 64 * 1024
AVATAR_MAX_SOURCE_PIXELS = 25_000_000
AVATAR_OUTPUT_SIZE = 256
AVATAR_WEBP_QUALITY = 84
ALLOWED_AVATAR_PIL_FORMATS = frozenset({"JPEG", "PNG", "WEBP"})

PROFILE_UPDATE_WINDOW_SECONDS = 300
PROFILE_UPDATE_MAX_ATTEMPTS_PER_USER = 30
AVATAR_UPLOAD_WINDOW_SECONDS = 300
AVATAR_UPLOAD_MAX_ATTEMPTS_PER_USER = 20

_DISALLOWED_TEXT_SIGNATURES = (b"<svg", b"<?xml", b"<!doctype", b"<html")

_profile_update_limiter = SlidingWindowRateLimiter()
_avatar_upload_limiter = SlidingWindowRateLimiter()


class ProfileValidationError(ValueError):
    """Raised when profile input or uploaded avatar content fails validation."""


class AvatarPayloadTooLargeError(ValueError):
    """Raised when an uploaded avatar exceeds the maximum allowed byte size."""


def reset_profile_rate_limiters() -> None:
    """Reset in-memory profile/avatar rate limiters (used by tests)."""
    _profile_update_limiter.clear()
    _avatar_upload_limiter.clear()


def check_profile_update_rate_limit(user_id: str) -> None:
    """Enforce per-user rate limit on profile metadata mutations."""
    allowed, retry_after = _profile_update_limiter.check_and_record(
        f"profile:{user_id}",
        limit=PROFILE_UPDATE_MAX_ATTEMPTS_PER_USER,
        window_seconds=PROFILE_UPDATE_WINDOW_SECONDS,
    )
    if not allowed:
        raise AuthRateLimitError(retry_after)


def check_avatar_upload_rate_limit(user_id: str) -> None:
    """Enforce per-user rate limit on avatar uploads and deletions."""
    allowed, retry_after = _avatar_upload_limiter.check_and_record(
        f"avatar:{user_id}",
        limit=AVATAR_UPLOAD_MAX_ATTEMPTS_PER_USER,
        window_seconds=AVATAR_UPLOAD_WINDOW_SECONDS,
    )
    if not allowed:
        raise AuthRateLimitError(retry_after)


def build_avatar_url(user_id: uuid.UUID | str, avatar_version: str | None) -> str | None:
    """Return a versioned relative API URL for an existing avatar, or ``None``."""
    if not avatar_version:
        return None
    return f"/api/users/{user_id}/avatar?v={avatar_version}"


def sanitize_and_encode_avatar(raw_bytes: bytes) -> tuple[bytes, str]:
    """Validate, EXIF-strip, center-square-crop, resize, and re-encode an avatar to WebP.

    Why rebuild pixels via ``Image.frombytes``: after ``ImageOps.exif_transpose`` applies
    orientation into the pixel buffer, creating a fresh Image without copying ``info`` or
    EXIF/XMP/IPTC/ICC segments guarantees zero metadata leaks (such as GPS coordinates).
    """
    if not raw_bytes:
        raise ProfileValidationError("Avatar image file is empty.")
    if len(raw_bytes) > AVATAR_MAX_UPLOAD_BYTES:
        raise AvatarPayloadTooLargeError("Avatar image must be 5 MB or smaller.")

    leading = raw_bytes[:512].lstrip().lower()
    if any(leading.startswith(sig) for sig in _DISALLOWED_TEXT_SIGNATURES):
        raise ProfileValidationError("Unsupported image format. Only PNG, JPEG, and WebP are allowed.")

    try:
        with Image.open(BytesIO(raw_bytes)) as opened:
            if opened.format not in ALLOWED_AVATAR_PIL_FORMATS:
                raise ProfileValidationError(
                    "Unsupported image format. Only PNG, JPEG, and WebP are allowed."
                )

            width, height = opened.size
            if width <= 0 or height <= 0:
                raise ProfileValidationError("Avatar image has invalid dimensions.")
            if width * height > AVATAR_MAX_SOURCE_PIXELS:
                raise ProfileValidationError("Avatar image dimensions exceed the maximum allowed size.")

            opened.load()
            transposed = ImageOps.exif_transpose(opened)
            has_alpha = transposed.mode in ("RGBA", "LA") or (
                transposed.mode == "P" and "transparency" in transposed.info
            )
            target_mode = "RGBA" if has_alpha else "RGB"
            converted = transposed.convert(target_mode)

            # Center-crop to square as defense-in-depth for direct API uploads;
            # frontend cropper already supplies a 1:1 image.
            w, h = converted.size
            if w != h:
                side = min(w, h)
                left = (w - side) // 2
                top = (h - side) // 2
                converted = converted.crop((left, top, left + side, top + side))

            resized = converted.resize(
                (AVATAR_OUTPUT_SIZE, AVATAR_OUTPUT_SIZE),
                Image.Resampling.LANCZOS,
            )
            clean_image = Image.frombytes(target_mode, resized.size, resized.tobytes())

            output_buffer = BytesIO()
            clean_image.save(
                output_buffer,
                format="WEBP",
                quality=AVATAR_WEBP_QUALITY,
                method=4,
            )
            webp_bytes = output_buffer.getvalue()
    except (ProfileValidationError, AvatarPayloadTooLargeError):
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as exc:
        raise ProfileValidationError(
            "Invalid or corrupted image file. Only PNG, JPEG, and WebP are allowed."
        ) from exc

    sha256_etag = hashlib.sha256(webp_bytes).hexdigest()
    return webp_bytes, sha256_etag


def update_user_profile(
    db: Session,
    user_id: uuid.UUID,
    payload: UpdateProfileRequest,
) -> User:
    """Update display name, optional email, and email team-visibility preference."""
    user = db.scalar(select(User).where(User.id == user_id).with_for_update())
    if user is None:
        raise AuthCredentialsError("Authentication required.")

    user.display_name = payload.display_name
    user.email = payload.email
    # Force team visibility off when email is cleared to prevent stale flag leakage.
    user.show_email_to_team = bool(payload.show_email_to_team) if payload.email is not None else False
    user.updated_at = datetime.now(UTC)
    db.flush()
    return user


def upsert_user_avatar(
    db: Session,
    user_id: uuid.UUID,
    webp_bytes: bytes,
    sha256_etag: str,
) -> User:
    """Store sanitized avatar bytes in PostgreSQL and rotate the user's cache-busting version."""
    user = db.scalar(select(User).where(User.id == user_id).with_for_update())
    if user is None:
        raise AuthCredentialsError("Authentication required.")

    now = datetime.now(UTC)
    stmt = (
        pg_insert(UserAvatar)
        .values(
            user_id=user.id,
            content_type="image/webp",
            image_bytes=webp_bytes,
            sha256_etag=sha256_etag,
            updated_at=now,
        )
        .on_conflict_do_update(
            index_elements=[UserAvatar.user_id],
            set_={
                "content_type": "image/webp",
                "image_bytes": webp_bytes,
                "sha256_etag": sha256_etag,
                "updated_at": now,
            },
        )
    )
    db.execute(stmt)

    user.avatar_version = secrets.token_urlsafe(8)
    user.updated_at = now
    db.flush()
    return user


def delete_user_avatar(db: Session, user_id: uuid.UUID) -> User:
    """Delete the user's stored avatar row and clear ``avatar_version``."""
    user = db.scalar(select(User).where(User.id == user_id).with_for_update())
    if user is None:
        raise AuthCredentialsError("Authentication required.")

    db.execute(delete(UserAvatar).where(UserAvatar.user_id == user.id))
    user.avatar_version = None
    user.updated_at = datetime.now(UTC)
    db.flush()
    return user


def can_view_user_avatar(
    db: Session,
    viewer_user_id: uuid.UUID,
    target_user_id: uuid.UUID,
) -> bool:
    """Allow avatar access only to the owner or members sharing at least one team."""
    if viewer_user_id == target_user_id:
        return True

    viewer_member = aliased(TeamMember)
    target_member = aliased(TeamMember)
    shared = db.scalar(
        select(viewer_member.team_id)
        .join(target_member, viewer_member.team_id == target_member.team_id)
        .where(
            viewer_member.user_id == viewer_user_id,
            target_member.user_id == target_user_id,
        )
        .limit(1)
    )
    return shared is not None


def get_authorized_user_avatar(
    db: Session,
    viewer_user_id: uuid.UUID,
    target_user_id_raw: str,
) -> UserAvatar | None:
    """Fetch ``UserAvatar`` only when ``target_user_id_raw`` is valid and viewer is authorized."""
    try:
        target_uuid = uuid.UUID(str(target_user_id_raw).strip())
    except ValueError:
        return None

    if not can_view_user_avatar(db, viewer_user_id, target_uuid):
        return None

    return db.scalar(select(UserAvatar).where(UserAvatar.user_id == target_uuid))
