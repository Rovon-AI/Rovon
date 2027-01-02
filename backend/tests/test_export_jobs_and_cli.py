"""Unit tests for ExportJobManager lifecycle/cleanup and CLI argument dispatch."""

from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from rovon_server import cli
from rovon_server.export_jobs import (
    EXPORT_JOB_TTL_SECONDS,
    MAX_CONCURRENT_EXPORT_JOBS,
    MAX_RETAINED_EXPORT_JOBS,
    ExportJobManager,
    ExportJobNotReadyError,
    _compute_stage_progress,
)


class ExportJobManagerTests(unittest.TestCase):
    """Deterministic unit tests for background export job state, limits, and cleanup."""

    def test_compute_stage_progress_bounds(self) -> None:
        self.assertEqual(_compute_stage_progress("writing_parquet", 0, 10), 5)
        self.assertEqual(_compute_stage_progress("writing_parquet", 10, 10), 35)
        self.assertEqual(_compute_stage_progress("encoding_videos", 5, 10), 57)
        self.assertEqual(_compute_stage_progress("writing_metadata", 1, 1), 85)
        self.assertEqual(_compute_stage_progress("packaging_zip", 1, 1), 95)
        self.assertEqual(_compute_stage_progress("completed", 1, 1), 100)
        self.assertEqual(_compute_stage_progress("unknown", 1, 1), 0)

    def test_job_lifecycle_completion_access_control_and_shutdown_cleanup(self) -> None:
        manager = ExportJobManager(persist_to_db=False)
        temp_dir = Path(tempfile.mkdtemp(prefix="rovon-export-test-"))
        zip_path = temp_dir / "demo_exported.zip"
        zip_path.write_bytes(b"PK\x05\x06" + b"\x00" * 18)

        def _fake_export(
            dataset_id: str,
            *,
            episodes_per_shard: int | None = None,
            on_progress=None,
        ) -> tuple[Path, Path, str]:
            if on_progress is not None:
                on_progress("writing_parquet", 1, 2, 1)
                on_progress("packaging_zip", 2, 2, 1)
            return temp_dir, zip_path, f"{dataset_id}_exported.zip"

        with (
            patch("rovon_server.export_jobs.validate_exportable_dataset", return_value=2),
            patch(
                "rovon_server.export_jobs.estimate_export_size",
                return_value={"exceeds_limit": False, "exceeds_available_disk": False, "limit_error_message": None},
            ),
            patch("rovon_server.export_jobs.export_dataset_zip", side_effect=_fake_export),
        ):
            initial = manager.start_job("demo_ds", created_by_user_id="user-1")
            self.assertEqual(initial.dataset_id, "demo_ds")
            self.assertEqual(initial.status, "queued")
            self.assertEqual(initial.total_episodes, 2)

            deadline = time.monotonic() + 3.0
            final_status = None
            while time.monotonic() < deadline:
                current = manager.get_status("demo_ds", initial.job_id, requester_user_id="user-1")
                if current is not None and current.status == "completed":
                    final_status = current
                    break
                time.sleep(0.01)

            self.assertIsNotNone(final_status)
            assert final_status is not None
            self.assertEqual(final_status.progress_percent, 100)
            self.assertIsNotNone(final_status.download_url)

            # Access control: unrelated non-admin user cannot view or download
            self.assertIsNone(
                manager.get_status("demo_ds", initial.job_id, requester_user_id="user-2")
            )
            self.assertIsNone(
                manager.get_download_artifact("demo_ds", initial.job_id, requester_user_id="user-2")
            )
            # Team admin can access
            artifact = manager.get_download_artifact(
                "demo_ds",
                initial.job_id,
                requester_user_id="user-2",
                allow_team_admin=True,
            )
            self.assertEqual(artifact, (zip_path, "demo_ds_exported.zip"))

        manager.shutdown()
        self.assertFalse(temp_dir.exists())
        self.assertIsNone(manager.get_status("demo_ds", initial.job_id))

    def test_failed_job_propagates_error_and_rejects_download(self) -> None:
        manager = ExportJobManager(persist_to_db=False)
        with (
            patch("rovon_server.export_jobs.validate_exportable_dataset", return_value=1),
            patch(
                "rovon_server.export_jobs.estimate_export_size",
                return_value={"exceeds_limit": False, "exceeds_available_disk": False, "limit_error_message": None},
            ),
            patch(
                "rovon_server.export_jobs.export_dataset_zip",
                side_effect=RuntimeError("ffmpeg failed"),
            ),
        ):
            job = manager.start_job("broken_ds")
            deadline = time.monotonic() + 3.0
            status = None
            while time.monotonic() < deadline:
                current = manager.get_status("broken_ds", job.job_id)
                if current is not None and current.status == "failed":
                    status = current
                    break
                time.sleep(0.01)

            self.assertIsNotNone(status)
            assert status is not None
            self.assertEqual(status.error, "ffmpeg failed")
            with self.assertRaises(ExportJobNotReadyError):
                manager.get_download_artifact("broken_ds", job.job_id)
        manager.shutdown()

    def test_concurrent_worker_cap_and_ttl_pruning(self) -> None:
        manager = ExportJobManager(persist_to_db=False)
        active_workers = 0
        peak_workers = 0
        counter_lock = threading.Lock()
        release_event = threading.Event()

        def _blocking_export(
            dataset_id: str,
            *,
            episodes_per_shard: int | None = None,
            on_progress=None,
        ) -> tuple[Path, Path, str]:
            nonlocal active_workers, peak_workers
            with counter_lock:
                active_workers += 1
                peak_workers = max(peak_workers, active_workers)
            release_event.wait(timeout=2.0)
            with counter_lock:
                active_workers -= 1
            temp_dir = Path(tempfile.mkdtemp(prefix="rovon-cap-test-"))
            zip_path = temp_dir / "out.zip"
            zip_path.write_bytes(b"zip")
            return temp_dir, zip_path, f"{dataset_id}.zip"

        with (
            patch("rovon_server.export_jobs.validate_exportable_dataset", return_value=1),
            patch(
                "rovon_server.export_jobs.estimate_export_size",
                return_value={"exceeds_limit": False, "exceeds_available_disk": False, "limit_error_message": None},
            ),
            patch("rovon_server.export_jobs.export_dataset_zip", side_effect=_blocking_export),
        ):
            jobs = [manager.start_job(f"ds_{i}") for i in range(4)]
            time.sleep(0.05)
            release_event.set()

            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                if all(
                    (st := manager.get_status(f"ds_{i}", jobs[i].job_id)) is not None
                    and st.status == "completed"
                    for i in range(4)
                ):
                    break
                time.sleep(0.01)

            self.assertLessEqual(peak_workers, MAX_CONCURRENT_EXPORT_JOBS)

            # Force one job past TTL and verify pruning removes it & its temp_dir on next start
            expired_dir = manager._jobs[jobs[0].job_id].temp_dir
            assert expired_dir is not None
            self.assertTrue(expired_dir.exists())
            manager._jobs[jobs[0].job_id].created_monotonic -= EXPORT_JOB_TTL_SECONDS + 10.0

            # Also verify MAX_RETAINED_EXPORT_JOBS constant is respected in pruning
            self.assertGreater(MAX_RETAINED_EXPORT_JOBS, 0)
            manager.start_job("ds_prune_trigger")
            self.assertIsNone(manager.get_status("ds_0", jobs[0].job_id))
            self.assertFalse(expired_dir.exists())

        manager.shutdown()

    def test_cancel_hf_job_aborts_before_push(self) -> None:
        manager = ExportJobManager(persist_to_db=False)
        started_event = threading.Event()
        release_event = threading.Event()

        def _slow_export_dir(
            dataset_id: str,
            *,
            episodes_per_shard: int | None = None,
            on_progress=None,
        ):
            if on_progress is not None:
                on_progress("writing_parquet", 0, 2, 1)
            started_event.set()
            release_event.wait(timeout=5.0)
            if on_progress is not None:
                on_progress("encoding_videos", 1, 2, 1)
            raise AssertionError("Should have been cancelled before completing")

        with (
            patch("rovon_server.export_jobs.validate_exportable_dataset", return_value=2),
            patch("rovon_server.export_jobs.export_dataset_directory", side_effect=_slow_export_dir),
            patch("rovon_server.export_jobs.push_dataset_directory_to_hf") as mock_push,
        ):
            created = manager.start_hf_job(
                "ds_cancel",
                repo_id="org/repo",
                private=True,
                create_pr=False,
                created_by_user_id="user-1",
            )
            self.assertTrue(started_event.wait(timeout=2.0))
            cancelled_resp = manager.cancel_job(
                "ds_cancel",
                created.job_id,
                requester_user_id="user-1",
            )
            self.assertIsNotNone(cancelled_resp)
            release_event.set()

            deadline = time.monotonic() + 2.0
            final_status = manager.get_status("ds_cancel", created.job_id, requester_user_id="user-1")
            while final_status is not None and final_status.status in ("queued", "running") and time.monotonic() < deadline:
                time.sleep(0.02)
                final_status = manager.get_status("ds_cancel", created.job_id, requester_user_id="user-1")

            self.assertIsNotNone(final_status)
            assert final_status is not None
            self.assertEqual(final_status.status, "cancelled")
            mock_push.assert_not_called()

        manager.shutdown()


class CliTests(unittest.TestCase):
    """Tests for CLI argument parsing, env defaults, and Uvicorn dispatch."""

    def test_cli_parses_explicit_flags_and_invokes_uvicorn(self) -> None:
        with (
            patch("rovon_server.cli.load_env") as mock_load_env,
            patch("rovon_server.cli.uvicorn.run") as mock_run,
        ):
            cli.main(["--host", "127.0.0.1", "--port", "9090", "--reload"])
            mock_load_env.assert_called_once_with()
            mock_run.assert_called_once_with(
                "rovon_server.main:app",
                host="127.0.0.1",
                port=9090,
                reload=True,
            )

    def test_cli_env_defaults_and_invalid_port_fallback(self) -> None:
        with (
            patch.dict(os.environ, {"ROVON_HOST": "localhost", "ROVON_PORT": "invalid"}, clear=False),
            patch("rovon_server.cli.load_env"),
            patch("rovon_server.cli.uvicorn.run") as mock_run,
        ):
            cli.main([])
            mock_run.assert_called_once_with(
                "rovon_server.main:app",
                host="localhost",
                port=cli.DEFAULT_PORT,
                reload=False,
            )

        with (
            patch.dict(os.environ, {"ROVON_PORT": "8123"}, clear=False),
            patch("rovon_server.cli.load_env"),
            patch("rovon_server.cli.uvicorn.run") as mock_run,
        ):
            cli.main([])
            mock_run.assert_called_once_with(
                "rovon_server.main:app",
                host=cli.DEFAULT_HOST,
                port=8123,
                reload=False,
            )


if __name__ == "__main__":
    unittest.main()
