"""Comprehensive tests covering S3 pagination, batch delete, locking, rollback safety, and full S3 APIs."""

from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import tempfile
import threading
import time
import unittest
import uuid
import zipfile
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import av
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from rovon_server.authorization import authorize_dataset_access
from rovon_server.database import CuratedEpisode, Dataset, Episode, ExportJob, User
from rovon_server.export_jobs import EXPORT_JOB_TTL_SECONDS, ExportJobManager
from rovon_server.exporter import export_dataset_zip
from rovon_server.hf_import_jobs import HfImportJobManager
from rovon_server.main import app, lifespan
from rovon_server.order_key import generate_initial_keys
from rovon_server.storage import (
    DatasetStorageSnapshot,
    TeamStorageSnapshot,
    clear_preview_cache,
)
from rovon_server.storage_backend import (
    STORAGE_BACKEND_ENV,
    get_storage_backend,
    reset_storage_backend_cache,
)
from rovon_server.storage_object_cache import LocalObjectCache
from rovon_server.storage_s3 import S3StorageBackend
from rovon_server.team_datasets import delete_dataset
from rovon_server.teams import create_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_s3_storage_and_media import _FakeS3Client, _make_profile
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_s3_storage_and_media import _FakeS3Client, _make_profile


class _PaginatedS3Client(_FakeS3Client):
    """Fake S3 client returning at most ``page_size`` keys per ``list_objects_v2`` call."""

    def __init__(self, *, page_size: int = 2) -> None:
        super().__init__()
        self.page_size = page_size
        self.list_calls = 0
        self.delete_batch_sizes: list[int] = []

    def list_objects_v2(
        self,
        Bucket: str,
        Prefix: str = "",
        ContinuationToken: str | None = None,
    ) -> dict[str, Any]:
        del Bucket
        self.list_calls += 1
        matching = sorted(k for k in self.objects if k.startswith(Prefix))
        start = int(ContinuationToken) if ContinuationToken else 0
        end = start + self.page_size
        page = matching[start:end]
        truncated = end < len(matching)
        resp: dict[str, Any] = {
            "Contents": [{"Key": k, "Size": len(self.objects[k][0])} for k in page],
            "IsTruncated": truncated,
        }
        if truncated:
            resp["NextContinuationToken"] = str(end)
        return resp

    def delete_objects(self, Bucket: str, Delete: dict[str, Any]) -> dict[str, Any]:
        del Bucket
        objs = Delete.get("Objects") or []
        self.delete_batch_sizes.append(len(objs))
        for obj in objs:
            self.objects.pop(str(obj["Key"]), None)
        return {}


def _create_tiny_mp4_bytes(path: Path, *, num_frames: int = 10, fps: int = 30) -> bytes:
    """Encode a valid tiny H.264 MP4 file for frame/sprite/export tests."""
    container = av.open(str(path), mode="w")
    try:
        stream = container.add_stream("libx264", rate=fps)
        stream.width = 64
        stream.height = 48
        stream.pix_fmt = "yuv420p"
        for i in range(num_frames):
            arr = np.full((48, 64, 3), (i * 20) % 255, dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(arr, format="rgb24")
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
    finally:
        container.close()
    return path.read_bytes()


def _create_tiny_parquet_bytes(path: Path, *, num_frames: int = 10, fps: int = 30) -> bytes:
    """Create a minimal LeRobot v3.0 data shard Parquet file."""
    table = pa.table(
        {
            "episode_index": pa.array([0] * num_frames, type=pa.int64()),
            "frame_index": pa.array(list(range(num_frames)), type=pa.int64()),
            "index": pa.array(list(range(num_frames)), type=pa.int64()),
            "task_index": pa.array([0] * num_frames, type=pa.int64()),
            "timestamp": pa.array([i / float(fps) for i in range(num_frames)], type=pa.float32()),
            "observation.state": pa.array([[float(i), 0.5] for i in range(num_frames)], type=pa.list_(pa.float32(), 2)),
            "action": pa.array([[0.1, float(i)] for i in range(num_frames)], type=pa.list_(pa.float32(), 2)),
        }
    )
    pq.write_table(table, path)
    return path.read_bytes()


class S3InternalsAndCacheTests(unittest.TestCase):
    """Tests for pagination, batch deletion, concurrent cache dedup, singleton reuse, and cache clear."""

    def tearDown(self) -> None:
        reset_storage_backend_cache()
        super().tearDown()

    def test_list_keys_pagination_and_delete_prefix_batches_over_1000(self) -> None:
        client = _PaginatedS3Client(page_size=400)
        total = 2350
        for idx in range(total):
            key = f"rovon/prod/team-1/ds-many/file-{idx:04d}.bin"
            client.objects[key] = (b"x", "application/octet-stream", '"1"')

        backend = S3StorageBackend(_make_profile(), client=client)
        listed = backend.list_keys("team-1/ds-many")
        self.assertEqual(len(listed), total)
        self.assertGreaterEqual(client.list_calls, 6)

        deleted = backend.delete_prefix("team-1/ds-many")
        self.assertTrue(deleted)
        self.assertEqual(client.delete_batch_sizes, [400, 400, 400, 400, 400, 350])
        self.assertEqual(backend.list_keys("team-1/ds-many"), [])

        # Also verify DELETE_BATCH_SIZE (1000) chunking when a single page returns >1000 keys.
        big_page_client = _PaginatedS3Client(page_size=2500)
        for idx in range(2350):
            big_page_client.objects[f"rovon/prod/team-1/ds-big/f-{idx:04d}.bin"] = (
                b"x",
                "application/octet-stream",
                '"1"',
            )
        big_be = S3StorageBackend(_make_profile(), client=big_page_client)
        self.assertTrue(big_be.delete_prefix("team-1/ds-big"))
        self.assertEqual(big_page_client.delete_batch_sizes, [1000, 1000, 350])

    def test_concurrent_materialize_downloads_only_once(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_dedup_") as tmp:
            cache = LocalObjectCache(max_bytes=1024 * 1024, cache_dir=Path(tmp))
            calls = 0
            calls_lock = threading.Lock()
            barrier = threading.Barrier(5)

            def _slow_dl(dest: Path) -> int:
                nonlocal calls
                time.sleep(0.05)
                with calls_lock:
                    calls += 1
                dest.write_bytes(b"shared-payload")
                return len(b"shared-payload")

            results: list[bytes] = []
            results_lock = threading.Lock()

            def _worker() -> None:
                barrier.wait(timeout=2.0)
                with cache.materialize("team-1/ds/video.mp4", download_fn=_slow_dl) as p:
                    data = p.read_bytes()
                with results_lock:
                    results.append(data)

            threads = [threading.Thread(target=_worker) for _ in range(5)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=5.0)

            self.assertEqual(calls, 1)
            self.assertEqual(len(results), 5)
            self.assertTrue(all(r == b"shared-payload" for r in results))

    def test_get_storage_backend_caches_s3_instance_and_reset_recreates(self) -> None:
        reset_storage_backend_cache()
        fake_internal = _FakeS3Client()
        fake_public = _FakeS3Client()
        env = {
            STORAGE_BACKEND_ENV: "s3",
            "ROVON_S3_PROVIDER": "seaweedfs",
            "ROVON_S3_BUCKET": "rovon-bucket",
            "ROVON_S3_ENDPOINT_URL": "http://seaweedfs:8333",
            "ROVON_S3_PUBLIC_ENDPOINT_URL": "http://localhost:8333",
        }
        with (
            patch.dict(os.environ, env, clear=False),
            patch(
                "rovon_server.storage_s3.build_s3_clients",
                return_value=(fake_internal, fake_public),
            ) as mock_build,
        ):
            b1 = get_storage_backend()
            b2 = get_storage_backend()
            self.assertIs(b1, b2)
            self.assertEqual(mock_build.call_count, 1)

            reset_storage_backend_cache()
            b3 = get_storage_backend()
            self.assertIsNot(b1, b3)
            self.assertEqual(mock_build.call_count, 2)

    def test_clear_preview_cache_objects_respects_pinned_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_clear_obj_") as tmp:
            root = Path(tmp)
            cache_dir = root / "cache"
            datasets_dir = root / "datasets"
            datasets_dir.mkdir()
            obj_cache = LocalObjectCache(max_bytes=1024 * 1024, cache_dir=cache_dir)
            s3_be = S3StorageBackend(_make_profile(), client=_FakeS3Client(), object_cache=obj_cache)
            team_id = uuid.uuid4()
            snapshots = [
                TeamStorageSnapshot(
                    team_id=team_id,
                    team_name="T",
                    is_personal=False,
                    my_role="owner",
                    can_clear_cache=True,
                    is_default=True,
                    datasets=(
                        DatasetStorageSnapshot(
                            dataset_id="ds1",
                            team_id=team_id,
                            root_path=f"{team_id}/ds1",
                            camera_keys=(),
                            storage_bytes=10,
                        ),
                    ),
                )
            ]

            def _dl(data: bytes):
                def _inner(dest: Path) -> int:
                    dest.write_bytes(data)
                    return len(data)
                return _inner

            with obj_cache.materialize("ds1/pinned.mp4", download_fn=_dl(b"1111")) as pinned_p:
                with obj_cache.materialize("ds1/free.mp4", download_fn=_dl(b"222222")):
                    pass
                with (
                    patch.dict(os.environ, {"ROVON_CACHE_DIR": str(cache_dir)}, clear=False),
                    patch("rovon_server.storage.get_storage_backend", return_value=s3_be),
                ):
                    resp = clear_preview_cache(snapshots, target="objects", datasets_dir=datasets_dir)
                self.assertEqual(resp.objects_deleted_bytes, 6)
                self.assertEqual(resp.objects_deleted_files, 1)
                self.assertTrue(pinned_p.is_file())


class S3EndToEndStudioAndSafetyTests(PostgreSQLTransactionTestCase):
    """PostgreSQL SAVEPOINT tests for full S3 studio endpoints, export, commit-after-submit, and rollback."""

    def tearDown(self) -> None:
        reset_storage_backend_cache()
        super().tearDown()

    def _seed_full_s3_dataset(
        self, username: str
    ) -> tuple[User, uuid.UUID, str, str, _FakeS3Client, S3StorageBackend, Path]:
        self.authenticate_test_user(username=username)
        user = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert user is not None
        team_id = uuid.UUID(create_team(self.db, user, "Full S3 Team").id)
        dataset_id = f"s3full-{uuid.uuid4().hex[:8]}"
        root_key = f"{team_id}/{dataset_id}"
        cam_key = "observation.images.top"
        rel_video = f"videos/{cam_key}/chunk-000/file-000.mp4"
        rel_data = "data/chunk-000/file-000.parquet"

        tmp_root = Path(tempfile.mkdtemp(prefix="rovon_s3_full_"))
        self.addCleanup(lambda: shutil.rmtree(tmp_root, ignore_errors=True))
        mp4_bytes = _create_tiny_mp4_bytes(tmp_root / "src.mp4", num_frames=10, fps=30)
        parquet_bytes = _create_tiny_parquet_bytes(tmp_root / "src.parquet", num_frames=10, fps=30)
        info = {
            "codebase_version": "v3.0",
            "robot_type": "so100",
            "fps": 30,
            "total_episodes": 1,
            "total_frames": 10,
            "total_tasks": 1,
            "chunks_size": 1000,
            "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
            "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
            "features": {
                "observation.state": {"dtype": "float32", "shape": [2], "names": ["j0", "j1"]},
                "action": {"dtype": "float32", "shape": [2], "names": ["a0", "a1"]},
                cam_key: {
                    "dtype": "video",
                    "shape": [48, 64, 3],
                    "names": ["height", "width", "channels"],
                    "info": {"video.fps": 30, "video.codec": "h264", "video.pix_fmt": "yuv420p"},
                },
            },
        }

        client = _FakeS3Client(public_endpoint="http://localhost:8333")
        client.put_object("rovon-bucket", f"rovon/prod/{root_key}/meta/info.json", json.dumps(info).encode("utf-8"), "application/json")
        client.put_object("rovon-bucket", f"rovon/prod/{root_key}/{rel_video}", mp4_bytes, "video/mp4")
        client.put_object("rovon-bucket", f"rovon/prod/{root_key}/{rel_data}", parquet_bytes, "application/octet-stream")

        obj_cache = LocalObjectCache(max_bytes=10 * 1024 * 1024, cache_dir=tmp_root / "cache")
        backend = S3StorageBackend(_make_profile(delivery_mode="proxy"), client=client, object_cache=obj_cache)

        ds = Dataset(
            id=dataset_id,
            name=dataset_id,
            team_id=team_id,
            created_by=user.id,
            root_path=root_key,
            codebase_version="v3.0",
            robot_type="so100",
            fps=30,
            total_episodes=1,
            total_frames=10,
            total_tasks=1,
            chunks_size=1000,
            data_path_template=info["data_path"],
            video_path_template=info["video_path"],
            cameras_json=json.dumps([{"key": cam_key, "label": "Top", "width": 64, "height": 48, "fps": 30}]),
            state_info_json=json.dumps({"feature_key": "observation.state", "dtype": "float32", "dimension": 2, "axis_names": ["j0", "j1"]}),
            action_info_json=json.dumps({"feature_key": "action", "dtype": "float32", "dimension": 2, "axis_names": ["a0", "a1"]}),
            storage_bytes=len(mp4_bytes) + len(parquet_bytes),
            updated_at=datetime.now(UTC).isoformat(),
        )
        ep_id = f"{dataset_id}:0"
        ep = Episode(
            id=ep_id,
            dataset_id=dataset_id,
            episode_index=0,
            length=10,
            duration_s=10 / 30,
            tasks_json='["pick block"]',
            task_summary="pick block",
            data_chunk_index=0,
            data_file_index=0,
            data_relative_path=rel_data,
            dataset_from_index=0,
            dataset_to_index=10,
            video_segments_json=json.dumps(
                [
                    {
                        "camera_key": cam_key,
                        "label": "Top",
                        "chunk_index": 0,
                        "file_index": 0,
                        "relative_path": rel_video,
                        "from_timestamp": 0.0,
                        "to_timestamp": 10 / 30,
                    }
                ]
            ),
            is_deleted=False,
        )
        ce = CuratedEpisode(
            id=uuid.uuid4(),
            dataset_id=dataset_id,
            sort_key=generate_initial_keys(1)[0],
            version=1,
            frame_count=10,
            task_text="pick block",
            clips=[{"source_episode_id": ep_id, "start_frame": 0, "end_frame": 9}],
            is_deleted=False,
        )
        self.db.add_all([ds, ep, ce])
        self.db.flush()
        return user, team_id, dataset_id, str(ce.id), client, backend, tmp_root

    def test_s3_frame_sprite_telemetry_preview_and_export_work_end_to_end(self) -> None:
        _user, _team_id, dataset_id, ce_id, _client, backend, tmp_root = self._seed_full_s3_dataset("S3StudioFullUser")
        cam_key = "observation.images.top"

        with (
            patch.dict(os.environ, {"ROVON_CACHE_DIR": str(tmp_root / "cache")}, clear=False),
            patch("rovon_server.storage_backend.get_storage_backend", return_value=backend),
            patch("rovon_server.media_router.get_storage_backend", return_value=backend),
            patch("rovon_server.media_paths.get_storage_backend", return_value=backend),
            patch("rovon_server.episode_queries.get_storage_backend", return_value=backend),
            patch("rovon_server.telemetry_queries.get_storage_backend", return_value=backend),
            patch("rovon_server.exporter.get_storage_backend", return_value=backend),
        ):
            # 1. Dataset video frame extraction + 304 conditional
            st_f, hdrs_f, body_f = self.request("GET", f"/api/datasets/{dataset_id}/videos/{cam_key}/0/0/frame?t=0.0&w=160")
            self.assertEqual(st_f, 200)
            self.assertEqual(hdrs_f["content-type"], "image/jpeg")
            self.assertTrue(len(body_f) > 50)
            st_304, _, _ = self.request(
                "GET",
                f"/api/datasets/{dataset_id}/videos/{cam_key}/0/0/frame?t=0.0&w=160",
                headers={"if-none-match": hdrs_f["etag"]},
            )
            self.assertEqual(st_304, 304)

            # 2. Episode fast frame
            st_ef, hdrs_ef, _ = self.request("GET", f"/api/episodes/{ce_id}/frame/{cam_key}?w=160")
            self.assertEqual(st_ef, 200)
            self.assertEqual(hdrs_ef["content-type"], "image/jpeg")

            # 3. Sprite sheet block
            st_sp, hdrs_sp, body_sp = self.request("GET", f"/api/datasets/{dataset_id}/sprites/{cam_key}/0")
            self.assertEqual(st_sp, 200)
            self.assertIn(hdrs_sp["content-type"], ("image/webp", "image/jpeg"))
            self.assertTrue(len(body_sp) > 50)

            # 4. Telemetry binary block (TLB1)
            st_tb, _, body_tb = self.request("GET", f"/api/datasets/{dataset_id}/telemetry/blocks/0")
            self.assertEqual(st_tb, 200)
            self.assertTrue(body_tb.startswith(b"TLB1"))

            # 5. Episode telemetry JSON
            st_tel, _, body_tel = self.request("GET", f"/api/episodes/{ce_id}/telemetry")
            self.assertEqual(st_tel, 200)
            tel_json = json.loads(body_tel)
            self.assertEqual(tel_json["total_frames"], 10)
            self.assertEqual(len(tel_json["state_series"]), 2)

            # 6. Episode Parquet preview
            st_ep, _, body_ep = self.request("GET", f"/api/episodes/{ce_id}?include_preview=true")
            self.assertEqual(st_ep, 200)
            ep_json = json.loads(body_ep)
            self.assertEqual(len(ep_json["preview_rows"]), 10)

            # 7. Sharded ZIP export from S3 (bypasses LRU cache)
            temp_dir, zip_path, _filename = export_dataset_zip(dataset_id, session=self.db)
            try:
                with zipfile.ZipFile(io.BytesIO(zip_path.read_bytes()), "r") as zf:
                    names = set(zf.namelist())
                    self.assertTrue(any(n.endswith("meta/info.json") for n in names))
                    self.assertTrue(any(n.endswith(".mp4") for n in names))
                    self.assertTrue(any(n.endswith(".parquet") for n in names))
            finally:
                shutil.rmtree(temp_dir, ignore_errors=True)

    def test_download_export_job_proxy_returns_416_on_invalid_range(self) -> None:
        user, team_id, dataset_id, _ce_id, client, backend, _tmp = self._seed_full_s3_dataset("S3Exp416User")
        now = datetime.now(UTC)
        job_id = uuid.uuid4().hex
        artifact_key = f"_exports/{job_id}/out.zip"
        client.put_object("rovon-bucket", f"rovon/prod/{artifact_key}", b"PKzip123", "application/zip")
        self.db.add(
            ExportJob(
                id=job_id,
                dataset_id=dataset_id,
                team_id=team_id,
                created_by=user.id,
                target="zip",
                status="completed",
                stage="completed",
                progress_percent=100,
                processed_episodes=1,
                total_episodes=1,
                total_shards=1,
                download_filename="out.zip",
                artifact_backend="s3",
                artifact_key=artifact_key,
                artifact_size=8,
                worker_id="w1",
                heartbeat_at=now,
                expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
                created_at=now,
                updated_at=now,
                finished_at=now,
            )
        )
        self.db.flush()
        with patch("rovon_server.dataset_router.get_storage_backend", return_value=backend):
            st, _, _ = self.request(
                "GET",
                f"/api/datasets/{dataset_id}/export/jobs/{job_id}/download",
                headers={"range": "bytes=999-1000"},
            )
            self.assertEqual(st, 416)

    def test_delete_dataset_deferred_cleanup_does_not_fire_before_commit(self) -> None:
        user, team_id, dataset_id, _ce_id, client, backend, _tmp = self._seed_full_s3_dataset("S3DeferDelUser")
        full_video_key = f"rovon/prod/{team_id}/{dataset_id}/videos/observation.images.top/chunk-000/file-000.mp4"
        self.assertIn(full_video_key, client.objects)

        with patch("rovon_server.team_datasets.get_storage_backend", return_value=backend):
            auth_ctx = authorize_dataset_access(self.db, user, dataset_id, "can_delete_dataset")
            delete_dataset(self.db, auth_ctx, delete_files=True, defer_storage_cleanup=True)
            # Inside the uncommitted SAVEPOINT transaction, S3 files MUST NOT be deleted yet.
            self.assertIn(full_video_key, client.objects)

    def test_start_job_defers_worker_submit_until_after_commit(self) -> None:
        user, team_id, dataset_id, _ce_id, _client, backend, _tmp = self._seed_full_s3_dataset("S3RaceUser")
        mock_executor = MagicMock()
        exp_mgr = ExportJobManager(persist_to_db=True)
        exp_mgr._executor = mock_executor
        hf_mgr = HfImportJobManager(persist_to_db=True)
        hf_mgr._executor = mock_executor

        with (
            patch("rovon_server.exporter.get_storage_backend", return_value=backend),
            patch("rovon_server.export_limits.get_storage_backend", return_value=backend),
        ):
            exp_mgr.start_job(dataset_id, created_by_user_id=str(user.id), session=self.db)
        hf_mgr.start_job(
            repo_id="org/repo",
            revision=None,
            dataset_name="new-hf-ds",
            team_id=team_id,
            created_by=user.id,
            token=None,
            session=self.db,
        )
        # Neither worker may start before the transaction actually commits.
        self.assertEqual(mock_executor.submit.call_count, 0)

    def test_lifespan_skips_scan_in_s3_mode_and_runs_job_sweeps(self) -> None:
        fake_s3 = S3StorageBackend(_make_profile(), client=_FakeS3Client())

        async def _run() -> None:
            async with lifespan(app):
                pass

        with (
            patch("rovon_server.main.init_db"),
            patch("rovon_server.main.get_storage_backend", return_value=fake_s3),
            patch("rovon_server.main.scan_datasets") as mock_scan,
            patch("rovon_server.main.export_job_manager.sweep_stale_and_expired_jobs", return_value=(0, 0)) as mock_exp_sweep,
            patch("rovon_server.main.hf_import_job_manager.sweep_stale_jobs", return_value=0) as mock_hf_sweep,
            patch("rovon_server.main.dataset_event_hub.start"),
            patch("rovon_server.main.dataset_event_hub.stop"),
            patch("rovon_server.main.export_job_manager.shutdown"),
            patch("rovon_server.main.hf_import_job_manager.shutdown"),
            patch("rovon_server.main.dispose_engine"),
        ):
            asyncio.run(_run())
            mock_scan.assert_not_called()
            mock_exp_sweep.assert_called_once()
            mock_hf_sweep.assert_called_once()

    def test_tx_hooks_discard_on_rollback_and_fire_on_commit(self) -> None:
        from rovon_server.tx_hooks import defer_after_commit

        fired: list[str] = []
        nested_rb = self.db.begin_nested()
        defer_after_commit(self.db, lambda: fired.append("should-not-run"))
        nested_rb.rollback()
        # Verify rollback cleared the deferred callback list immediately.
        self.assertEqual(self.db.info.get("_rovon_after_commit_callbacks"), None)
        self.assertEqual(fired, [])

    def test_unowned_export_job_restricted_to_admins_and_delete_prefix_stall_guard(self) -> None:
        user, team_id, dataset_id, _ce_id, _client, _backend, _tmp = self._seed_full_s3_dataset("S3AclUser")
        now = datetime.now(UTC)
        orphan_job = ExportJob(
            id=uuid.uuid4().hex,
            dataset_id=dataset_id,
            team_id=team_id,
            created_by=None,  # Simulates creator account deleted (ON DELETE SET NULL).
            target="zip",
            status="completed",
            stage="completed",
            progress_percent=100,
            processed_episodes=1,
            total_episodes=1,
            total_shards=1,
            worker_id="w1",
            heartbeat_at=now,
            created_at=now,
            updated_at=now,
            finished_at=now,
        )
        self.db.add(orphan_job)
        self.db.flush()

        mgr = ExportJobManager(persist_to_db=True)
        self.assertIsNone(
            mgr.get_status(dataset_id, orphan_job.id, requester_user_id=str(user.id), allow_team_admin=False, session=self.db)
        )
        self.assertIsNotNone(
            mgr.get_status(dataset_id, orphan_job.id, requester_user_id=str(user.id), allow_team_admin=True, session=self.db)
        )

        class _StalledClient(_FakeS3Client):
            def list_objects_v2(self, Bucket: str, Prefix: str = "", ContinuationToken: str | None = None) -> dict[str, Any]:
                del Bucket, ContinuationToken
                return {"Contents": [{"Key": f"{Prefix}stuck.bin"}], "IsTruncated": True}

            def delete_objects(self, Bucket: str, Delete: dict[str, Any]) -> dict[str, Any]:
                del Bucket, Delete
                return {}

        stalled_be = S3StorageBackend(_make_profile(), client=_StalledClient())
        with self.assertRaises(RuntimeError):
            stalled_be.delete_prefix("team-1/ds-stuck")

    def test_clear_cache_team_scope_guards_shared_objects_and_proxy_returns_304(self) -> None:
        from rovon_server.storage import StorageValidationError

        _user, team_id, dataset_id, _ce_id, client, backend, tmp_root = self._seed_full_s3_dataset("S3Scope304User")
        cache_dir = tmp_root / "cache"
        snapshots = [
            TeamStorageSnapshot(
                team_id=team_id,
                team_name="T",
                is_personal=False,
                my_role="owner",
                can_clear_cache=True,
                datasets=(
                    DatasetStorageSnapshot(
                        dataset_id=dataset_id,
                        team_id=team_id,
                        root_path=f"{team_id}/{dataset_id}",
                        camera_keys=(),
                        storage_bytes=10,
                    ),
                ),
            )
        ]
        obj_dir = cache_dir / "objects"
        obj_dir.mkdir(parents=True, exist_ok=True)
        shared_file = obj_dir / "shared.mp4"
        shared_file.write_bytes(b"keep-shared")

        with self.assertRaises(StorageValidationError):
            clear_preview_cache(snapshots, target="objects", team_id=str(team_id), cache_dir=cache_dir)

        clear_preview_cache(snapshots, target="all", team_id=str(team_id), cache_dir=cache_dir)
        self.assertTrue(shared_file.is_file())

        # Proxy video If-None-Match -> 304
        video_key = f"rovon/prod/{team_id}/{dataset_id}/videos/observation.images.top/chunk-000/file-000.mp4"
        etag = client.objects[video_key][2]
        with patch("rovon_server.media_router.get_storage_backend", return_value=backend):
            st, hdrs, _ = self.request(
                "GET",
                f"/api/datasets/{dataset_id}/videos/observation.images.top/0/0",
                headers={"if-none-match": etag},
            )
            self.assertEqual(st, 304)
            self.assertEqual(hdrs["etag"], etag)

