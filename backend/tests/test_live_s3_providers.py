"""Opt-in live integration tests against real S3-compatible servers (SeaweedFS / MinIO).

Run with ``ROVON_LIVE_S3_TESTS=1`` and standard ``ROVON_S3_*`` environment variables pointing
at a running test bucket (see ``docs/setup-and-env.md``). Skipped automatically in normal CI.
"""

from __future__ import annotations

import io
import json
import os
import shutil
import tempfile
import unittest
import urllib.error
import urllib.request
import uuid
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch
from urllib.parse import urlparse

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
from sqlalchemy import select

from rovon_server.authorization import authorize_dataset_access
from rovon_server.database import CuratedEpisode, Dataset, ExportJob, User
from rovon_server.export_artifacts import store_export_zip_artifact
from rovon_server.export_jobs import EXPORT_JOB_TTL_SECONDS
from rovon_server.exporter import export_dataset_zip
from rovon_server.storage_backend import (
    STORAGE_BACKEND_ENV,
    StorageKeyError,
    get_storage_backend,
    reset_storage_backend_cache,
)
from rovon_server.storage_s3 import S3StorageBackend
from rovon_server.team_datasets import delete_dataset
from rovon_server.teams import create_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_s3_full_coverage import _create_tiny_mp4_bytes, _create_tiny_parquet_bytes
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_s3_full_coverage import _create_tiny_mp4_bytes, _create_tiny_parquet_bytes

LIVE_TESTS_ENABLED = os.getenv("ROVON_LIVE_S3_TESTS") == "1"
CAMERA_KEY = "observation.images.top"
MULTIPART_TEST_BYTES = 6 * 1024 * 1024  # 6 MiB (> 5 MiB S3 multipart threshold)


def _http_get(
    url: str,
    *,
    headers: dict[str, str] | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, headers=headers or {}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            return int(resp.status), hdrs, resp.read()
    except urllib.error.HTTPError as exc:
        hdrs = {k.lower(): v for k, v in (exc.headers.items() if exc.headers else [])}
        return int(exc.code), hdrs, exc.read()


def _create_minimal_lerobot_v3_dir(root: Path, *, num_frames: int = 10, fps: int = 30) -> bytes:
    """Create a valid minimal LeRobot v3.0 dataset directory and return its MP4 bytes."""
    meta_dir = root / "meta"
    ep_dir = meta_dir / "episodes" / "chunk-000"
    data_dir = root / "data" / "chunk-000"
    vid_dir = root / "videos" / CAMERA_KEY / "chunk-000"
    ep_dir.mkdir(parents=True, exist_ok=True)
    data_dir.mkdir(parents=True, exist_ok=True)
    vid_dir.mkdir(parents=True, exist_ok=True)

    mp4_bytes = _create_tiny_mp4_bytes(vid_dir / "file-000.mp4", num_frames=num_frames, fps=fps)
    _create_tiny_parquet_bytes(data_dir / "file-000.parquet", num_frames=num_frames, fps=fps)

    tasks_df = pd.DataFrame({"task_index": [0]}, index=["pick block"])
    tasks_df.to_parquet(meta_dir / "tasks.parquet")

    duration_s = float(num_frames) / float(fps)
    ep_table = pa.table(
        {
            "episode_index": pa.array([0], type=pa.int64()),
            "length": pa.array([num_frames], type=pa.int64()),
            "tasks": pa.array([["pick block"]], type=pa.list_(pa.string())),
            "data/chunk_index": pa.array([0], type=pa.int64()),
            "data/file_index": pa.array([0], type=pa.int64()),
            "dataset_from_index": pa.array([0], type=pa.int64()),
            "dataset_to_index": pa.array([num_frames], type=pa.int64()),
            f"videos/{CAMERA_KEY}/chunk_index": pa.array([0], type=pa.int64()),
            f"videos/{CAMERA_KEY}/file_index": pa.array([0], type=pa.int64()),
            f"videos/{CAMERA_KEY}/from_timestamp": pa.array([0.0], type=pa.float64()),
            f"videos/{CAMERA_KEY}/to_timestamp": pa.array([duration_s], type=pa.float64()),
        }
    )
    pq.write_table(ep_table, ep_dir / "file-000.parquet")

    info = {
        "codebase_version": "v3.0",
        "robot_type": "so100",
        "fps": fps,
        "total_episodes": 1,
        "total_frames": num_frames,
        "total_tasks": 1,
        "chunks_size": 1000,
        "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
        "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
        "features": {
            "observation.state": {"dtype": "float32", "shape": [2], "names": ["j0", "j1"]},
            "action": {"dtype": "float32", "shape": [2], "names": ["a0", "a1"]},
            CAMERA_KEY: {
                "dtype": "video",
                "shape": [48, 64, 3],
                "names": ["height", "width", "channels"],
                "info": {
                    "video.fps": fps,
                    "video.codec": "h264",
                    "video.pix_fmt": "yuv420p",
                    "video.height": 48,
                    "video.width": 64,
                },
            },
        },
    }
    (meta_dir / "info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
    return mp4_bytes


@unittest.skipUnless(LIVE_TESTS_ENABLED, "Set ROVON_LIVE_S3_TESTS=1 to run live S3 server tests")
class LiveS3ProviderIntegrationTests(PostgreSQLTransactionTestCase):
    """End-to-end tests against a live SeaweedFS or MinIO S3 endpoint."""

    def setUp(self) -> None:
        super().setUp()
        self._tmp_root = Path(tempfile.mkdtemp(prefix="rovon_live_s3_"))
        self.addCleanup(lambda: shutil.rmtree(self._tmp_root, ignore_errors=True))
        self._cache_dir = self._tmp_root / "cache"
        self._datasets_dir = self._tmp_root / "datasets"
        self._cache_dir.mkdir(parents=True, exist_ok=True)
        self._datasets_dir.mkdir(parents=True, exist_ok=True)

        self._env_patch = patch.dict(
            os.environ,
            {
                STORAGE_BACKEND_ENV: "s3",
                "ROVON_CACHE_DIR": str(self._cache_dir),
                "ROVON_DATASETS_DIR": str(self._datasets_dir),
            },
            clear=False,
        )
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)
        reset_storage_backend_cache()
        self._created_prefixes: list[str] = []
        self.addCleanup(self._cleanup_s3_prefixes)
        self.addCleanup(reset_storage_backend_cache)

    def tearDown(self) -> None:
        reset_storage_backend_cache()
        super().tearDown()

    def _cleanup_s3_prefixes(self) -> None:
        reset_storage_backend_cache()
        try:
            backend = get_storage_backend()
        except Exception:
            return
        if not isinstance(backend, S3StorageBackend):
            return
        for prefix in self._created_prefixes:
            try:
                backend.delete_prefix(prefix)
            except Exception:
                pass

    def _live_backend(self, *, delivery_mode: str = "presigned") -> S3StorageBackend:
        os.environ["ROVON_MEDIA_DELIVERY_MODE"] = delivery_mode
        reset_storage_backend_cache()
        backend = get_storage_backend()
        self.assertIsInstance(backend, S3StorageBackend)
        assert isinstance(backend, S3StorageBackend)
        return backend

    def test_live_backend_contract_multipart_metadata_and_prefix_guards(self) -> None:
        backend = self._live_backend(delivery_mode="presigned")
        run_prefix = f"live-contract-{uuid.uuid4().hex[:10]}"
        self._created_prefixes.append(run_prefix)

        # Basic CRUD & stat
        small_key = f"{run_prefix}/hello.txt"
        self.assertFalse(backend.exists(small_key))
        self.assertIsNone(backend.stat(small_key))
        backend.write_bytes(small_key, b"hello-s3", content_type="text/plain; charset=utf-8")
        self.assertTrue(backend.exists(small_key))
        self.assertEqual(backend.read_bytes(small_key), b"hello-s3")
        st = backend.stat(small_key)
        self.assertIsNotNone(st)
        assert st is not None
        self.assertEqual(st.size, 8)
        self.assertTrue(bool(st.etag))

        # Safety guards against empty/root/base-prefix deletion
        for forbidden in ("", "/", backend.profile.prefix):
            with self.assertRaises(StorageKeyError):
                backend.delete_prefix(forbidden)

        # Listing > 20 objects and delete_prefix
        bulk_prefix = f"{run_prefix}/bulk"
        expected_keys: list[str] = []
        for idx in range(25):
            k = f"{bulk_prefix}/item-{idx:02d}.bin"
            backend.write_bytes(k, f"payload-{idx}".encode("ascii"))
            expected_keys.append(k)
        listed = backend.list_keys(bulk_prefix)
        self.assertEqual(listed, sorted(expected_keys))
        self.assertTrue(backend.delete_object(expected_keys[0]))
        self.assertFalse(backend.exists(expected_keys[0]))
        self.assertTrue(backend.delete_prefix(bulk_prefix))
        self.assertEqual(backend.list_keys(bulk_prefix), [])

        # ~6 MiB multipart upload & readback (verifies checksum header compatibility)
        big_path = self._tmp_root / "six_mib.bin"
        big_payload = (b"RovonS3Multipart" * (MULTIPART_TEST_BYTES // 16))
        big_path.write_bytes(big_payload)
        big_key = f"{run_prefix}/big.bin"
        uploaded_size = backend.upload_file(big_path, big_key)
        self.assertEqual(uploaded_size, len(big_payload))
        self.assertEqual(backend.read_bytes(big_key), big_payload)

        # Content-Type & RFC 5987 Content-Disposition check via head_object
        mp4_path = self._tmp_root / "sample.mp4"
        mp4_bytes = _create_tiny_mp4_bytes(mp4_path, num_frames=4, fps=30)
        mp4_key = f"{run_prefix}/sample.mp4"
        backend.upload_file(mp4_path, mp4_key, content_type="video/mp4")
        mp4_head = backend._client.head_object(
            Bucket=backend.profile.bucket,
            Key=backend._full_key(mp4_key),
        )
        self.assertEqual(mp4_head["ContentType"], "video/mp4")

        zip_path = self._tmp_root / "sample.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.writestr("meta/test.txt", b"ok")
        zip_key = f"{run_prefix}/jp.zip"
        backend.upload_file(
            zip_path,
            zip_key,
            content_type="application/zip",
            download_filename="テスト_動画.zip",
        )
        zip_head = backend._client.head_object(
            Bucket=backend.profile.bucket,
            Key=backend._full_key(zip_key),
        )
        self.assertEqual(zip_head["ContentType"], "application/zip")
        cd = str(zip_head.get("ContentDisposition", ""))
        self.assertIn("filename*=UTF-8''", cd)
        self.assertIn("%E3%83%86%E3%82%B9%E3%83%88", cd)

        # 2-client presigned URL signing & HTTP Range fetch
        public_ep = os.getenv("ROVON_S3_PUBLIC_ENDPOINT_URL")
        if public_ep:
            expected_netloc = urlparse(public_ep).netloc
        else:
            expected_netloc = urlparse(str(backend.profile.endpoint_url)).netloc
        presigned_url = backend.generate_presigned_get_url(mp4_key, content_type="video/mp4")
        self.assertEqual(urlparse(presigned_url).netloc, expected_netloc)

        st_full, _hdrs_full, body_full = _http_get(presigned_url)
        self.assertEqual(st_full, 200)
        self.assertEqual(body_full, mp4_bytes)

        st_rng, hdrs_rng, body_rng = _http_get(presigned_url, headers={"Range": "bytes=0-63"})
        self.assertEqual(st_rng, 206)
        self.assertEqual(body_rng, mp4_bytes[:64])
        self.assertTrue(hdrs_rng.get("content-range", "").startswith(f"bytes 0-63/{len(mp4_bytes)}"))

    def test_live_full_studio_export_storage_move_and_delete(self) -> None:
        self.authenticate_test_user(username=f"LiveS3User{uuid.uuid4().hex[:6]}")
        user = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert user is not None
        team1_id = uuid.UUID(create_team(self.db, user, "Live S3 Team 1").id)
        team2_id = uuid.UUID(create_team(self.db, user, "Live S3 Team 2").id)

        src_dir = self._tmp_root / "src_lerobot_ds"
        mp4_bytes = _create_minimal_lerobot_v3_dir(src_dir, num_frames=10, fps=30)

        # 1. Start in presigned mode; scan and local link must be rejected.
        backend = self._live_backend(delivery_mode="presigned")
        st_scan, _, _ = self.request("POST", "/api/scan")
        self.assertEqual(st_scan, 400)

        st_link, _, _ = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={
                "source_path": str(src_dir),
                "mode": "link",
                "dataset_name": "live_link_reject",
                "team_id": str(team1_id),
            },
        )
        self.assertEqual(st_link, 400)

        # 2. Local copy import uploads dataset into live S3 bucket (requires explicit allowlist in S3 mode).
        ds_name = f"live_ds_{uuid.uuid4().hex[:8]}"
        with patch.dict(
            os.environ,
            {"ROVON_LOCAL_IMPORT_ALLOWED_ROOTS": str(self._tmp_root)},
            clear=False,
        ):
            st_imp, _, body_imp = self.request(
                "POST",
                "/api/datasets/import-local",
                json_body={
                    "source_path": str(src_dir),
                    "mode": "copy",
                    "dataset_name": ds_name,
                    "team_id": str(team1_id),
                },
            )
        self.assertEqual(st_imp, 200, body_imp.decode("utf-8", errors="replace"))
        imp_payload = json.loads(body_imp)
        dataset_id = str(imp_payload["dataset_id"])

        ds_row = self.db.get(Dataset, dataset_id)
        self.assertIsNotNone(ds_row)
        assert ds_row is not None
        root_key = ds_row.root_path
        self._created_prefixes.append(root_key)
        self.assertGreater(int(ds_row.storage_bytes or 0), 0)
        uploaded_keys = backend.list_keys(root_key)
        self.assertTrue(any(k.endswith("meta/info.json") for k in uploaded_keys))
        self.assertTrue(any(k.endswith(".mp4") for k in uploaded_keys))
        self.assertTrue(any(k.endswith(".parquet") for k in uploaded_keys))

        ce = self.db.scalar(select(CuratedEpisode).where(CuratedEpisode.dataset_id == dataset_id))
        self.assertIsNotNone(ce)
        assert ce is not None
        ce_id = str(ce.id)

        # 3. Video streaming in presigned mode (302 -> real HTTP Range 206).
        st_vid_pre, hdrs_vid_pre, _ = self.request(
            "GET", f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0"
        )
        self.assertEqual(st_vid_pre, 302)
        self.assertEqual(hdrs_vid_pre.get("cache-control"), "private, no-store")
        signed_video_url = hdrs_vid_pre["location"]
        st_s3_rng, _hdrs_s3_rng, body_s3_rng = _http_get(
            signed_video_url, headers={"Range": "bytes=0-127"}
        )
        self.assertEqual(st_s3_rng, 206)
        self.assertEqual(body_s3_rng, mp4_bytes[:128])

        # 4. Switch to proxy mode and verify 206, 304, 416, and HEAD 200.
        self._live_backend(delivery_mode="proxy")
        st_prx_rng, hdrs_prx_rng, body_prx_rng = self.request(
            "GET",
            f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0",
            headers={"range": "bytes=0-127"},
        )
        self.assertEqual(st_prx_rng, 206)
        self.assertEqual(body_prx_rng, mp4_bytes[:128])
        etag = hdrs_prx_rng["etag"]

        st_prx_304, _, _ = self.request(
            "GET",
            f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0",
            headers={"if-none-match": etag},
        )
        self.assertEqual(st_prx_304, 304)

        st_prx_416, _, _ = self.request(
            "GET",
            f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0",
            headers={"range": f"bytes={len(mp4_bytes) + 100}-{len(mp4_bytes) + 200}"},
        )
        self.assertEqual(st_prx_416, 416)

        st_head, hdrs_head, _ = self.request(
            "HEAD", f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0"
        )
        self.assertEqual(st_head, 200)
        self.assertEqual(int(hdrs_head["content-length"]), len(mp4_bytes))

        # 5. Studio endpoints (frame + 304, episode frame, sprite, TLB1, telemetry, preview).
        st_f, hdrs_f, body_f = self.request(
            "GET", f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0/frame?t=0.0&w=160"
        )
        self.assertEqual(st_f, 200)
        self.assertEqual(hdrs_f["content-type"], "image/jpeg")
        self.assertGreater(len(body_f), 50)
        st_f304, _, _ = self.request(
            "GET",
            f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0/frame?t=0.0&w=160",
            headers={"if-none-match": hdrs_f["etag"]},
        )
        self.assertEqual(st_f304, 304)

        st_ef, hdrs_ef, _ = self.request("GET", f"/api/episodes/{ce_id}/frame/{CAMERA_KEY}?w=160")
        self.assertEqual(st_ef, 200)
        self.assertEqual(hdrs_ef["content-type"], "image/jpeg")

        st_sp, hdrs_sp, body_sp = self.request(
            "GET", f"/api/datasets/{dataset_id}/sprites/{CAMERA_KEY}/0"
        )
        self.assertEqual(st_sp, 200)
        self.assertIn(hdrs_sp["content-type"], ("image/webp", "image/jpeg"))
        self.assertGreater(len(body_sp), 50)

        st_tb, _, body_tb = self.request("GET", f"/api/datasets/{dataset_id}/telemetry/blocks/0")
        self.assertEqual(st_tb, 200)
        self.assertTrue(body_tb.startswith(b"TLB1"))

        st_tel, _, body_tel = self.request("GET", f"/api/episodes/{ce_id}/telemetry")
        self.assertEqual(st_tel, 200)
        tel_json = json.loads(body_tel)
        self.assertEqual(tel_json["total_frames"], 10)
        self.assertEqual(len(tel_json["state_series"]), 2)

        st_ep, _, body_ep = self.request("GET", f"/api/episodes/{ce_id}?include_preview=true")
        self.assertEqual(st_ep, 200)
        ep_json = json.loads(body_ep)
        self.assertEqual(len(ep_json["preview_rows"]), 10)

        # 6. Export ZIP from live S3 -> store artifact in live _exports/ -> download in both modes.
        temp_dir, zip_path, _filename = export_dataset_zip(dataset_id, session=self.db)
        job_id = uuid.uuid4().hex
        jp_filename = "日本語_export.zip"
        try:
            art_backend, art_key, art_size = store_export_zip_artifact(job_id, zip_path, jp_filename)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)
        self.assertEqual(art_backend, "s3")
        self._created_prefixes.append(f"_exports/{job_id}")
        self.assertGreater(art_size, 0)

        now = datetime.now(UTC)
        self.db.add(
            ExportJob(
                id=job_id,
                dataset_id=dataset_id,
                team_id=team1_id,
                created_by=user.id,
                target="zip",
                status="completed",
                stage="completed",
                progress_percent=100,
                processed_episodes=1,
                total_episodes=1,
                total_shards=1,
                download_filename=jp_filename,
                artifact_backend=art_backend,
                artifact_key=art_key,
                artifact_size=art_size,
                worker_id="live-test-worker",
                heartbeat_at=now,
                expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
                created_at=now,
                updated_at=now,
                finished_at=now,
            )
        )
        self.db.flush()

        # Download in presigned mode
        self._live_backend(delivery_mode="presigned")
        st_exp_pre, hdrs_exp_pre, _ = self.request(
            "GET", f"/api/datasets/{dataset_id}/export/jobs/{job_id}/download"
        )
        self.assertEqual(st_exp_pre, 302)
        st_dl_pre, _hdrs_dl_pre, body_dl_pre = _http_get(hdrs_exp_pre["location"])
        self.assertEqual(st_dl_pre, 200)
        with zipfile.ZipFile(io.BytesIO(body_dl_pre), "r") as zf:
            names = set(zf.namelist())
            self.assertTrue(any(n.endswith("meta/info.json") for n in names))
            self.assertTrue(any(n.endswith(".mp4") for n in names))
            self.assertTrue(any(n.endswith(".parquet") for n in names))

        # Download in proxy mode + 416
        self._live_backend(delivery_mode="proxy")
        st_exp_prx, _hdrs_exp_prx, body_exp_prx = self.request(
            "GET", f"/api/datasets/{dataset_id}/export/jobs/{job_id}/download"
        )
        self.assertEqual(st_exp_prx, 200)
        with zipfile.ZipFile(io.BytesIO(body_exp_prx), "r") as zf:
            self.assertTrue(any(n.endswith("meta/info.json") for n in zf.namelist()))
        st_exp_416, _, _ = self.request(
            "GET",
            f"/api/datasets/{dataset_id}/export/jobs/{job_id}/download",
            headers={"range": f"bytes={art_size + 50}-{art_size + 100}"},
        )
        self.assertEqual(st_exp_416, 416)

        # 7. Storage summary & object cache clear
        st_sum, _, body_sum = self.request("GET", "/api/storage/summary")
        self.assertEqual(st_sum, 200)
        summary: dict[str, Any] = json.loads(body_sum)
        self.assertEqual(summary["storage_backend"], "s3")
        self.assertGreater(summary["managed_dataset_bytes"], 0)
        self.assertGreater(summary["export_artifact_bytes"], 0)
        self.assertGreater(summary["object_cache_bytes"], 0)

        # Non-default user cannot wipe server-wide shared object cache; Default team owner can.
        st_clr_denied, _, _ = self.request(
            "POST", "/api/storage/cache/clear", json_body={"target": "objects"}
        )
        self.assertEqual(st_clr_denied, 403)
        self.assign_default_team_owner()
        st_clr, _, body_clr = self.request(
            "POST", "/api/storage/cache/clear", json_body={"target": "objects"}
        )
        self.assertEqual(st_clr, 200)
        clr_json = json.loads(body_clr)
        self.assertGreater(clr_json["objects_deleted_bytes"], 0)

        # 8. Move dataset to second team; root_path stays unchanged and video remains playable.
        st_mv, _, body_mv = self.request(
            "POST",
            f"/api/datasets/{dataset_id}/move",
            json_body={"target_team_id": str(team2_id)},
        )
        self.assertEqual(st_mv, 200, body_mv.decode("utf-8", errors="replace"))
        self.db.expire_all()
        moved_ds = self.db.get(Dataset, dataset_id)
        assert moved_ds is not None
        self.assertEqual(moved_ds.team_id, team2_id)
        self.assertEqual(moved_ds.root_path, root_key)

        st_after_mv, _, body_after_mv = self.request(
            "GET",
            f"/api/datasets/{dataset_id}/videos/{CAMERA_KEY}/0/0",
            headers={"range": "bytes=0-63"},
        )
        self.assertEqual(st_after_mv, 206)
        self.assertEqual(body_after_mv, mp4_bytes[:64])

        # 9. Delete dataset -> both dataset prefix and _exports/ ZIP removed from live bucket.
        live_be = self._live_backend(delivery_mode="proxy")
        auth_ctx = authorize_dataset_access(self.db, user, dataset_id, "can_delete_dataset")
        delete_dataset(self.db, auth_ctx, delete_files=True, defer_storage_cleanup=False)
        self.assertEqual(live_be.list_keys(root_key), [])
        self.assertFalse(live_be.exists(art_key))
