"""PostgreSQL SAVEPOINT tests for DB-backed export_jobs, hf_import_jobs, S3 _exports/, and orphan cleanup."""

from __future__ import annotations

import json
import tempfile
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from rovon_server.authorization import authorize_dataset_access
from rovon_server.database import Dataset, ExportJob, HfImportJob, User
from rovon_server.export_artifacts import store_export_zip_artifact
from rovon_server.export_jobs import (
    EXPORT_JOB_TTL_SECONDS,
    STALE_EXPORT_HEARTBEAT_SECONDS,
    ExportJobManager,
    export_job_manager,
)
from rovon_server.hf_import_jobs import STALE_HF_IMPORT_HEARTBEAT_SECONDS, HfImportJobManager
from rovon_server.storage import compute_storage_summary, load_user_storage_snapshots
from rovon_server.storage_s3 import S3StorageBackend
from rovon_server.team_datasets import delete_dataset
from rovon_server.teams import create_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_s3_storage_and_media import _FakeS3Client, _make_profile
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_s3_storage_and_media import _FakeS3Client, _make_profile


class DbBackedJobsAndExportsTests(PostgreSQLTransactionTestCase):
    """Verify DB persistence, cross-worker visibility, S3 _exports/, orphan prevention, and sweeping."""

    def _seed_user_team_dataset(self, username: str) -> tuple[User, uuid.UUID, str]:
        self.authenticate_test_user(username=username)
        user = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert user is not None
        team_id = uuid.UUID(create_team(self.db, user, "Jobs Team").id)
        dataset_id = f"jobs-ds-{uuid.uuid4().hex[:8]}"
        ds = Dataset(
            id=dataset_id,
            name=dataset_id,
            team_id=team_id,
            created_by=user.id,
            root_path=f"{team_id}/{dataset_id}",
            codebase_version="v3.0",
            robot_type="so100",
            fps=30,
            total_episodes=1,
            total_frames=10,
            total_tasks=0,
            chunks_size=1000,
            data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
            video_path_template="videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
            cameras_json=json.dumps([]),
            storage_bytes=4096,
            updated_at=datetime.now(UTC).isoformat(),
        )
        self.db.add(ds)
        self.db.flush()
        return user, team_id, dataset_id

    def test_s3_export_artifact_download_presigned_and_proxy_and_orphan_cleanup(self) -> None:
        user, team_id, dataset_id = self._seed_user_team_dataset("DbJobsS3User")
        internal = _FakeS3Client(public_endpoint="http://seaweedfs:8333")
        public = _FakeS3Client(public_endpoint="http://localhost:8333")
        presigned_be = S3StorageBackend(
            _make_profile(delivery_mode="presigned", public_endpoint="http://localhost:8333"),
            client=internal,
            presign_client=public,
        )
        proxy_be = S3StorageBackend(
            _make_profile(delivery_mode="proxy"),
            client=internal,
            presign_client=public,
        )

        zip_bytes = b"PK\x05\x06" + b"X" * 100
        job_id = uuid.uuid4().hex
        now = datetime.now(UTC)
        with tempfile.TemporaryDirectory(prefix="rovon_s3_exp_") as tmp:
            zip_file = Path(tmp) / "日本語_export.zip"
            zip_file.write_bytes(zip_bytes)
            with patch("rovon_server.export_artifacts.get_storage_backend", return_value=presigned_be):
                backend_name, artifact_key, artifact_size = store_export_zip_artifact(
                    job_id, zip_file, "日本語_export.zip"
                )

        self.assertEqual(backend_name, "s3")
        self.assertEqual(artifact_key, f"_exports/{job_id}/日本語_export.zip")
        self.assertEqual(artifact_size, len(zip_bytes))
        self.assertEqual(
            internal.upload_calls[0]["extra_args"]["ContentType"],
            "application/zip",
        )
        self.assertIn(
            "filename*=UTF-8''",
            internal.upload_calls[0]["extra_args"]["ContentDisposition"],
        )

        row = ExportJob(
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
            download_filename="日本語_export.zip",
            artifact_backend="s3",
            artifact_key=artifact_key,
            artifact_size=artifact_size,
            worker_id="worker-a",
            heartbeat_at=now,
            expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
            created_at=now,
            updated_at=now,
            finished_at=now,
        )
        self.db.add(row)
        self.db.flush()

        # Cross-worker visibility: a brand-new manager instance sees the DB row.
        other_worker = ExportJobManager(persist_to_db=True)
        status_from_other = other_worker.get_status(
            dataset_id, job_id, requester_user_id=str(user.id), session=self.db
        )
        self.assertIsNotNone(status_from_other)
        assert status_from_other is not None
        self.assertEqual(status_from_other.status, "completed")
        self.assertIsNotNone(status_from_other.download_url)

        # Storage summary counts export_artifact_bytes separately from datasets.storage_bytes.
        with tempfile.TemporaryDirectory(prefix="rovon_sum_exp_") as tmp:
            cache_dir = Path(tmp) / "cache"
            obj_dir = cache_dir / "objects"
            obj_dir.mkdir(parents=True)
            (obj_dir / "abc.mp4").write_bytes(b"1234567")
            snapshots = load_user_storage_snapshots(self.db, user.id)
            with patch("rovon_server.storage.get_storage_backend", return_value=presigned_be):
                summary = compute_storage_summary(
                    snapshots, datasets_dir=Path(tmp) / "datasets", cache_dir=cache_dir
                )
            self.assertEqual(summary.managed_dataset_bytes, 4096)
            self.assertEqual(summary.export_artifact_bytes, artifact_size)
            self.assertEqual(summary.object_cache_bytes, 7)
            self.assertEqual(summary.object_cache_files, 1)

        dl_path = f"/api/datasets/{dataset_id}/export/jobs/{job_id}/download"
        with patch("rovon_server.dataset_router.get_storage_backend", return_value=presigned_be):
            st, hdrs, _ = self.request("GET", dl_path)
            self.assertEqual(st, 302)
            self.assertTrue(hdrs["location"].startswith("http://localhost:8333/rovon-bucket/"))
            self.assertEqual(hdrs["cache-control"], "private, no-store")

        with patch("rovon_server.dataset_router.get_storage_backend", return_value=proxy_be):
            st, hdrs, body = self.request("GET", dl_path)
            self.assertEqual(st, 200)
            self.assertEqual(body, zip_bytes)
            self.assertIn("filename*=UTF-8''", hdrs["content-disposition"])

        # Deleting the dataset also deletes the S3 export artifact (no orphan ZIP).
        full_key = f"rovon/prod/{artifact_key}"
        self.assertIn(full_key, internal.objects)
        with (
            patch("rovon_server.export_artifacts.get_storage_backend", return_value=presigned_be),
            patch("rovon_server.team_datasets.get_storage_backend", return_value=presigned_be),
        ):
            auth_ctx = authorize_dataset_access(self.db, user, dataset_id, "can_delete_dataset")
            delete_dataset(self.db, auth_ctx, delete_files=True)
        self.assertNotIn(full_key, internal.objects)
        # Expire identity map so PostgreSQL ON DELETE CASCADE removal is queried directly.
        self.db.expire_all()
        self.assertIsNone(self.db.get(ExportJob, job_id))

    def test_sweep_stale_heartbeat_marks_failed_only_and_cleans_expired_artifact(self) -> None:
        user, team_id, dataset_id = self._seed_user_team_dataset("DbJobsSweepUser")
        now = datetime.now(UTC)

        stale_job = ExportJob(
            id=uuid.uuid4().hex,
            dataset_id=dataset_id,
            team_id=team_id,
            created_by=user.id,
            target="zip",
            status="running",
            stage="encoding_videos",
            progress_percent=50,
            processed_episodes=1,
            total_episodes=2,
            total_shards=1,
            worker_id="dead-worker",
            heartbeat_at=now - timedelta(seconds=STALE_EXPORT_HEARTBEAT_SECONDS + 30),
            created_at=now,
            updated_at=now,
        )
        healthy_job = ExportJob(
            id=uuid.uuid4().hex,
            dataset_id=dataset_id,
            team_id=team_id,
            created_by=user.id,
            target="zip",
            status="running",
            stage="encoding_videos",
            progress_percent=50,
            processed_episodes=1,
            total_episodes=2,
            total_shards=1,
            worker_id="live-worker",
            heartbeat_at=now,
            created_at=now,
            updated_at=now,
        )
        expired_job = ExportJob(
            id=uuid.uuid4().hex,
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
            artifact_backend="s3",
            artifact_key="_exports/old/out.zip",
            artifact_size=123,
            worker_id="worker-a",
            heartbeat_at=now - timedelta(hours=2),
            expires_at=now - timedelta(minutes=5),
            created_at=now - timedelta(hours=2),
            updated_at=now - timedelta(hours=2),
            finished_at=now - timedelta(hours=2),
        )
        self.db.add_all([stale_job, healthy_job, expired_job])
        self.db.flush()

        deleted_keys: list[tuple[str | None, str | None]] = []

        def _fake_delete(backend: str | None, key: str | None) -> bool:
            deleted_keys.append((backend, key))
            return True

        with patch("rovon_server.export_jobs.delete_export_artifact", side_effect=_fake_delete):
            stale_count, cleaned = export_job_manager.sweep_stale_and_expired_jobs(session=self.db)

        self.assertEqual(stale_count, 1)
        self.assertEqual(cleaned, 1)
        self.db.refresh(stale_job)
        self.db.refresh(healthy_job)
        self.db.refresh(expired_job)
        self.assertEqual(stale_job.status, "failed")
        self.assertEqual(healthy_job.status, "running")
        self.assertIsNone(expired_job.artifact_key)
        self.assertIsNone(expired_job.artifact_size)
        self.assertEqual(deleted_keys, [("s3", "_exports/old/out.zip")])

    def test_hf_import_job_db_persistence_and_stale_sweep(self) -> None:
        user, team_id, _ = self._seed_user_team_dataset("DbHfImportUser")
        now = datetime.now(UTC)
        stale_hf = HfImportJob(
            id=uuid.uuid4().hex,
            team_id=team_id,
            created_by=user.id,
            repo_id="org/repo",
            dataset_name="hf-ds",
            status="running",
            stage="downloading",
            progress_percent=40,
            downloaded_files=2,
            total_files=5,
            worker_id="dead-worker",
            heartbeat_at=now - timedelta(seconds=STALE_HF_IMPORT_HEARTBEAT_SECONDS + 10),
            created_at=now,
            updated_at=now,
        )
        self.db.add(stale_hf)
        self.db.flush()

        mgr = HfImportJobManager(persist_to_db=True)
        self.assertEqual(mgr.get_job_team_id(stale_hf.id, session=self.db), str(team_id))
        status_resp, _ = mgr.get_status(
            stale_hf.id, requester_user_id=str(user.id), session=self.db
        )
        self.assertIsNotNone(status_resp)
        assert status_resp is not None
        self.assertEqual(status_resp.progress_percent, 40)

        cancelled = mgr.cancel_job(
            stale_hf.id, requester_user_id=str(user.id), session=self.db
        )
        self.assertIsNotNone(cancelled)
        self.db.refresh(stale_hf)
        self.assertTrue(stale_hf.cancel_requested)

        swept = mgr.sweep_stale_jobs(session=self.db)
        self.assertEqual(swept, 1)
        self.db.refresh(stale_hf)
        self.assertEqual(stale_hf.status, "failed")
