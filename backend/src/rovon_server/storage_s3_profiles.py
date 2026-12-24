"""S3-compatible provider presets, 2-client builder, and HTTP metadata helpers."""

from __future__ import annotations

import mimetypes
import os
import re
from dataclasses import dataclass
from typing import Any, Literal
from urllib.parse import quote

from .storage_backend import StorageConfigurationError, normalize_prefix

S3ProviderName = Literal["s3", "r2", "minio", "seaweedfs", "custom"]
S3AddressingStyle = Literal["virtual", "path", "auto"]
S3MediaDeliveryMode = Literal["presigned", "proxy"]

DEFAULT_PRESIGN_TTL_SECONDS = 900
MIN_PRESIGN_TTL_SECONDS = 60
MAX_PRESIGN_TTL_SECONDS = 86400
DEFAULT_OBJECT_CACHE_MAX_BYTES = 5 * 1024 * 1024 * 1024  # 5 GiB

SUPPORTED_S3_PROVIDERS: tuple[S3ProviderName, ...] = (
    "s3",
    "r2",
    "minio",
    "seaweedfs",
    "custom",
)

_EXPLICIT_CONTENT_TYPES: dict[str, str] = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".zip": "application/zip",
    ".parquet": "application/octet-stream",
    ".json": "application/json",
    ".jsonl": "application/x-ndjson",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}


@dataclass(frozen=True, slots=True)
class S3ProfileConfig:
    """Resolved connection, signing, and caching settings for ``S3StorageBackend``."""

    provider: S3ProviderName
    bucket: str
    prefix: str
    region: str
    endpoint_url: str | None
    public_endpoint_url: str | None
    addressing_style: S3AddressingStyle
    access_key_id: str | None
    secret_access_key: str | None
    session_token: str | None
    request_checksum_calculation: str | None
    response_checksum_validation: str | None
    media_delivery_mode: S3MediaDeliveryMode
    presign_ttl_seconds: int
    object_cache_max_bytes: int


def _read_optional_env(name: str) -> str | None:
    raw = os.getenv(name)
    if raw is None:
        return None
    cleaned = raw.strip()
    return cleaned or None


def _parse_int_env(name: str, default: int, *, min_value: int, max_value: int | None = None) -> int:
    raw = _read_optional_env(name)
    if raw is None:
        return default
    try:
        parsed = int(raw)
    except ValueError as exc:
        raise StorageConfigurationError(f"Environment variable {name} must be an integer.") from exc
    if parsed < min_value:
        raise StorageConfigurationError(f"Environment variable {name} must be >= {min_value}.")
    if max_value is not None and parsed > max_value:
        raise StorageConfigurationError(f"Environment variable {name} must be <= {max_value}.")
    return parsed


def _normalize_endpoint_url(raw: str | None, env_name: str) -> str | None:
    if raw is None:
        return None
    cleaned = raw.rstrip("/")
    if not cleaned.startswith(("http://", "https://")):
        raise StorageConfigurationError(
            f"Environment variable {env_name} must start with 'http://' or 'https://'."
        )
    return cleaned


def load_s3_profile_from_env() -> S3ProfileConfig:
    """Load and validate S3-compatible storage settings from environment variables."""
    raw_provider = (_read_optional_env("ROVON_S3_PROVIDER") or "s3").lower()
    if raw_provider not in SUPPORTED_S3_PROVIDERS:
        raise StorageConfigurationError(
            f"Unsupported ROVON_S3_PROVIDER '{raw_provider}'. "
            f"Expected one of: {', '.join(SUPPORTED_S3_PROVIDERS)}."
        )
    provider: S3ProviderName = raw_provider  # type: ignore[assignment]

    bucket = _read_optional_env("ROVON_S3_BUCKET")
    if not bucket:
        raise StorageConfigurationError("ROVON_S3_BUCKET is required when ROVON_STORAGE_BACKEND=s3.")

    prefix = normalize_prefix(_read_optional_env("ROVON_S3_PREFIX"))
    endpoint_url = _normalize_endpoint_url(
        _read_optional_env("ROVON_S3_ENDPOINT_URL"),
        "ROVON_S3_ENDPOINT_URL",
    )
    public_endpoint_url = _normalize_endpoint_url(
        _read_optional_env("ROVON_S3_PUBLIC_ENDPOINT_URL"),
        "ROVON_S3_PUBLIC_ENDPOINT_URL",
    ) or endpoint_url

    if provider in ("r2", "minio", "seaweedfs") and not endpoint_url:
        raise StorageConfigurationError(
            f"ROVON_S3_ENDPOINT_URL is required for ROVON_S3_PROVIDER='{provider}'."
        )

    env_region = _read_optional_env("ROVON_S3_REGION") or _read_optional_env("AWS_DEFAULT_REGION")
    if env_region:
        region = env_region
    elif provider == "r2":
        region = "auto"
    elif provider in ("minio", "seaweedfs"):
        region = "us-east-1"
    else:
        raise StorageConfigurationError(
            f"ROVON_S3_REGION (or AWS_DEFAULT_REGION) is required for ROVON_S3_PROVIDER='{provider}'."
        )

    raw_style = _read_optional_env("ROVON_S3_ADDRESSING_STYLE")
    if raw_style:
        style_lower = raw_style.lower()
        if style_lower not in ("virtual", "path", "auto"):
            raise StorageConfigurationError(
                f"Unsupported ROVON_S3_ADDRESSING_STYLE '{raw_style}'. "
                "Expected 'virtual', 'path', or 'auto'."
            )
        addressing_style: S3AddressingStyle = style_lower  # type: ignore[assignment]
    elif provider == "s3":
        addressing_style = "virtual"
    else:
        addressing_style = "path"

    # boto3 >= 1.36 enables default CRC32 checksum headers that break R2 / SeaweedFS uploads.
    if provider in ("r2", "seaweedfs"):
        req_checksum: str | None = "when_required"
        resp_checksum: str | None = "when_required"
    else:
        req_checksum = _read_optional_env("ROVON_S3_REQUEST_CHECKSUM_CALCULATION")
        resp_checksum = _read_optional_env("ROVON_S3_RESPONSE_CHECKSUM_VALIDATION")

    raw_delivery = (_read_optional_env("ROVON_MEDIA_DELIVERY_MODE") or "presigned").lower()
    if raw_delivery not in ("presigned", "proxy"):
        raise StorageConfigurationError(
            f"Unsupported ROVON_MEDIA_DELIVERY_MODE '{raw_delivery}'. Expected 'presigned' or 'proxy'."
        )
    media_delivery_mode: S3MediaDeliveryMode = raw_delivery  # type: ignore[assignment]

    presign_ttl = _parse_int_env(
        "ROVON_S3_PRESIGN_TTL_SECONDS",
        DEFAULT_PRESIGN_TTL_SECONDS,
        min_value=MIN_PRESIGN_TTL_SECONDS,
        max_value=MAX_PRESIGN_TTL_SECONDS,
    )
    cache_max_bytes = _parse_int_env(
        "ROVON_OBJECT_CACHE_MAX_BYTES",
        DEFAULT_OBJECT_CACHE_MAX_BYTES,
        min_value=0,
    )

    return S3ProfileConfig(
        provider=provider,
        bucket=bucket,
        prefix=prefix,
        region=region,
        endpoint_url=endpoint_url,
        public_endpoint_url=public_endpoint_url,
        addressing_style=addressing_style,
        access_key_id=_read_optional_env("ROVON_S3_ACCESS_KEY_ID"),
        secret_access_key=_read_optional_env("ROVON_S3_SECRET_ACCESS_KEY"),
        session_token=_read_optional_env("ROVON_S3_SESSION_TOKEN"),
        request_checksum_calculation=req_checksum,
        response_checksum_validation=resp_checksum,
        media_delivery_mode=media_delivery_mode,
        presign_ttl_seconds=presign_ttl,
        object_cache_max_bytes=cache_max_bytes,
    )


def build_botocore_config_kwargs(profile: S3ProfileConfig) -> dict[str, Any]:
    """Build ``botocore.config.Config`` keyword arguments matching ``profile``."""
    kwargs: dict[str, Any] = {
        "signature_version": "s3v4",
        "s3": {"addressing_style": profile.addressing_style},
    }
    if profile.request_checksum_calculation:
        kwargs["request_checksum_calculation"] = profile.request_checksum_calculation
    if profile.response_checksum_validation:
        kwargs["response_checksum_validation"] = profile.response_checksum_validation
    return kwargs


def build_s3_clients(profile: S3ProfileConfig) -> tuple[Any, Any]:
    """Create ``(internal_client, presign_client)`` lazily importing ``boto3``.

    Why two clients: in Docker deployments where SeaweedFS or MinIO runs on an internal
    service hostname (e.g. ``http://seaweedfs:8333``), browser-facing Presigned URLs must
    be signed with ``ROVON_S3_PUBLIC_ENDPOINT_URL`` (e.g. ``http://localhost:8333``) so the
    SigV4 ``Host`` header matches the URL the browser requests.
    """
    try:
        import boto3
        from botocore.config import Config
    except ImportError as exc:
        raise StorageConfigurationError(
            "S3 storage backend requires boto3>=1.36.0. "
            "Install with 'uv sync --extra s3' or 'pip install rovon[s3]'."
        ) from exc

    botocore_config = Config(**build_botocore_config_kwargs(profile))
    common_kwargs: dict[str, Any] = {
        "region_name": profile.region,
        "config": botocore_config,
    }
    if profile.access_key_id is not None:
        common_kwargs["aws_access_key_id"] = profile.access_key_id
    if profile.secret_access_key is not None:
        common_kwargs["aws_secret_access_key"] = profile.secret_access_key
    if profile.session_token is not None:
        common_kwargs["aws_session_token"] = profile.session_token

    internal_kwargs = dict(common_kwargs)
    if profile.endpoint_url:
        internal_kwargs["endpoint_url"] = profile.endpoint_url
    internal_client = boto3.client("s3", **internal_kwargs)

    if profile.public_endpoint_url == profile.endpoint_url:
        return internal_client, internal_client

    presign_kwargs = dict(common_kwargs)
    if profile.public_endpoint_url:
        presign_kwargs["endpoint_url"] = profile.public_endpoint_url
    presign_client = boto3.client("s3", **presign_kwargs)
    return internal_client, presign_client


def guess_content_type(filename_or_key: str) -> str:
    """Return a canonical HTTP Content-Type for common robotics dataset and export files."""
    lower = filename_or_key.lower()
    dot_idx = lower.rfind(".")
    if dot_idx != -1:
        ext = lower[dot_idx:]
        if ext in _EXPLICIT_CONTENT_TYPES:
            return _EXPLICIT_CONTENT_TYPES[ext]
    guessed, _ = mimetypes.guess_type(filename_or_key)
    return guessed or "application/octet-stream"


def build_content_disposition(
    filename: str,
    *,
    disposition: Literal["attachment", "inline"] = "attachment",
) -> str:
    """Build an RFC 5987 Content-Disposition header safe for ASCII and Unicode/Japanese names."""
    cleaned = filename.replace("\r", "").replace("\n", "").replace("/", "_").replace("\\", "_").strip()
    if not cleaned:
        cleaned = "download"
    ascii_fallback = re.sub(r'[^A-Za-z0-9._-]', "_", cleaned).strip("._") or "download"
    encoded = quote(cleaned, safe="-._~")
    return f"{disposition}; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded}"
