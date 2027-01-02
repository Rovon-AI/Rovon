"""Unit and PostgreSQL integration tests for S3StorageBackend, profiles, and media delivery."""

from __future__ import annotations

import builtins
import io
import json
import os
import tempfile
import unittest
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest.mock import patch

from rovon_server.database import Dataset, Episode, User
from rovon_server.storage_backend import StorageConfigurationError, StorageKeyError
from rovon_server.storage_object_cache import LocalObjectCache
from rovon_server.storage_s3 import RangeNotSatisfiableError, S3StorageBackend
from rovon_server.storage_s3_profiles import (
    S3ProfileConfig,
    build_botocore_config_kwargs,
    build_content_disposition,
    build_s3_clients,
    guess_content_type,
    load_s3_profile_from_env,
)
from rovon_server.teams import create_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase


class _FakeClientError(Exception):
    def __init__(self, code: str, status_code: int) -> None:
        super().__init__(code)
        self.response = {
            "Error": {"Code": code},
            "ResponseMetadata": {"HTTPStatusCode": status_code},
        }


class _FakeS3Client:
    """Minimal deterministic in-memory S3 client stub for contract and API tests."""

    def __init__(self, *, public_endpoint: str = "https://cdn.example.test", fail_on_upload_substring: str | None = None) -> None:
        self.objects: dict[str, tuple[bytes, str, str]] = {}
        self.upload_calls: list[dict[str, Any]] = []
        self.public_endpoint = public_endpoint
        self.fail_on_upload_substring = fail_on_upload_substring

    def head_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        del Bucket
        item = self.objects.get(Key)
        if item is None:
            raise _FakeClientError("404", 404)
        data, content_type, etag = item
        return {
            "ContentLength": len(data),
            "ContentType": content_type,
            "ETag": etag,
            "LastModified": datetime.now(UTC),
        }

    def put_object(self, Bucket: str, Key: str, Body: bytes, ContentType: str = "application/octet-stream") -> dict[str, Any]:
        del Bucket
        self.objects[Key] = (bytes(Body), ContentType, f'"{len(Body):x}"')
        return {"ETag": self.objects[Key][2]}

    def upload_file(self, Filename: str, Bucket: str, Key: str, ExtraArgs: dict[str, Any] | None = None) -> None:
        del Bucket
        if self.fail_on_upload_substring and self.fail_on_upload_substring in Key:
            raise RuntimeError(f"Simulated upload failure for {Key}")
        data = Path(Filename).read_bytes()
        content_type = (ExtraArgs or {}).get("ContentType", "application/octet-stream")
        self.objects[Key] = (data, content_type, f'"{len(data):x}"')
        self.upload_calls.append({"key": Key, "extra_args": dict(ExtraArgs or {})})

    def get_object(self, Bucket: str, Key: str, Range: str | None = None) -> dict[str, Any]:
        del Bucket
        item = self.objects.get(Key)
        if item is None:
            raise _FakeClientError("NoSuchKey", 404)
        data, content_type, etag = item
        if Range:
            if not Range.startswith("bytes="):
                raise _FakeClientError("InvalidRange", 416)
            start_s, _, end_s = Range[6:].partition("-")
            start = int(start_s) if start_s else 0
            end = int(end_s) if end_s else len(data) - 1
            if start >= len(data) or start > end:
                raise _FakeClientError("InvalidRange", 416)
            end = min(end, len(data) - 1)
            sliced = data[start : end + 1]
            return {
                "Body": io.BytesIO(sliced),
                "ContentLength": len(sliced),
                "ContentRange": f"bytes {start}-{end}/{len(data)}",
                "ContentType": content_type,
                "ETag": etag,
            }
        return {
            "Body": io.BytesIO(data),
            "ContentLength": len(data),
            "ContentType": content_type,
            "ETag": etag,
        }

    def list_objects_v2(self, Bucket: str, Prefix: str = "", ContinuationToken: str | None = None) -> dict[str, Any]:
        del Bucket, ContinuationToken
        matching = sorted(k for k in self.objects if k.startswith(Prefix))
        return {
            "Contents": [{"Key": k, "Size": len(self.objects[k][0])} for k in matching],
            "IsTruncated": False,
        }

    def delete_object(self, Bucket: str, Key: str) -> dict[str, Any]:
        del Bucket
        self.objects.pop(Key, None)
        return {}

    def delete_objects(self, Bucket: str, Delete: dict[str, Any]) -> dict[str, Any]:
        del Bucket
        for obj in Delete.get("Objects") or []:
            self.objects.pop(str(obj["Key"]), None)
        return {}

    def generate_presigned_url(self, ClientMethod: str, Params: dict[str, Any], ExpiresIn: int) -> str:
        del ClientMethod
        return f"{self.public_endpoint}/{Params['Bucket']}/{Params['Key']}?expires={ExpiresIn}"


def _make_profile(
    *,
    prefix: str = "rovon/prod",
    delivery_mode: str = "presigned",
    public_endpoint: str = "https://public.seaweed.test",
) -> S3ProfileConfig:
    return S3ProfileConfig(
        provider="seaweedfs",
        bucket="rovon-bucket",
        prefix=prefix,
        region="us-east-1",
        endpoint_url="http://seaweedfs:8333",
        public_endpoint_url=public_endpoint,
        addressing_style="path",
        access_key_id="ak",
        secret_access_key="sk",
        session_token=None,
        request_checksum_calculation="when_required",
        response_checksum_validation="when_required",
        media_delivery_mode=delivery_mode,  # type: ignore[arg-type]
        presign_ttl_seconds=900,
        object_cache_max_bytes=1024 * 1024,
    )


class S3ProfileAndHelpersTests(unittest.TestCase):
    """Verify provider presets, 2-client config, missing boto3 error, and RFC 5987 headers."""

    def test_provider_presets_and_public_endpoint(self) -> None:
        with patch.dict(
            os.environ,
            {
                "ROVON_S3_PROVIDER": "r2",
                "ROVON_S3_BUCKET": "my-r2",
                "ROVON_S3_PREFIX": "/rovon//demo/",
                "ROVON_S3_ENDPOINT_URL": "https://acct.r2.cloudflarestorage.com/",
            },
            clear=True,
        ):
            r2 = load_s3_profile_from_env()
        self.assertEqual(r2.region, "auto")
        self.assertEqual(r2.prefix, "rovon/demo")
        self.assertEqual(r2.addressing_style, "path")
        self.assertEqual(r2.request_checksum_calculation, "when_required")
        self.assertEqual(r2.response_checksum_validation, "when_required")
        cfg = build_botocore_config_kwargs(r2)
        self.assertEqual(cfg["request_checksum_calculation"], "when_required")

        with patch.dict(
            os.environ,
            {
                "ROVON_S3_PROVIDER": "seaweedfs",
                "ROVON_S3_BUCKET": "sw-bucket",
                "ROVON_S3_ENDPOINT_URL": "http://seaweedfs:8333",
                "ROVON_S3_PUBLIC_ENDPOINT_URL": "http://localhost:8333/",
                "ROVON_MEDIA_DELIVERY_MODE": "proxy",
            },
            clear=True,
        ):
            sw = load_s3_profile_from_env()
        self.assertEqual(sw.endpoint_url, "http://seaweedfs:8333")
        self.assertEqual(sw.public_endpoint_url, "http://localhost:8333")
        self.assertEqual(sw.media_delivery_mode, "proxy")

        with patch.dict(
            os.environ,
            {
                "ROVON_S3_PROVIDER": "s3",
                "ROVON_S3_BUCKET": "aws-bucket",
                "ROVON_S3_REGION": "ap-northeast-1",
            },
            clear=True,
        ):
            s3 = load_s3_profile_from_env()
        self.assertEqual(s3.addressing_style, "virtual")
        self.assertIsNone(s3.endpoint_url)

        with patch.dict(
            os.environ,
            {
                "ROVON_S3_PROVIDER": "minio",
                "ROVON_S3_BUCKET": "minio-bucket",
            },
            clear=True,
        ):
            with self.assertRaises(StorageConfigurationError):
                load_s3_profile_from_env()

    def test_build_s3_clients_creates_distinct_presign_client_and_guards_missing_boto3(self) -> None:
        profile = _make_profile()
        internal_client, presign_client = build_s3_clients(profile)
        self.assertIsNot(internal_client, presign_client)
        self.assertEqual(internal_client.meta.endpoint_url, "http://seaweedfs:8333")
        self.assertEqual(presign_client.meta.endpoint_url, "https://public.seaweed.test")

        real_import = builtins.__import__

        def _block_boto3(name: str, *args: Any, **kwargs: Any) -> Any:
            if name == "boto3":
                raise ImportError("No module named 'boto3'")
            return real_import(name, *args, **kwargs)

        with patch("builtins.__import__", side_effect=_block_boto3):
            with self.assertRaises(StorageConfigurationError):
                build_s3_clients(profile)

    def test_content_type_and_rfc5987_content_disposition(self) -> None:
        self.assertEqual(guess_content_type("cam.mp4"), "video/mp4")
        self.assertEqual(guess_content_type("export.zip"), "application/zip")
        self.assertEqual(guess_content_type("ep.parquet"), "application/octet-stream")
        self.assertEqual(guess_content_type("info.json"), "application/json")

        header_ja = build_content_disposition("データセット_01.zip")
        self.assertIn("attachment;", header_ja)
        self.assertIn('filename="01.zip"', header_ja)
        self.assertIn("filename*=UTF-8''", header_ja)


class S3StorageBackendContractTests(unittest.TestCase):
    """Contract tests for S3StorageBackend using an in-memory S3 client stub."""

    def test_upload_rollback_delete_guard_and_materialize(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_s3_be_") as tmp:
            root = Path(tmp)
            ds_dir = root / "ds_src"
            (ds_dir / "meta").mkdir(parents=True)
            (ds_dir / "meta" / "info.json").write_bytes(b'{"fps":30}')
            (ds_dir / "clip.mp4").write_bytes(b"0123456789abcdef")

            client = _FakeS3Client(public_endpoint="http://internal:8333")
            presign_client = _FakeS3Client(public_endpoint="http://localhost:8333")
            cache = LocalObjectCache(max_bytes=1024, cache_dir=root / "cache")
            backend = S3StorageBackend(
                _make_profile(),
                client=client,
                presign_client=presign_client,
                object_cache=cache,
            )

            uploaded_bytes = backend.upload_directory(ds_dir, "team-1/ds-1")
            self.assertEqual(uploaded_bytes, len(b'{"fps":30}') + len(b"0123456789abcdef"))
            self.assertEqual(
                backend.list_keys("team-1/ds-1"),
                ["team-1/ds-1/clip.mp4", "team-1/ds-1/meta/info.json"],
            )
            self.assertEqual(client.objects["rovon/prod/team-1/ds-1/clip.mp4"][1], "video/mp4")

            # Presign uses the public-endpoint client, not the internal client.
            target = backend.resolve_media_target("team-1/ds-1/clip.mp4")
            self.assertEqual(target.mode, "presigned")
            assert target.url is not None
            self.assertTrue(target.url.startswith("http://localhost:8333/"))

            # materialize_local_path preserves extension and supports cache bypass.
            with backend.materialize_local_path("team-1/ds-1/clip.mp4") as p_cached:
                self.assertTrue(p_cached.name.endswith(".mp4"))
                self.assertEqual(p_cached.read_bytes(), b"0123456789abcdef")

            # delete_prefix rejects empty, root, and base prefix itself.
            for bad_prefix in ("", "/", "rovon/prod", "/rovon/prod/"):
                with self.assertRaises(StorageKeyError):
                    backend.delete_prefix(bad_prefix)

            # Mid-upload failure rolls back uploaded objects under that prefix.
            failing_client = _FakeS3Client(fail_on_upload_substring="clip.mp4")
            failing_be = S3StorageBackend(_make_profile(), client=failing_client, object_cache=cache)
            with self.assertRaises(RuntimeError):
                failing_be.upload_directory(ds_dir, "team-1/ds-fail")
            self.assertEqual(failing_be.list_keys("team-1/ds-fail"), [])

            # Range errors map cleanly.
            with self.assertRaises(RangeNotSatisfiableError):
                backend.open_range_stream("team-1/ds-1/clip.mp4", "bytes=999-1000")


class S3MediaAndImportIntegrationTests(PostgreSQLTransactionTestCase):
    """PostgreSQL SAVEPOINT API tests for S3 media delivery, scan guard, and local copy import."""

    def _setup_user_and_dataset(self, username: str) -> tuple[User, uuid.UUID, str, str]:
        self.authenticate_test_user(username=username)
        user = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert user is not None
        team_id = uuid.UUID(create_team(self.db, user, "S3 Team").id)
        dataset_id = f"s3-ds-{uuid.uuid4().hex[:8]}"
        rel_video = "videos/observation.images.top/chunk-000/file-000.mp4"
        ds_root = f"{team_id}/{dataset_id}"
        ds = Dataset(
            id=dataset_id,
            name=dataset_id,
            team_id=team_id,
            created_by=user.id,
            root_path=ds_root,
            codebase_version="v3.0",
            robot_type="so100",
            fps=30,
            total_episodes=1,
            total_frames=10,
            total_tasks=0,
            chunks_size=1000,
            data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
            video_path_template="videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
            cameras_json=json.dumps([{"key": "observation.images.top", "label": "Top"}]),
            storage_bytes=16,
            updated_at=datetime.now(UTC).isoformat(),
        )
        self.db.add(ds)
        ep = Episode(
            id=f"{dataset_id}:0",
            dataset_id=dataset_id,
            episode_index=0,
            length=10,
            duration_s=10 / 30,
            tasks_json="[]",
            task_summary="",
            data_chunk_index=0,
            data_file_index=0,
            data_relative_path="data/chunk-000/file-000.parquet",
            dataset_from_index=0,
            dataset_to_index=10,
            video_segments_json=json.dumps(
                [
                    {
                        "camera_key": "observation.images.top",
                        "relative_path": rel_video,
                        "from_timestamp": 0.0,
                        "to_timestamp": 0.33,
                    }
                ]
            ),
            is_deleted=False,
        )
        self.db.add(ep)
        self.db.flush()
        return user, team_id, dataset_id, f"{ds_root}/{rel_video}"

    def test_s3_presigned_and_proxy_video_delivery_and_auth_boundaries(self) -> None:
        _user, _team_id, dataset_id, rel_video_key = self._setup_user_and_dataset("S3MediaUser")
        video_bytes = b"0123456789abcdef"

        internal = _FakeS3Client(public_endpoint="http://seaweedfs:8333")
        public = _FakeS3Client(public_endpoint="http://localhost:8333")
        internal.put_object("rovon-bucket", f"rovon/prod/{rel_video_key}", video_bytes, "video/mp4")

        presigned_be = S3StorageBackend(
            _make_profile(delivery_mode="presigned", public_endpoint="http://localhost:8333"),
            client=internal,
            presign_client=public,
        )
        url_path = f"/api/datasets/{dataset_id}/videos/observation.images.top/0/0"

        with patch("rovon_server.media_router.get_storage_backend", return_value=presigned_be):
            status, headers, _body = self.request("GET", url_path)
            self.assertEqual(status, 302)
            self.assertTrue(headers["location"].startswith("http://localhost:8333/rovon-bucket/"))
            self.assertEqual(headers["cache-control"], "private, no-store")

            # Unauthenticated request is rejected with 401.
            saved_cookie = self._auth_cookie_header
            self._auth_cookie_header = None
            try:
                unauth_status, _, _ = self.request("GET", url_path)
                self.assertEqual(unauth_status, 401)
            finally:
                self._auth_cookie_header = saved_cookie

            # Another user cannot see this team's dataset (404).
            _, other_headers = self.register_extra_user("S3OtherUser")
            other_status, _, _ = self.request("GET", url_path, headers=other_headers)
            self.assertEqual(other_status, 404)

        proxy_be = S3StorageBackend(
            _make_profile(delivery_mode="proxy"),
            client=internal,
            presign_client=public,
        )
        with patch("rovon_server.media_router.get_storage_backend", return_value=proxy_be):
            status, headers, body = self.request("GET", url_path, headers={"range": "bytes=2-5"})
            self.assertEqual(status, 206)
            self.assertEqual(body, b"2345")
            self.assertEqual(headers["content-range"], "bytes 2-5/16")
            self.assertEqual(headers["accept-ranges"], "bytes")
            self.assertIn("etag", headers)

            bad_status, _, _ = self.request("GET", url_path, headers={"range": "bytes=99-100"})
            self.assertEqual(bad_status, 416)

    def test_s3_scan_rejected_and_local_import_guards_and_rollback(self) -> None:
        user, team_id, _dataset_id, _ = self._setup_user_and_dataset("S3ImportUser")
        client = _FakeS3Client()
        s3_be = S3StorageBackend(_make_profile(), client=client)

        with patch("rovon_server.dataset_router.get_storage_backend", return_value=s3_be):
            status, _, _ = self.request("POST", "/api/scan")
            self.assertEqual(status, 400)

        with tempfile.TemporaryDirectory(prefix="rovon_s3_imp_") as tmp:
            src = Path(tmp) / "src_ds"
            (src / "meta").mkdir(parents=True)
            info = {
                "codebase_version": "v3.0",
                "robot_type": "so100",
                "fps": 30,
                "total_episodes": 0,
                "total_frames": 0,
                "total_tasks": 0,
                "chunks_size": 1000,
                "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
                "features": {"observation.state": {"dtype": "float32", "shape": [1]}},
            }
            (src / "meta" / "info.json").write_text(json.dumps(info), encoding="utf-8")

            # link mode is rejected in S3 mode.
            with patch("rovon_server.importer.get_storage_backend", return_value=s3_be):
                from rovon_server.importer import ImportValidationError, prepare_local_dataset_import

                with self.assertRaises(ImportValidationError):
                    prepare_local_dataset_import(
                        str(src),
                        mode="link",
                        datasets_dir=Path(tmp) / "datasets",
                        team_id=team_id,
                    )

            # DB indexing failure rolls back uploaded S3 prefix.
            with (
                patch.dict(os.environ, {"ROVON_LOCAL_IMPORT_ALLOWED_ROOTS": str(tmp)}, clear=False),
                patch("rovon_server.importer.get_storage_backend", return_value=s3_be),
                patch("rovon_server.importer.validate_episodes_and_media", return_value=[]),
            ):
                from rovon_server.importer import index_staged_dataset_import, prepare_local_dataset_import

                staged = prepare_local_dataset_import(
                    str(src),
                    mode="copy",
                    datasets_dir=Path(tmp) / "datasets",
                    team_id=team_id,
                )
                assert staged.storage_key is not None
                self.assertTrue(len(s3_be.list_keys(staged.storage_key)) >= 1)

                with patch(
                    "rovon_server.importer.index_single_dataset",
                    side_effect=RuntimeError("boom"),
                ):
                    with self.assertRaises(ImportValidationError):
                        index_staged_dataset_import(
                            staged,
                            session=self.db,
                            team_id=team_id,
                            created_by=user.id,
                        )
                self.assertEqual(s3_be.list_keys(staged.storage_key), [])
