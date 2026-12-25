"""Salted HKDF-SHA256 + AES-256-GCM encryption for reusable team invite link tokens."""

from __future__ import annotations

import base64
import os
import uuid

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from .hf_crypto import _load_or_create_master_key

ENVELOPE_VERSION = "v1"
SALT_BYTES = 16
NONCE_BYTES = 12
DERIVED_KEY_BYTES = 32
HKDF_INFO = b"rovon:team-invite-token-encryption:v1"


class InviteTokenDecryptError(RuntimeError):
    """Raised when a stored encrypted team invite token cannot be decrypted or authenticated."""


def _derive_record_key(master_key: bytes, salt: bytes) -> bytes:
    """Derive a domain-separated 256-bit AES key unique to each encrypted invite token."""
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
        raise InviteTokenDecryptError("Stored invite token envelope contains invalid base64.") from exc


def build_invite_aad(team_id: uuid.UUID, invite_id: uuid.UUID) -> bytes:
    """Bind ciphertext to its owning ``(team_id, invite_id)`` pair to prevent record swapping."""
    return f"team:{team_id}:invite:{invite_id}".encode()


def encrypt_invite_token(
    plaintext: str,
    *,
    team_id: uuid.UUID,
    invite_id: uuid.UUID,
) -> str:
    """Encrypt a raw invite token using HKDF-SHA256 + AES-256-GCM bound to ``(team_id, invite_id)``."""
    if not plaintext:
        raise ValueError("Cannot encrypt an empty invite token.")
    master_key = _load_or_create_master_key()
    salt = os.urandom(SALT_BYTES)
    nonce = os.urandom(NONCE_BYTES)
    record_key = _derive_record_key(master_key, salt)
    ciphertext = AESGCM(record_key).encrypt(
        nonce,
        plaintext.encode("utf-8"),
        build_invite_aad(team_id, invite_id),
    )
    return f"{ENVELOPE_VERSION}:{_encode_b64(salt)}:{_encode_b64(nonce)}:{_encode_b64(ciphertext)}"


def decrypt_invite_token(
    envelope: str,
    *,
    team_id: uuid.UUID,
    invite_id: uuid.UUID,
) -> str:
    """Decrypt and authenticate a ``v1:<salt>:<nonce>:<ciphertext>`` invite token envelope."""
    parts = envelope.split(":")
    if len(parts) != 4 or parts[0] != ENVELOPE_VERSION:
        raise InviteTokenDecryptError("Unsupported encrypted invite token format.")
    salt = _decode_b64(parts[1])
    nonce = _decode_b64(parts[2])
    ciphertext = _decode_b64(parts[3])
    if len(salt) != SALT_BYTES or len(nonce) != NONCE_BYTES:
        raise InviteTokenDecryptError("Invalid salt or nonce length in stored invite token.")
    master_key = _load_or_create_master_key()
    record_key = _derive_record_key(master_key, salt)
    try:
        plaintext_bytes = AESGCM(record_key).decrypt(
            nonce,
            ciphertext,
            build_invite_aad(team_id, invite_id),
        )
    except InvalidTag as exc:
        raise InviteTokenDecryptError(
            "Stored invite link could not be decrypted. Revoke and create a new invite link."
        ) from exc
    try:
        return plaintext_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise InviteTokenDecryptError("Decrypted invite token is not valid UTF-8.") from exc
