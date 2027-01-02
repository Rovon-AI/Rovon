"""Salted HKDF-SHA256 + AES-256-GCM encryption and redaction helpers for HF tokens."""

from __future__ import annotations

import base64
import hashlib
import logging
import os
import re
import secrets
import threading
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .database import get_project_root

ENVELOPE_VERSION = "v1"
SALT_BYTES = 16
NONCE_BYTES = 12
DERIVED_KEY_BYTES = 32
SECRET_KEY_BYTES = 32
SECRET_KEY_FILENAME = ".rovon_secret_key"
HKDF_INFO = b"rovon:hf-token-encryption:v1"

_HF_TOKEN_PATTERN = re.compile(r"hf_[A-Za-z0-9]{10,}")
_KEY_LOCK = threading.Lock()
_WARNED_LOCAL_KEY = False
logger = logging.getLogger(__name__)


class HfTokenDecryptError(RuntimeError):
    """Raised when a stored encrypted Hugging Face token cannot be decrypted or authenticated."""


def _secret_key_file_path() -> Path:
    return get_project_root() / "data" / SECRET_KEY_FILENAME


def _load_or_create_master_key() -> bytes:
    """Derive a 32-byte master IKM from ``ROVON_SECRET_KEY`` or persist a 0600 local key file."""
    env_key = os.getenv("ROVON_SECRET_KEY", "").strip()
    if env_key:
        return hashlib.sha256(env_key.encode("utf-8")).digest()

    global _WARNED_LOCAL_KEY
    if not _WARNED_LOCAL_KEY:
        _WARNED_LOCAL_KEY = True
        logger.warning(
            "ROVON_SECRET_KEY is not set; falling back to local key file %s. "
            "Set a shared ROVON_SECRET_KEY in multi-server or containerized deployments "
            "so encrypted Hugging Face tokens and invite links remain decryptable.",
            _secret_key_file_path(),
        )

    key_path = _secret_key_file_path()
    with _KEY_LOCK:
        if key_path.is_file():
            raw = key_path.read_text(encoding="utf-8").strip()
            if raw:
                return hashlib.sha256(raw.encode("utf-8")).digest()

        key_path.parent.mkdir(parents=True, exist_ok=True)
        generated = secrets.token_urlsafe(SECRET_KEY_BYTES)
        tmp_path = key_path.with_name(f"{SECRET_KEY_FILENAME}.{os.getpid()}.tmp")
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(generated)
            os.replace(tmp_path, key_path)
            os.chmod(key_path, 0o600)
        except BaseException:
            tmp_path.unlink(missing_ok=True)
            raise
        return hashlib.sha256(generated.encode("utf-8")).digest()


def _derive_record_key(master_key: bytes, salt: bytes) -> bytes:
    """Derive a unique 256-bit AES key from the master key and a per-record random salt."""
    hkdf = HKDF(
        algorithm=hashes.SHA256(),
        length=DERIVED_KEY_BYTES,
        salt=salt,
        info=HKDF_INFO,
    )
    return hkdf.derive(master_key)


def _encode_b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii")


def _decode_b64(text: str) -> bytes:
    try:
        return base64.urlsafe_b64decode(text.encode("ascii"))
    except (ValueError, UnicodeEncodeError) as exc:
        raise HfTokenDecryptError("Stored token envelope contains invalid base64.") from exc


def encrypt_hf_token(plaintext: str, *, aad: str) -> str:
    """Encrypt ``plaintext`` with a fresh 16-byte random salt, HKDF-SHA256, and AES-256-GCM.

    Binding ``aad`` (typically the owning ``user_id``) prevents ciphertext swapping
    between user records in the database.
    """
    if not plaintext:
        raise ValueError("Cannot encrypt an empty token.")
    master_key = _load_or_create_master_key()
    salt = os.urandom(SALT_BYTES)
    nonce = os.urandom(NONCE_BYTES)
    record_key = _derive_record_key(master_key, salt)
    ciphertext = AESGCM(record_key).encrypt(nonce, plaintext.encode("utf-8"), aad.encode("utf-8"))
    return f"{ENVELOPE_VERSION}:{_encode_b64(salt)}:{_encode_b64(nonce)}:{_encode_b64(ciphertext)}"


def decrypt_hf_token(envelope: str, *, aad: str) -> str:
    """Decrypt and authenticate a ``v1:<salt>:<nonce>:<ciphertext>`` token envelope."""
    parts = envelope.split(":")
    if len(parts) != 4 or parts[0] != ENVELOPE_VERSION:
        raise HfTokenDecryptError("Unsupported encrypted token format.")
    salt = _decode_b64(parts[1])
    nonce = _decode_b64(parts[2])
    ciphertext = _decode_b64(parts[3])
    if len(salt) != SALT_BYTES or len(nonce) != NONCE_BYTES:
        raise HfTokenDecryptError("Invalid salt or nonce length in stored token.")
    master_key = _load_or_create_master_key()
    record_key = _derive_record_key(master_key, salt)
    try:
        plaintext_bytes = AESGCM(record_key).decrypt(nonce, ciphertext, aad.encode("utf-8"))
    except InvalidTag as exc:
        raise HfTokenDecryptError(
            "Stored Hugging Face token could not be decrypted. Please save it again."
        ) from exc
    try:
        return plaintext_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HfTokenDecryptError("Decrypted Hugging Face token is not valid UTF-8.") from exc


def mask_hf_token(token: str) -> str:
    """Return a non-sensitive display hint such as ``hf_...a1b2``."""
    cleaned = token.strip()
    if len(cleaned) <= 7:
        return "***"
    prefix = "hf_" if cleaned.startswith("hf_") else cleaned[:3]
    return f"{prefix}...{cleaned[-4:]}"


def sanitize_hf_error(message: str, token: str | None = None) -> str:
    """Redact any explicit token value or ``hf_*`` pattern from error text before logging/returning."""
    sanitized = str(message)
    if token and token.strip():
        sanitized = sanitized.replace(token.strip(), "[REDACTED]")
    sanitized = _HF_TOKEN_PATTERN.sub("[REDACTED]", sanitized)
    return sanitized
