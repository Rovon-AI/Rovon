"""PostgreSQL integration tests for sharded LeRobot export, streaming stats, and async export jobs."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest.mock import patch

import av
import numpy as np
import pyarrow.parquet as pq

from rovon_server.export_jobs import export_job_manager
from rovon_server.exporter import export_dataset_zip, load_export_snapshot
from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestShardedExportAndJobs(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_sharded_export_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"sharded_ds_{uuid.uuid4().hex[:8]}"
        # 5 episodes -> with episodes_per_shard=2 produces 3 shards: [0,1], [2,3], [4].
        _create_real_lerobot_dataset(
            self.datasets_dir,
            self.dataset_id,
            episode_lengths=(6, 8, 5, 7, 4),
            fps=TEST_FPS,
        )

        self.env_patch = patch.dict(
            os.environ,
            {"ROVON_DATASETS_DIR": str(self.datasets_dir)},
        )
        self.env_patch.start()
        scan_datasets(datasets_dir=self.datasets_dir, session=self.db)
        self.authenticate_test_user()
        self.assign_default_team_owner()

    def tearDown(self) -> None:
        export_job_manager.shutdown()
        self.env_patch.stop()
        self.tmp_dir.cleanup()
        super().tearDown()

    def test_sharded_export_splits_parquet_videos_metadata_and_streaming_stats(self) -> None:
        temp_dir, zip_path, _ = export_dataset_zip(
            self.dataset_id,
            session=self.db,
            episodes_per_shard=2,
        )
        try:
            extract_dir = temp_dir / "unzipped"
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(extract_dir)
            exported_root = extract_dir / f"{self.dataset_id}_exported"

            info = json.loads((exported_root / "meta" / "info.json").read_text(encoding="utf-8"))
            self.assertEqual(info["total_episodes"], 5)
            self.assertEqual(info["total_frames"], 30)
            self.assertEqual(info["total_chunks"], 1)
            self.assertEqual(info["total_videos"], 6)  # 2 cameras * 3 shards

            # Verify 3 Parquet data shards & global index continuity.
            expected_shard_eps = ([0, 1], [2, 3], [4])
            expected_shard_rows = (14, 12, 4)
            global_index_cursor = 0
            all_states: list[list[float]] = []

            for shard_idx, (ep_indices, expected_rows) in enumerate(
                zip(expected_shard_eps, expected_shard_rows, strict=True)
            ):
                data_path = exported_root / "data" / "chunk-000" / f"file-{shard_idx:03d}.parquet"
                self.assertTrue(data_path.is_file(), f"Missing shard {data_path}")
                tbl = pq.read_table(data_path)
                data_dict = tbl.to_pydict()
                self.assertEqual(tbl.num_rows, expected_rows)
                self.assertEqual(sorted(set(data_dict["episode_index"])), ep_indices)
                self.assertEqual(
                    data_dict["index"],
                    list(range(global_index_cursor, global_index_cursor + expected_rows)),
                )
                global_index_cursor += expected_rows
                all_states.extend(data_dict["observation.state"])

                ep_meta_path = (
                    exported_root / "meta" / "episodes" / "chunk-000" / f"file-{shard_idx:03d}.parquet"
                )
                self.assertTrue(ep_meta_path.is_file())
                ep_meta = pq.read_table(ep_meta_path).to_pydict()
                self.assertEqual(ep_meta["episode_index"], ep_indices)
                self.assertEqual(ep_meta["data/file_index"], [shard_idx] * len(ep_indices))
                self.assertEqual(ep_meta["meta/episodes/file_index"], [shard_idx] * len(ep_indices))
                # Timestamp within each video shard resets to 0.0 at shard boundary.
                self.assertAlmostEqual(
                    ep_meta["videos/observation.images.top/from_timestamp"][0], 0.0, places=4
                )

                for cam_key in ("observation.images.top", "observation.images.wrist"):
                    mp4_path = (
                        exported_root / "videos" / cam_key / "chunk-000" / f"file-{shard_idx:03d}.mp4"
                    )
                    self.assertTrue(mp4_path.is_file(), f"Missing video shard {mp4_path}")
                    with av.open(str(mp4_path), mode="r") as container:
                        decoded_frames = sum(1 for _ in container.decode(video=0))
                    self.assertEqual(decoded_frames, expected_rows)

            # Verify streaming Chan's parallel variance stats match numpy exactly.
            stats = json.loads((exported_root / "meta" / "stats.json").read_text(encoding="utf-8"))
            state_arr = np.asarray(all_states, dtype=np.float64)
            np.testing.assert_allclose(stats["observation.state"]["min"], state_arr.min(axis=0), atol=1e-5)
            np.testing.assert_allclose(stats["observation.state"]["max"], state_arr.max(axis=0), atol=1e-5)
            np.testing.assert_allclose(stats["observation.state"]["mean"], state_arr.mean(axis=0), atol=1e-5)
            np.testing.assert_allclose(stats["observation.state"]["std"], state_arr.std(axis=0), atol=1e-5)
            self.assertEqual(stats["observation.state"]["count"], [30])
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_async_export_job_lifecycle_and_download(self) -> None:
        st_404, _, _ = self.request("POST", "/api/datasets/nonexistent_ds/export/jobs")
        self.assertEqual(st_404, 404)

        snapshot = load_export_snapshot(self.dataset_id, session=self.db)
        with (
            patch.object(export_job_manager, "_persist_to_db", False),
            patch("rovon_server.exporter.load_export_snapshot", return_value=snapshot),
        ):
            st_start, _, body_start = self.request(
                "POST",
                f"/api/datasets/{self.dataset_id}/export/jobs",
                json_body={"episodes_per_shard": 2},
            )
            self.assertEqual(st_start, 202)
            job = json.loads(body_start)
            job_id = str(job["job_id"])
            self.assertEqual(job["total_episodes"], 5)

            deadline = time.monotonic() + 15.0
            final_status = job
            while time.monotonic() < deadline:
                st_poll, _, body_poll = self.request(
                    "GET", f"/api/datasets/{self.dataset_id}/export/jobs/{job_id}"
                )
                self.assertEqual(st_poll, 200)
                final_status = json.loads(body_poll)
                if final_status["status"] in ("completed", "failed"):
                    break
                time.sleep(0.05)

            self.assertEqual(final_status["status"], "completed", final_status)
            self.assertEqual(final_status["progress_percent"], 100)
            self.assertEqual(final_status["total_shards"], 3)
            download_url = str(final_status["download_url"])

            st_dl, hdrs_dl, zip_bytes = self.request("GET", download_url)
            self.assertEqual(st_dl, 200)
            self.assertTrue(hdrs_dl.get("content-type", "").startswith("application/zip"))

        import io

        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            names = set(zf.namelist())
            self.assertIn(f"{self.dataset_id}_exported/meta/info.json", names)
            self.assertIn(f"{self.dataset_id}_exported/data/chunk-000/file-002.parquet", names)

        self.assertEqual(
            self.request("GET", f"/api/datasets/{self.dataset_id}/export/jobs/missing_job")[0],
            404,
        )


if __name__ == "__main__":
    unittest.main()
