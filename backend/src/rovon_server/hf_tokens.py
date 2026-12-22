"""Per-user Hugging Face access token persistence, validation, and resolution."""

from __future__ import annotations

import logging
import os
import uuid
from datetime import UTC, datetime

from huggingface_hub import HfApi
from huggingface_hub.errors import HfHubHTTPError, LocalTokenNotFoundError
from sqlalchemy.orm import Session

from .database import UserHuggingFaceToken
from .hf_crypto import (
    HfTokenDecryptError,
    decrypt_hf_token,
    encrypt_hf_token,
    mask_hf_token,
    sanitize_hf_error,
)
from .models import HuggingFaceTokenStatusResponse

logger = logging.getLogger(__name__)


class HfTokenValidationError(ValueError):
    """Raised when a supplied Hugging Face access token is rejected by the Hub API."""


class HfTokenUpstreamError(RuntimeError):
    """Raised when Hugging Face Hub cannot be reached to verify a token."""


def _env_fallback_token() -> str | None:
    raw = os.getenv("HF_TOKEN", "").strip()
    return raw or None


def _build_status_response(
    record: UserHuggingFaceToken | None,
    *,
    needs_reconfiguration: bool = False,
) -> HuggingFaceTokenStatusResponse:
    env_available = _env_fallback_token() is not None
    if record is None:
        return HuggingFaceTokenStatusResponse(
            configured=False,
            env_fallback_available=env_available,
            needs_reconfiguration=False,
        )
    return HuggingFaceTokenStatusResponse(
        configured=not needs_reconfiguration,
        token_hint=record.token_hint,
        hf_username=record.hf_username,
        updated_at=record.updated_at.astimezone(UTC).isoformat(),
        env_fallback_available=env_available,
        needs_reconfiguration=needs_reconfiguration,
    )


def verify_hf_token(token: str) -> str | None:
    """Validate ``token`` against Hugging Face Hub ``whoami`` and return the HF username."""
    cleaned = token.strip()
    if not cleaned:
        raise HfTokenValidationError("Hugging Face token is required.")
    try:
        info = HfApi(token=cleaned).whoami(token=cleaned, cache=False)
    except LocalTokenNotFoundError as exc:
        raise HfTokenValidationError("Invalid Hugging Face access token.") from exc
    except HfHubHTTPError as exc:
        status_code = getattr(exc.response, "status_code", None)
        if status_code in (401, 403):
            raise HfTokenValidationError(
                "Hugging Face rejected this token (401/403). Verify that it is active and valid."
            ) from exc
        raise HfTokenUpstreamError(
            f"Failed to verify token with Hugging Face Hub: {sanitize_hf_error(str(exc), cleaned)}"
        ) from exc
    except Exception as exc:
        raise HfTokenUpstreamError(
            f"Failed to reach Hugging Face Hub: {sanitize_hf_error(str(exc), cleaned)}"
        ) from exc

    username = info.get("name") if isinstance(info, dict) else None
    return str(username).strip() if username else None


def get_user_hf_token_status(db: Session, user_id: uuid.UUID) -> HuggingFaceTokenStatusResponse:
    """Return the masked HF token integration status for ``user_id``."""
    record = db.get(UserHuggingFaceToken, user_id)
    if record is None:
        return _build_status_response(None)
    needs_reconfig = False
    try:
        decrypt_hf_token(record.encrypted_token, aad=str(user_id))
    except HfTokenDecryptError:
        needs_reconfig = True
    return _build_status_response(record, needs_reconfiguration=needs_reconfig)


def save_user_hf_token(
    db: Session,
    user_id: uuid.UUID,
    token: str,
    *,
    verified_username: str | None = None,
) -> HuggingFaceTokenStatusResponse:
    """Encrypt and upsert ``token`` for ``user_id`` with a fresh random salt."""
    cleaned = token.strip()
    if not cleaned:
        raise HfTokenValidationError("Hugging Face token is required.")

    encrypted = encrypt_hf_token(cleaned, aad=str(user_id))
    hint = mask_hf_token(cleaned)
    now = datetime.now(UTC)

    record = db.get(UserHuggingFaceToken, user_id)
    if record is None:
        record = UserHuggingFaceToken(
            user_id=user_id,
            encrypted_token=encrypted,
            token_hint=hint,
            hf_username=verified_username,
            updated_at=now,
        )
        db.add(record)
    else:
        record.encrypted_token = encrypted
        record.token_hint = hint
        record.hf_username = verified_username
        record.updated_at = now
    db.flush()
    return _build_status_response(record)


def delete_user_hf_token(db: Session, user_id: uuid.UUID) -> HuggingFaceTokenStatusResponse:
    """Remove any stored HF token belonging to ``user_id``."""
    record = db.get(UserHuggingFaceToken, user_id)
    if record is not None:
        db.delete(record)
        db.flush()
    return _build_status_response(None)


def resolve_effective_hf_token(
    db: Session,
    user_id: uuid.UUID,
    explicit_token: str | None = None,
) -> str | None:
    """Resolve HF token by priority: explicit request input > user DB token > ``HF_TOKEN`` env."""
    if explicit_token and explicit_token.strip():
        return explicit_token.strip()

    record = db.get(UserHuggingFaceToken, user_id)
    if record is not None:
        try:
            return decrypt_hf_token(record.encrypted_token, aad=str(user_id))
        except HfTokenDecryptError as exc:
            logger.warning("Stored HF token for user %s could not be decrypted: %s", user_id, exc)
            raise

    return _env_fallback_token()
