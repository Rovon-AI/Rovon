"""S3-compatible implementation of ``StorageBackend`` for S3, R2, MinIO, and SeaweedFS."""

from __future__ import annotations

import logging
import os
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from .storage_backend import (
    MediaAccessTarget,
    ObjectStat,
    StorageBackendName,
    StorageKeyError,
    normalize_dataset_root_key,
    normalize_prefix,
    normalize_relative_key,
    validate_deletable_prefix,
)
from .storage_object_cache import LocalObjectCache
from .storage_s3_profiles import (
    S3ProfileConfig,
    build_content_disposition,
    build_s3_clients,
    guess_content_type,
    load_s3_profile_from_env,
)

logger = logging.getLogger(__name__)

UPLOAD_MAX_WORKERS = 4
DELETE_BATCH_SIZE = 1000
STREAM_CHUNK_BYTES = 1024 * 1024  # 1 MiB


class RangeNotSatisfiableError(Exception):
    """Raised when an S3 Range request returns HTTP 416 InvalidRange."""


def _extract_error_code(exc: BaseException) -> str | None:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        err = response.get("Error") or {}
        if isinstance(err, dict):
            code = err.get("Code")
            if code is not None:
                return str(code)
    return None


def _extract_http_status(exc: BaseException) -> int | None:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        meta = response.get("ResponseMetadata") or {}
        if isinstance(meta, dict):
            status = meta.get("HTTPStatusCode")
            if isinstance(status, int):
                return status
    return None


def _is_not_found_error(exc: BaseException) -> bool:
    code = _extract_error_code(exc)
    status = _extract_http_status(exc)
    return code in ("404", "NoSuchKey", "NotFound") or status == 404


def _is_invalid_range_error(exc: BaseException) -> bool:
    code = _extract_error_code(exc)
    status = _extract_http_status(exc)
    return code == "InvalidRange" or status == 416


class S3StorageBackend:
    """``StorageBackend`` backed by any S3-compatible object store (S3, R2, MinIO, SeaweedFS)."""

    def __init__(
        self,
        profile: S3ProfileConfig,
        *,
        client: Any | None = None,
        presign_client: Any | None = None,
        object_cache: LocalObjectCache | None = None,
    ) -> None:
        self._profile = profile
        if client is None:
            internal_client, generated_presign_client = build_s3_clients(profile)
            self._client = internal_client
            self._presign_client = presign_client or generated_presign_client
        else:
            self._client = client
            self._presign_client = presign_client or client
        self._object_cache = object_cache or LocalObjectCache(
            max_bytes=profile.object_cache_max_bytes
        )

    @classmethod
    def from_env(cls) -> S3StorageBackend:
        """Create an ``S3StorageBackend`` from current environment variables."""
        return cls(load_s3_profile_from_env())

    @property
    def profile(self) -> S3ProfileConfig:
        return self._profile

    @property
    def backend_name(self) -> StorageBackendName:
        return "s3"

    @property
    def supports_local_scan(self) -> bool:
        return False

    @property
    def supports_local_link(self) -> bool:
        return False

    @property
    def object_cache(self) -> LocalObjectCache:
        return self._object_cache

    def _full_key(self, relative_key: str) -> str:
        normalized = normalize_relative_key(relative_key)
        if self._profile.prefix:
            return f"{self._profile.prefix}/{normalized}"
        return normalized

    def _full_prefix(self, prefix: str) -> str:
        normalized = normalize_prefix(prefix)
        if self._profile.prefix and normalized:
            return f"{self._profile.prefix}/{normalized}/"
        if self._profile.prefix:
            return f"{self._profile.prefix}/"
        if normalized:
            return f"{normalized}/"
        return ""

    def _strip_prefix(self, full_key: str) -> str:
        if self._profile.prefix:
            root = f"{self._profile.prefix}/"
            if full_key.startswith(root):
                return full_key[len(root) :]
        return full_key

    def normalize_dataset_root_key(self, stored_root_path: str) -> str:
        return normalize_dataset_root_key(stored_root_path)

    def exists(self, key: str) -> bool:
        return self.stat(key) is not None

    def stat(self, key: str) -> ObjectStat | None:
        full_key = self._full_key(key)
        try:
            resp = self._client.head_object(Bucket=self._profile.bucket, Key=full_key)
        except Exception as exc:
            if _is_not_found_error(exc):
                return None
            raise
        last_modified = resp.get("LastModified")
        mtime_ns = int(last_modified.timestamp() * 1_000_000_000) if last_modified else None
        etag = resp.get("ETag")
        return ObjectStat(
            size=int(resp.get("ContentLength", 0)),
            mtime_ns=mtime_ns,
            etag=str(etag) if etag else None,
            content_type=str(resp.get("ContentType")) if resp.get("ContentType") else None,
        )

    def read_bytes(self, key: str) -> bytes:
        full_key = self._full_key(key)
        try:
            resp = self._client.get_object(Bucket=self._profile.bucket, Key=full_key)
        except Exception as exc:
            if _is_not_found_error(exc):
                raise FileNotFoundError(f"S3 object not found: {key}") from exc
            raise
        body = resp["Body"]
        try:
            return bytes(body.read())
        finally:
            close_fn = getattr(body, "close", None)
            if callable(close_fn):
                close_fn()

    def write_bytes(self, key: str, data: bytes, *, content_type: str | None = None) -> None:
        full_key = self._full_key(key)
        self._client.put_object(
            Bucket=self._profile.bucket,
            Key=full_key,
            Body=data,
            ContentType=content_type or guess_content_type(key),
        )

    def list_keys(self, prefix: str) -> list[str]:
        full_prefix = self._full_prefix(prefix)
        keys: list[str] = []
        continuation_token: str | None = None
        while True:
            kwargs: dict[str, Any] = {"Bucket": self._profile.bucket, "Prefix": full_prefix}
            if continuation_token:
                kwargs["ContinuationToken"] = continuation_token
            resp = self._client.list_objects_v2(**kwargs)
            for item in resp.get("Contents") or []:
                raw_key = str(item.get("Key", ""))
                if not raw_key or raw_key.endswith("/"):
                    continue
                keys.append(self._strip_prefix(raw_key))
            if not resp.get("IsTruncated"):
                break
            continuation_token = resp.get("NextContinuationToken")
            if not continuation_token:
                break
        keys.sort()
        return keys

    def upload_file(
        self,
        local_path: Path,
        key: str,
        *,
        content_type: str | None = None,
        content_disposition: str | None = None,
        download_filename: str | None = None,
    ) -> int:
        if not local_path.is_file():
            raise FileNotFoundError(f"Source file not found: {local_path}")
        full_key = self._full_key(key)
        extra_args: dict[str, Any] = {
            "ContentType": content_type or guess_content_type(local_path.name),
        }
        if content_disposition:
            extra_args["ContentDisposition"] = content_disposition
        elif download_filename:
            extra_args["ContentDisposition"] = build_content_disposition(download_filename)
        size = int(local_path.stat().st_size)
        self._client.upload_file(
            str(local_path),
            self._profile.bucket,
            full_key,
            ExtraArgs=extra_args,
        )
        return size

    def upload_directory(
        self,
        local_dir: Path,
        prefix: str,
        *,
        cancel_event: threading.Event | None = None,
    ) -> int:
        """Upload all regular files in ``local_dir`` to ``prefix``; roll back prefix on error."""
        safe_prefix = validate_deletable_prefix(prefix, root_prefix=self._profile.prefix)
        if not local_dir.is_dir():
            raise FileNotFoundError(f"Source directory not found: {local_dir}")

        files_to_upload: list[tuple[Path, str, int]] = []
        total_bytes = 0
        stack: list[Path] = [local_dir]
        while stack:
            if cancel_event is not None and cancel_event.is_set():
                from .import_validation import ImportCancelledError

                raise ImportCancelledError("Dataset import cancelled during S3 upload.")
            current = stack.pop()
            with os.scandir(current) as it:
                for entry in it:
                    if entry.name in (".git", "__MACOSX", ".DS_Store"):
                        continue
                    if entry.is_symlink():
                        continue
                    entry_path = Path(entry.path)
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(entry_path)
                    elif entry.is_file(follow_symlinks=False):
                        rel = entry_path.relative_to(local_dir).as_posix()
                        size = int(entry.stat(follow_symlinks=False).st_size)
                        files_to_upload.append((entry_path, f"{safe_prefix}/{rel}", size))
                        total_bytes += size

        if not files_to_upload:
            return 0

        def _upload_one(file_path: Path, rel_key: str) -> int:
            if cancel_event is not None and cancel_event.is_set():
                from .import_validation import ImportCancelledError

                raise ImportCancelledError("Dataset import cancelled during S3 upload.")
            return self.upload_file(file_path, rel_key)

        try:
            with ThreadPoolExecutor(max_workers=UPLOAD_MAX_WORKERS) as executor:
                futures = [
                    executor.submit(_upload_one, file_path, rel_key)
                    for file_path, rel_key, _ in files_to_upload
                ]
                for future in as_completed(futures):
                    future.result()
                    if cancel_event is not None and cancel_event.is_set():
                        from .import_validation import ImportCancelledError

                        raise ImportCancelledError("Dataset import cancelled during S3 upload.")
        except BaseException:
            # Never leave a half-uploaded dataset visible under the target prefix.
            try:
                self.delete_prefix(safe_prefix)
            except Exception:
                logger.exception("Failed to roll back S3 prefix '%s' after upload error", safe_prefix)
            raise

        return total_bytes

    def delete_object(self, key: str) -> bool:
        full_key = self._full_key(key)
        self._client.delete_object(Bucket=self._profile.bucket, Key=full_key)
        return True

    def delete_prefix(self, prefix: str) -> bool:
        """Delete all objects strictly under ``prefix``, rejecting empty/root/base-prefix calls."""
        safe_prefix = validate_deletable_prefix(prefix, root_prefix=self._profile.prefix)
        full_prefix = self._full_prefix(safe_prefix)
        # Double-check full prefix never collapses to empty or configured root prefix.
        if not full_prefix or full_prefix == "/":
            raise StorageKeyError("Refusing to delete empty or root S3 prefix.")
        if self._profile.prefix and full_prefix.rstrip("/") == self._profile.prefix:
            raise StorageKeyError(
                f"Refusing to delete configured root prefix '{self._profile.prefix}'."
            )

        deleted_any = False
        last_batch_keys: list[str] | None = None
        while True:
            resp = self._client.list_objects_v2(
                Bucket=self._profile.bucket,
                Prefix=full_prefix,
            )
            batch_keys = [
                {"Key": str(item["Key"])}
                for item in (resp.get("Contents") or [])
                if item.get("Key")
            ]
            if not batch_keys:
                break
            current_key_names = [entry["Key"] for entry in batch_keys]
            if last_batch_keys is not None and current_key_names == last_batch_keys:
                raise RuntimeError(
                    f"S3 delete_prefix stalled with unchanged keys under '{full_prefix}'."
                )
            last_batch_keys = current_key_names
            deleted_any = True
            for start in range(0, len(batch_keys), DELETE_BATCH_SIZE):
                chunk = batch_keys[start : start + DELETE_BATCH_SIZE]
                del_resp = self._client.delete_objects(
                    Bucket=self._profile.bucket,
                    Delete={"Objects": chunk, "Quiet": True},
                )
                errors = del_resp.get("Errors") if isinstance(del_resp, dict) else None
                if errors:
                    raise RuntimeError(f"Failed to delete S3 objects under '{full_prefix}': {errors[:3]}")
            if not resp.get("IsTruncated"):
                break
        return deleted_any

    def download_to_file(self, key: str, dest_path: Path) -> int:
        """Stream an S3 object directly to ``dest_path`` bypassing the local LRU cache."""
        full_key = self._full_key(key)
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        return self._download_to_path(full_key, dest_path)

    def _download_to_path(self, full_key: str, target_path: Path) -> int:
        try:
            resp = self._client.get_object(Bucket=self._profile.bucket, Key=full_key)
        except Exception as exc:
            if _is_not_found_error(exc):
                raise FileNotFoundError(f"S3 object not found: {full_key}") from exc
            raise
        body = resp["Body"]
        written = 0
        try:
            with target_path.open("wb") as handle:
                iter_chunks = getattr(body, "iter_chunks", None)
                if callable(iter_chunks):
                    for chunk in iter_chunks(chunk_size=STREAM_CHUNK_BYTES):
                        if chunk:
                            handle.write(chunk)
                            written += len(chunk)
                else:
                    data = body.read()
                    handle.write(data)
                    written = len(data)
        finally:
            close_fn = getattr(body, "close", None)
            if callable(close_fn):
                close_fn()
        return written

    @contextmanager
    def materialize_local_path(
        self,
        key: str,
        *,
        use_cache: bool = True,
    ) -> Iterator[Path]:
        normalized = normalize_relative_key(key)
        full_key = self._full_key(normalized)

        def _stat_etag() -> tuple[int | None, str | None]:
            obj_stat = self.stat(normalized)
            if obj_stat is None:
                return None, None
            return obj_stat.size, obj_stat.etag

        def _download(dest: Path) -> int:
            return self._download_to_path(full_key, dest)

        with self._object_cache.materialize(
            normalized,
            download_fn=_download,
            stat_fn=_stat_etag,
            use_cache=use_cache,
        ) as local_path:
            yield local_path

    def generate_presigned_get_url(
        self,
        key: str,
        *,
        content_type: str | None = None,
        download_filename: str | None = None,
        expires_in: int | None = None,
    ) -> str:
        """Sign a browser-facing GET URL using the dedicated public-endpoint client."""
        full_key = self._full_key(key)
        params: dict[str, Any] = {
            "Bucket": self._profile.bucket,
            "Key": full_key,
        }
        if content_type:
            params["ResponseContentType"] = content_type
        if download_filename:
            params["ResponseContentDisposition"] = build_content_disposition(download_filename)
        return str(
            self._presign_client.generate_presigned_url(
                "get_object",
                Params=params,
                ExpiresIn=expires_in or self._profile.presign_ttl_seconds,
            )
        )

    def resolve_media_target(
        self,
        key: str,
        *,
        content_type: str = "video/mp4",
        download_filename: str | None = None,
    ) -> MediaAccessTarget:
        normalized = normalize_relative_key(key)
        if self._profile.media_delivery_mode == "presigned":
            if not self.exists(normalized):
                raise FileNotFoundError(f"Media object not found: {normalized}")
            url = self.generate_presigned_get_url(
                normalized,
                content_type=content_type,
                download_filename=download_filename,
            )
            return MediaAccessTarget(
                mode="presigned",
                url=url,
                key=normalized,
                content_type=content_type,
            )

        # In proxy mode, open_range_stream() calls get_object directly (404 on missing key),
        # avoiding a redundant head_object round-trip on every Range request.
        return MediaAccessTarget(
            mode="proxy",
            key=normalized,
            content_type=content_type,
        )

    def open_range_stream(
        self,
        key: str,
        range_header: str | None = None,
        *,
        content_type: str | None = None,
    ) -> tuple[int, dict[str, str], Iterator[bytes]]:
        """Open a streaming S3 GET (optionally with HTTP Range) for App-proxy delivery."""
        full_key = self._full_key(key)
        kwargs: dict[str, Any] = {"Bucket": self._profile.bucket, "Key": full_key}
        if range_header and range_header.strip():
            kwargs["Range"] = range_header.strip()

        try:
            resp = self._client.get_object(**kwargs)
        except Exception as exc:
            if _is_invalid_range_error(exc):
                raise RangeNotSatisfiableError(f"Requested range not satisfiable for '{key}'.") from exc
            if _is_not_found_error(exc):
                raise FileNotFoundError(f"Media object not found: {key}") from exc
            raise

        status_code = 206 if resp.get("ContentRange") else 200
        headers: dict[str, str] = {
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=3600",
            "Content-Type": content_type or str(resp.get("ContentType") or guess_content_type(key)),
        }
        if resp.get("ContentLength") is not None:
            headers["Content-Length"] = str(int(resp["ContentLength"]))
        if resp.get("ContentRange"):
            headers["Content-Range"] = str(resp["ContentRange"])
        if resp.get("ETag"):
            headers["ETag"] = str(resp["ETag"])

        body = resp["Body"]

        def _iter_bytes() -> Iterator[bytes]:
            try:
                iter_chunks = getattr(body, "iter_chunks", None)
                if callable(iter_chunks):
                    for chunk in iter_chunks(chunk_size=STREAM_CHUNK_BYTES):
                        if chunk:
                            yield bytes(chunk)
                else:
                    data = body.read()
                    if data:
                        yield bytes(data)
            finally:
                close_fn = getattr(body, "close", None)
                if callable(close_fn):
                    close_fn()

        return status_code, headers, _iter_bytes()
