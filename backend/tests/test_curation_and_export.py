"""PostgreSQL integration tests for clip-array curation, Undo/Redo, rescan preservation, and ZIP export."""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import struct
import tempfile
import unittest
import uuid
import zipfile
from collections.abc import Iterator
from fractions import Fraction
from pathlib import Path
from unittest.mock import patch

import av
import numpy as np
import pandas as pd
from PIL import Image
import pyarrow as pa
import pyarrow.parquet as pq

from ticklab_server.editor import EditValidationError, slice_clips
from ticklab_server.exporter import export_dataset_zip
from ticklab_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase

TEST_FPS = 10
VIDEO_WIDTH = 64
VIDEO_HEIGHT = 48


def _encode_synthetic_mp4(
    path: Path,
    total_frames: int,
    fps: int,
    base_color: tuple[int, int, int],
    color_step: int = 5,
) -> None:
    """Encode a deterministic H.264 MP4 with ``total_frames`` frames via PyAV."""
    path.parent.mkdir(parents=True, exist_ok=True)
    container = av.open(str(path), mode="w", options={"movflags": "faststart"})
    try:
        stream = container.add_stream("libx264", rate=fps)
        stream.width = VIDEO_WIDTH
        stream.height = VIDEO_HEIGHT
        stream.pix_fmt = "yuv420p"
        stream.time_base = Fraction(1, fps)
        stream.options = {"g": str(fps), "bf": "0", "preset": "ultrafast", "crf": "23"}

        for frame_idx in range(total_frames):
            rgb = np.zeros((VIDEO_HEIGHT, VIDEO_WIDTH, 3), dtype=np.uint8)
            rgb[:, :, 0] = (base_color[0] + frame_idx * color_step) % 256
            rgb[:, :, 1] = base_color[1]
            rgb[:, :, 2] = base_color[2]
            video_frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
            video_frame.pts = frame_idx
            for pkt in stream.encode(video_frame):
                container.mux(pkt)

        for pkt in stream.encode():
            container.mux(pkt)
    finally:
        container.close()


def _create_real_lerobot_dataset(
    datasets_dir: Path,
    dataset_id: str,
    episode_lengths: tuple[int, ...] = (20, 25, 18),
    fps: int = TEST_FPS,
    color_step: int = 5,
    video_timestamp_jitter_frames: float = 0.0,
    top_base_r: int = 30,
) -> None:
    """Create a LeRobot v3.0 dataset with 2 PyAV MP4 cameras and distinguishable Parquet states."""
    ds_root = datasets_dir / dataset_id
    (ds_root / "meta" / "episodes" / "chunk-000").mkdir(parents=True, exist_ok=True)
    (ds_root / "data" / "chunk-000").mkdir(parents=True, exist_ok=True)

    total_frames = sum(episode_lengths)
    camera_keys = ("observation.images.top", "observation.images.wrist")
    for idx, cam_key in enumerate(camera_keys):
        mp4_path = ds_root / "videos" / cam_key / "chunk-000" / "file-000.mp4"
        _encode_synthetic_mp4(
            mp4_path,
            total_frames,
            fps,
            (top_base_r + idx * 40, 80, 140),
            color_step=color_step,
        )

    info = {
        "codebase_version": "v3.0",
        "robot_type": "so101",
        "total_episodes": len(episode_lengths),
        "total_frames": total_frames,
        "total_tasks": len(episode_lengths),
        "chunks_size": 1000,
        "fps": fps,
        "splits": {"train": f"0:{len(episode_lengths)}"},
        "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
        "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
        "features": {
            "observation.state": {"dtype": "float32", "shape": [2], "names": ["ep", "local_frame"]},
            "action": {"dtype": "float32", "shape": [2], "names": ["ep", "next_frame"]},
            "observation.images.top": {
                "dtype": "video",
                "shape": [VIDEO_HEIGHT, VIDEO_WIDTH, 3],
                "names": ["height", "width", "channels"],
                "info": {"video.height": VIDEO_HEIGHT, "video.width": VIDEO_WIDTH, "video.fps": fps, "video.codec": "h264", "video.pix_fmt": "yuv420p"},
            },
            "observation.images.wrist": {
                "dtype": "video",
                "shape": [VIDEO_HEIGHT, VIDEO_WIDTH, 3],
                "names": ["height", "width", "channels"],
                "info": {"video.height": VIDEO_HEIGHT, "video.width": VIDEO_WIDTH, "video.fps": fps, "video.codec": "h264", "video.pix_fmt": "yuv420p"},
            },
            "timestamp": {"dtype": "float32", "shape": [1], "names": None},
            "frame_index": {"dtype": "int64", "shape": [1], "names": None},
            "episode_index": {"dtype": "int64", "shape": [1], "names": None},
            "index": {"dtype": "int64", "shape": [1], "names": None},
            "task_index": {"dtype": "int64", "shape": [1], "names": None},
        },
    }
    (ds_root / "meta" / "info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")

    task_texts = [f"task_{ep_idx}" for ep_idx in range(len(episode_lengths))]
    pd.DataFrame(
        {"task_index": list(range(len(task_texts)))},
        index=pd.Index(task_texts, name="task"),
    ).to_parquet(ds_root / "meta" / "tasks.parquet")

    ep_col: list[int] = []
    frame_col: list[int] = []
    index_col: list[int] = []
    task_col: list[int] = []
    ts_col: list[float] = []
    state_col: list[list[float]] = []
    action_col: list[list[float]] = []

    ep_rows: dict[str, list[object]] = {
        "episode_index": [],
        "tasks": [],
        "length": [],
        "data/chunk_index": [],
        "data/file_index": [],
        "dataset_from_index": [],
        "dataset_to_index": [],
        "meta/episodes/chunk_index": [],
        "meta/episodes/file_index": [],
    }
    for cam_key in camera_keys:
        ep_rows[f"videos/{cam_key}/chunk_index"] = []
        ep_rows[f"videos/{cam_key}/file_index"] = []
        ep_rows[f"videos/{cam_key}/from_timestamp"] = []
        ep_rows[f"videos/{cam_key}/to_timestamp"] = []

    cursor = 0
    for ep_idx, ep_len in enumerate(episode_lengths):
        for local_f in range(ep_len):
            ep_col.append(ep_idx)
            frame_col.append(local_f)
            index_col.append(cursor + local_f)
            task_col.append(ep_idx)
            ts_col.append(local_f / float(fps))
            # Encode (ep_idx, local_f) directly so exported rows can be verified frame-by-frame.
            state_col.append([float(ep_idx), float(local_f)])
            action_col.append([float(ep_idx), float(local_f + 1)])

        ep_rows["episode_index"].append(ep_idx)
        ep_rows["tasks"].append([task_texts[ep_idx]])
        ep_rows["length"].append(ep_len)
        ep_rows["data/chunk_index"].append(0)
        ep_rows["data/file_index"].append(0)
        ep_rows["dataset_from_index"].append(cursor)
        ep_rows["dataset_to_index"].append(cursor + ep_len)
        ep_rows["meta/episodes/chunk_index"].append(0)
        ep_rows["meta/episodes/file_index"].append(0)
        jitter_s = (video_timestamp_jitter_frames / float(fps)) if ep_idx > 0 else 0.0
        for cam_key in camera_keys:
            ep_rows[f"videos/{cam_key}/chunk_index"].append(0)
            ep_rows[f"videos/{cam_key}/file_index"].append(0)
            ep_rows[f"videos/{cam_key}/from_timestamp"].append(cursor / float(fps) + jitter_s)
            ep_rows[f"videos/{cam_key}/to_timestamp"].append((cursor + ep_len) / float(fps) + jitter_s)
        cursor += ep_len

    pq.write_table(
        pa.table(
            {
                "episode_index": pa.array(ep_col, type=pa.int64()),
                "frame_index": pa.array(frame_col, type=pa.int64()),
                "index": pa.array(index_col, type=pa.int64()),
                "task_index": pa.array(task_col, type=pa.int64()),
                "timestamp": pa.array(ts_col, type=pa.float32()),
                "observation.state": pa.array(state_col, type=pa.list_(pa.float32(), 2)),
                "action": pa.array(action_col, type=pa.list_(pa.float32(), 2)),
            }
        ),
        ds_root / "data" / "chunk-000" / "file-000.parquet",
    )
    pq.write_table(
        pa.Table.from_pydict(ep_rows),
        ds_root / "meta" / "episodes" / "chunk-000" / "file-000.parquet",
    )


class TestSliceClips(unittest.TestCase):
    def test_slice_single_and_multi_clip_inclusive_bounds(self) -> None:
        clips = [
            {"source_episode_id": "ep0", "start_frame": 10, "end_frame": 19},
            {"source_episode_id": "ep1", "start_frame": 5, "end_frame": 14},
        ]
        # Total logical frames = 10 + 10 = 20 ([0..19]).
        sliced = slice_clips(clips, 8, 12)
        self.assertEqual(
            sliced,
            [
                {"source_episode_id": "ep0", "start_frame": 18, "end_frame": 19},
                {"source_episode_id": "ep1", "start_frame": 5, "end_frame": 7},
            ],
        )

    def test_slice_single_frame_boundary(self) -> None:
        clips = [{"source_episode_id": "ep0", "start_frame": 4, "end_frame": 10}]
        self.assertEqual(
            slice_clips(clips, 0, 0),
            [{"source_episode_id": "ep0", "start_frame": 4, "end_frame": 4}],
        )

    def test_slice_invalid_bounds_raises(self) -> None:
        clips = [{"source_episode_id": "ep0", "start_frame": 0, "end_frame": 9}]
        with self.assertRaises(EditValidationError):
            slice_clips(clips, 5, 4)
        with self.assertRaises(EditValidationError):
            slice_clips(clips, 0, 10)


class TestCurationAndExport(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="ticklab_pg_curate_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.cache_dir = Path(self.tmp_dir.name) / "cache"
        self.dataset_id = f"curate_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (20, 25, 18), TEST_FPS)

        self.env_patch = patch.dict(
            os.environ,
            {
                "TICKLAB_DATASETS_DIR": str(self.datasets_dir),
                "TICKLAB_CACHE_DIR": str(self.cache_dir),
            },
        )
        self.env_patch.start()
        scan_datasets(datasets_dir=self.datasets_dir, session=self.db)
        self.authenticate_test_user()
        self.assign_default_team_owner()

    def tearDown(self) -> None:
        self.env_patch.stop()
        self.tmp_dir.cleanup()
        super().tearDown()

    def _list_episodes(self) -> list[dict[str, object]]:
        status, _, body = self.request("GET", f"/api/datasets/{self.dataset_id}/episodes")
        self.assertEqual(status, 200)
        return list(json.loads(body))

    def test_full_curation_rescan_undo_redo_and_frame_exact_export(self) -> None:
        # 1. Verify initial scan baseline.
        initial_eps = self._list_episodes()
        self.assertEqual([ep["length"] for ep in initial_eps], [20, 25, 18])
        ep0_id = str(initial_eps[0]["id"])
        ep1_id = str(initial_eps[1]["id"])
        ep2_id = str(initial_eps[2]["id"])

        hist_status, _, hist_body = self.request("GET", f"/api/datasets/{self.dataset_id}/history")
        self.assertEqual(hist_status, 200)
        self.assertFalse(json.loads(hist_body)["can_undo"])

        # 2. Trim ep0 to inclusive [4, 15] -> 12 frames; check preview starts at frame 4.
        st, _, body_trim = self.request(
            "PATCH", f"/api/episodes/{ep0_id}/trim", json_body={"start_frame": 4, "end_frame": 15}
        )
        self.assertEqual(st, 200)
        trim_res = json.loads(body_trim)
        self.assertIsNotNone(trim_res["episode_detail"])
        self.assertEqual(trim_res["episode_detail"]["length"], 12)
        st_det, _, body_det = self.request("GET", f"/api/episodes/{ep0_id}")
        self.assertEqual(st_det, 200)
        det = json.loads(body_det)
        self.assertEqual(det["length"], 12)
        self.assertTrue(det["is_trimmed"])
        self.assertEqual(len(det["preview_rows"]), 10)
        self.assertEqual(det["preview_rows"][0]["frame_index"], 0)
        self.assertEqual(det["preview_rows"][0]["observation.state"], [0.0, 4.0])
        self.assertEqual(det["preview_rows"][9]["observation.state"], [0.0, 13.0])

        # 3. Split trimmed ep0 at frame 5 -> part1 (5 frames: src[4..8]) & part2 (7 frames: src[9..15]).
        st_split, _, body_split = self.request(
            "POST", f"/api/episodes/{ep0_id}/split", json_body={"split_at_frame": 5}
        )
        self.assertEqual(st_split, 200)
        split_res = json.loads(body_split)
        part1_id, part2_id = split_res["affected_episode_ids"]
        self.assertEqual(split_res["selected_episode_id"], part2_id)
        self.assertEqual(split_res["episode_detail"]["length"], 7)
        eps_after_split = self._list_episodes()
        self.assertEqual([ep["length"] for ep in eps_after_split], [5, 7, 25, 18])

        # 4. Merge part2 (7f) + ep1 (25f) -> 1 episode of 32 frames.
        st_merge, _, body_merge = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/merge",
            json_body={"episode_ids": [part2_id, ep1_id]},
        )
        self.assertEqual(st_merge, 200)
        merged_id = json.loads(body_merge)["selected_episode_id"]
        st_m_det, _, body_m_det = self.request("GET", f"/api/episodes/{merged_id}")
        self.assertEqual(st_m_det, 200)
        m_det = json.loads(body_m_det)
        self.assertEqual(m_det["length"], 32)
        self.assertTrue(m_det["is_merged"])
        self.assertEqual(m_det["clip_boundaries"], [7])

        # 5. Verify bulk resolved dataset metadata, on-demand Parquet preview, and telemetry endpoints.
        st_bulk, _, body_bulk = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/resolved"
        )
        self.assertEqual(st_bulk, 200)
        bulk_payload = json.loads(body_bulk)
        self.assertEqual(bulk_payload["dataset_id"], self.dataset_id)
        self.assertEqual(
            bulk_payload["video_stream_url_template"],
            f"/api/datasets/{self.dataset_id}/videos/{{camera_key}}/{{chunk_index}}/{{file_index}}",
        )
        self.assertEqual(len(bulk_payload["cameras"]), 2)
        self.assertEqual([ep["length"] for ep in bulk_payload["episodes"]], [5, 32, 18])

        st_prev, _, body_prev = self.request("GET", f"/api/episodes/{merged_id}/preview")
        self.assertEqual(st_prev, 200)
        prev_payload = json.loads(body_prev)
        self.assertEqual(len(prev_payload["preview_rows"]), 10)
        self.assertEqual(prev_payload["preview_rows"][0]["frame_index"], 0)
        self.assertEqual(prev_payload["preview_rows"][0]["observation.state"], [0.0, 9.0])
        self.assertEqual(prev_payload["preview_rows"][7]["observation.state"], [1.0, 0.0])

        st_tel, _, body_tel = self.request("GET", f"/api/episodes/{merged_id}/telemetry")
        self.assertEqual(st_tel, 200)
        tel_payload = json.loads(body_tel)
        self.assertEqual(tel_payload["total_frames"], 32)
        self.assertEqual(tel_payload["clip_boundaries"], [7])
        self.assertEqual(tel_payload["state_series"][0], [0.0] * 7 + [1.0] * 25)
        self.assertEqual(
            tel_payload["state_series"][1],
            [float(f) for f in range(9, 16)] + [float(f) for f in range(0, 25)],
        )

        # 5b. Reorder clips ([1, 0]) and test Unmerge -> then Undo both back to merged state.
        self.assertEqual(
            self.request(
                "PATCH", f"/api/episodes/{merged_id}/clips/reorder", json_body={"clip_indices": [1, 0]}
            )[0],
            200,
        )
        self.assertEqual(
            self.request(
                "POST", f"/api/episodes/{merged_id}/clips/unmerge", json_body={"clip_index": 1}
            )[0],
            200,
        )
        self.assertEqual(len(self._list_episodes()), 4)
        self.assertEqual(self.request("POST", f"/api/datasets/{self.dataset_id}/undo")[0], 200)
        self.assertEqual(self.request("POST", f"/api/datasets/{self.dataset_id}/undo")[0], 200)
        self.assertEqual([ep["length"] for ep in self._list_episodes()], [5, 32, 18])

        # 6. Edit task on merged episode and soft-delete ep2.
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/episodes/{merged_id}/task",
                json_body={"task_text": "merged custom task"},
            )[0],
            200,
        )
        self.assertEqual(self.request("DELETE", f"/api/episodes/{ep2_id}")[0], 200)

        # 7. Rescan must preserve all Trim/Split/Merge/Task/Delete curations!
        scan_res = scan_datasets(datasets_dir=self.datasets_dir, session=self.db)
        self.assertIn(self.dataset_id, scan_res.dataset_ids)
        eps_after_rescan = self._list_episodes()
        self.assertEqual([ep["length"] for ep in eps_after_rescan], [5, 32, 18])
        self.assertEqual(eps_after_rescan[1]["task_summary"], "merged custom task")
        self.assertTrue(eps_after_rescan[2]["is_deleted"])

        # 8. Undo all the way back to Initial baseline (5 edits: trim, split, merge, task, delete).
        for _ in range(5):
            st_u, _, _ = self.request("POST", f"/api/datasets/{self.dataset_id}/undo")
            self.assertEqual(st_u, 200)
        restored_initial = self._list_episodes()
        self.assertEqual([ep["length"] for ep in restored_initial], [20, 25, 18])
        self.assertFalse(any(ep["is_deleted"] for ep in restored_initial))

        # Redo all 5 edits back to the curated state.
        for _ in range(5):
            st_r, _, _ = self.request("POST", f"/api/datasets/{self.dataset_id}/redo")
            self.assertEqual(st_r, 200)
        restored_curated = self._list_episodes()
        self.assertEqual([ep["length"] for ep in restored_curated], [5, 32, 18])
        self.assertTrue(restored_curated[2]["is_deleted"])

        # 9. Export ZIP and verify Parquet rows, tasks, metadata, and decoded MP4 frame counts.
        temp_dir, zip_path, _ = export_dataset_zip(self.dataset_id, session=self.db)
        try:
            extract_dir = temp_dir / "unzipped"
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(extract_dir)
            exported_root = extract_dir / f"{self.dataset_id}_exported"

            info = json.loads((exported_root / "meta" / "info.json").read_text(encoding="utf-8"))
            self.assertEqual(info["total_episodes"], 2)
            self.assertEqual(info["total_frames"], 37)
            self.assertEqual(info["total_tasks"], 2)
            self.assertEqual(info["splits"], {"train": "0:2"})

            tasks_df = pd.read_parquet(exported_root / "meta" / "tasks.parquet")
            self.assertEqual(list(tasks_df.index), ["task_0", "merged custom task"])
            self.assertEqual(list(tasks_df["task_index"]), [0, 1])

            ep_meta = pq.read_table(
                exported_root / "meta" / "episodes" / "chunk-000" / "file-000.parquet"
            ).to_pydict()
            self.assertEqual(ep_meta["episode_index"], [0, 1])
            self.assertEqual(ep_meta["length"], [5, 32])
            self.assertEqual(ep_meta["dataset_from_index"], [0, 5])
            self.assertEqual(ep_meta["dataset_to_index"], [5, 37])
            self.assertAlmostEqual(ep_meta["videos/observation.images.top/from_timestamp"][0], 0.0, places=4)
            self.assertAlmostEqual(ep_meta["videos/observation.images.top/to_timestamp"][0], 0.5, places=4)
            self.assertAlmostEqual(ep_meta["videos/observation.images.top/from_timestamp"][1], 0.5, places=4)
            self.assertAlmostEqual(ep_meta["videos/observation.images.top/to_timestamp"][1], 3.7, places=4)

            data_tbl = pq.read_table(exported_root / "data" / "chunk-000" / "file-000.parquet")
            data_dict = data_tbl.to_pydict()
            self.assertEqual(data_tbl.num_rows, 37)
            self.assertEqual(data_dict["episode_index"], [0] * 5 + [1] * 32)
            self.assertEqual(data_dict["frame_index"], list(range(5)) + list(range(32)))
            self.assertEqual(data_dict["index"], list(range(37)))
            self.assertEqual(data_dict["task_index"], [0] * 5 + [1] * 32)

            expected_states = (
                [[0.0, float(f)] for f in range(4, 9)]
                + [[0.0, float(f)] for f in range(9, 16)]
                + [[1.0, float(f)] for f in range(0, 25)]
            )
            self.assertEqual(data_dict["observation.state"], expected_states)

            stats_data = json.loads((exported_root / "meta" / "stats.json").read_text(encoding="utf-8"))
            for stat_key in ("timestamp", "frame_index", "observation.state"):
                self.assertIn(stat_key, stats_data)
                self.assertEqual(stats_data[stat_key]["count"], [37])

            for cam_key in ("observation.images.top", "observation.images.wrist"):
                mp4_out = exported_root / "videos" / cam_key / "chunk-000" / "file-000.mp4"
                with av.open(str(mp4_out), mode="r") as container:
                    decoded_count = sum(1 for _ in container.decode(video=0))
                self.assertEqual(decoded_count, 37)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_export_frames_follow_trim_and_reverse_merge_with_timestamp_jitter(self) -> None:
        jitter_ds_id = f"jitter_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(
            self.datasets_dir,
            jitter_ds_id,
            episode_lengths=(8, 12, 8),
            fps=TEST_FPS,
            color_step=8,
            video_timestamp_jitter_frames=0.4,
            top_base_r=10,
        )
        scan_datasets(datasets_dir=self.datasets_dir, session=self.db)

        st_list, _, body_list = self.request("GET", f"/api/datasets/{jitter_ds_id}/episodes")
        self.assertEqual(st_list, 200)
        episodes = json.loads(body_list)
        ep0_id = str(episodes[0]["id"])
        ep1_id = str(episodes[1]["id"])
        ep2_id = str(episodes[2]["id"])

        st_trim, _, _ = self.request(
            "PATCH", f"/api/episodes/{ep1_id}/trim", json_body={"start_frame": 5, "end_frame": 10}
        )
        self.assertEqual(st_trim, 200)

        st_merge, _, _ = self.request(
            "POST",
            f"/api/datasets/{jitter_ds_id}/episodes/merge",
            json_body={"episode_ids": [ep2_id, ep0_id]},
        )
        self.assertEqual(st_merge, 200)

        temp_dir, zip_path, _ = export_dataset_zip(jitter_ds_id, session=self.db)
        try:
            extract_dir = temp_dir / "unzipped"
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(extract_dir)
            exported_root = extract_dir / f"{jitter_ds_id}_exported"

            ep_meta = pq.read_table(
                exported_root / "meta" / "episodes" / "chunk-000" / "file-000.parquet"
            ).to_pydict()
            self.assertEqual(ep_meta["length"], [6, 16])

            data_dict = pq.read_table(
                exported_root / "data" / "chunk-000" / "file-000.parquet"
            ).to_pydict()
            expected_states = (
                [[1.0, float(f)] for f in range(5, 11)]
                + [[2.0, float(f)] for f in range(0, 8)]
                + [[0.0, float(f)] for f in range(0, 8)]
            )
            self.assertEqual(data_dict["observation.state"], expected_states)

            top_mp4 = exported_root / "videos" / "observation.images.top" / "chunk-000" / "file-000.mp4"
            observed_global_indices: list[int] = []
            with av.open(str(top_mp4), mode="r") as container:
                for frame in container.decode(video=0):
                    r_mean = float(frame.to_ndarray(format="rgb24")[:, :, 0].mean())
                    best_g = min(range(28), key=lambda g: abs(r_mean - (10 + 8 * g)))
                    observed_global_indices.append(best_g)

            self.assertEqual(len(observed_global_indices), 22)
            expected_global_indices = list(range(13, 19)) + list(range(20, 28)) + list(range(0, 8))
            self.assertEqual(observed_global_indices, expected_global_indices)
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)

    def test_export_endpoint_streams_zip_and_removes_staging_dir(self) -> None:
        @contextlib.contextmanager
        def _test_session_scope(_session: object = None) -> Iterator[object]:
            yield self.db

        created_temp_dirs: list[Path] = []
        real_mkdtemp = tempfile.mkdtemp

        def _mkdtemp_spy(*args: object, **kwargs: object) -> str:
            path_str = real_mkdtemp(*args, **kwargs)  # type: ignore[arg-type]
            created_temp_dirs.append(Path(path_str))
            return path_str

        with (
            patch("ticklab_server.exporter.session_scope", side_effect=_test_session_scope),
            patch("ticklab_server.exporter.tempfile.mkdtemp", side_effect=_mkdtemp_spy),
        ):
            status, headers, body = self.request("GET", f"/api/datasets/{self.dataset_id}/export")
            status_404, _, _ = self.request("GET", "/api/datasets/nonexistent_dataset/export")

        self.assertEqual(status, 200)
        self.assertTrue(headers.get("content-type", "").startswith("application/zip"))
        self.assertIn("_exported.zip", headers.get("content-disposition", ""))
        with zipfile.ZipFile(io.BytesIO(body), "r") as zf:
            self.assertIn(f"{self.dataset_id}_exported/meta/info.json", zf.namelist())
        self.assertEqual(len(created_temp_dirs), 1)
        self.assertFalse(created_temp_dirs[0].exists())
        self.assertEqual(status_404, 404)

    def test_workspace_bootstrap_pagination_and_sql_dataset_stats(self) -> None:
        st_boot, _, body_boot = self.request(
            "GET", f"/api/workspace/bootstrap?dataset_id={self.dataset_id}&limit=2"
        )
        self.assertEqual(st_boot, 200)
        boot = json.loads(body_boot)
        self.assertEqual(boot["selected_dataset_id"], self.dataset_id)
        self.assertGreaterEqual(len(boot["datasets"]), 1)

        page0 = boot["initial_page"]
        self.assertIsNotNone(page0)
        self.assertEqual(len(page0["episodes"]), 2)
        self.assertTrue(page0["has_more"])
        self.assertEqual(page0["total_count"], 3)
        self.assertEqual(page0["active_count"], 3)
        self.assertEqual(page0["deleted_count"], 0)
        self.assertIsNotNone(page0["initial_episode_detail"])
        self.assertEqual(page0["initial_episode_detail"]["preview_rows"], [])

        st_p1, _, body_p1 = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/page?offset=2&limit=2"
        )
        self.assertEqual(st_p1, 200)
        page1 = json.loads(body_p1)
        self.assertEqual(len(page1["episodes"]), 1)
        self.assertFalse(page1["has_more"])
        self.assertEqual(page1["total_count"], 3)

        st_q, _, body_q = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/page?q=task_1"
        )
        self.assertEqual(st_q, 200)
        page_q = json.loads(body_q)
        self.assertEqual(len(page_q["episodes"]), 1)
        self.assertEqual(page_q["episodes"][0]["task_summary"], "task_1")

        ep1_id = str(page0["episodes"][1]["id"])
        st_del, _, _ = self.request("DELETE", f"/api/episodes/{ep1_id}")
        self.assertEqual(st_del, 200)

        st_act, _, body_act = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/episodes/page?include_deleted=false&limit=10",
        )
        self.assertEqual(st_act, 200)
        page_act = json.loads(body_act)
        self.assertEqual(len(page_act["episodes"]), 2)
        self.assertEqual(page_act["active_count"], 2)
        self.assertEqual(page_act["deleted_count"], 1)

        st_ds, _, body_ds = self.request("GET", "/api/datasets")
        self.assertEqual(st_ds, 200)
        ds_entry = next(d for d in json.loads(body_ds) if d["id"] == self.dataset_id)
        self.assertEqual(ds_entry["active_episodes"], 2)
        self.assertEqual(ds_entry["deleted_episodes"], 1)
        self.assertEqual(ds_entry["total_frames"], 38)  # 20 + 18 active frames
        self.assertEqual(ds_entry["total_tasks"], 2)

        ep0_id = str(page0["episodes"][0]["id"])
        st_det, _, body_det = self.request("GET", f"/api/episodes/{ep0_id}?include_preview=false")
        self.assertEqual(st_det, 200)
        det_no_prev = json.loads(body_det)
        self.assertEqual(det_no_prev["preview_rows"], [])
        self.assertEqual(len(det_no_prev["clips"]), 1)

    def test_video_frame_preview_endpoint_and_etag(self) -> None:
        st0, hdr0, body0 = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0/frame?t=0.0&w=320",
        )
        self.assertEqual(st0, 200)
        self.assertEqual(hdr0.get("content-type"), "image/jpeg")
        etag = hdr0.get("etag", "")
        self.assertTrue(etag)
        with Image.open(io.BytesIO(body0)) as img0:
            self.assertEqual(img0.format, "JPEG")
            self.assertLessEqual(img0.width, 320)
            r_mean_t0 = float(np.asarray(img0)[:, :, 0].mean())

        st_304, _, body_304 = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0/frame?t=0.0&w=320",
            headers={"If-None-Match": etag},
        )
        self.assertEqual(st_304, 304)
        self.assertEqual(body_304, b"")

        st1, _, body1 = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0/frame?t=1.0&w=320",
        )
        self.assertEqual(st1, 200)
        with Image.open(io.BytesIO(body1)) as img1:
            r_mean_t1 = float(np.asarray(img1)[:, :, 0].mean())
        # Synthetic dataset ramps R by color_step=5 per frame at 10 fps -> t=1.0s is +50 brighter.
        self.assertGreater(r_mean_t1, r_mean_t0 + 25.0)

        self.assertEqual(
            self.request("GET", "/api/datasets/unknown_ds/videos/observation.images.top/0/0/frame")[0],
            404,
        )
        self.assertEqual(
            self.request(
                "GET", f"/api/datasets/{self.dataset_id}/videos/observation.images.invalid/0/0/frame"
            )[0],
            404,
        )

    def test_sprite_sheet_lazy_cache_and_fast_episode_frame(self) -> None:
        st_page, _, body_page = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/page?limit=10"
        )
        self.assertEqual(st_page, 200)
        ep0 = json.loads(body_page)["episodes"][0]
        self.assertEqual(ep0["preview_source_episode_index"], 0)
        self.assertEqual(ep0["preview_start_frame"], 0)
        ep0_id = str(ep0["id"])

        st_sp, hdr_sp, body_sp = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/sprites/observation.images.top/0"
        )
        self.assertEqual(st_sp, 200)
        self.assertIn(hdr_sp.get("content-type"), ("image/webp", "image/jpeg"))
        self.assertEqual(hdr_sp.get("x-ticklab-sprite-cols"), "10")
        self.assertEqual(hdr_sp.get("x-ticklab-sprite-rows"), "1")
        self.assertEqual(hdr_sp.get("x-ticklab-sprite-tile-width"), "240")
        self.assertEqual(hdr_sp.get("x-ticklab-sprite-tile-height"), "135")
        etag_sp = hdr_sp.get("etag", "")
        self.assertTrue(etag_sp)

        with Image.open(io.BytesIO(body_sp)) as sprite_img:
            self.assertEqual(sprite_img.size, (2400, 135))
            sprite_arr = np.asarray(sprite_img)
            r_slot0 = float(sprite_arr[67, 120, 0])
            r_slot1 = float(sprite_arr[67, 240 + 120, 0])
            self.assertGreater(r_slot1, r_slot0 + 40.0)

        cached_files = list((self.cache_dir / "sprites").rglob("block_00000_*"))
        self.assertEqual(len(cached_files), 1)

        st_sp_304, _, _ = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/sprites/observation.images.top/0",
            headers={"If-None-Match": etag_sp},
        )
        self.assertEqual(st_sp_304, 304)

        self.assertEqual(
            self.request(
                "GET", f"/api/datasets/{self.dataset_id}/sprites/observation.images.top/99"
            )[0],
            404,
        )

        st_fast, hdr_fast, body_fast = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0/frame?t=1.0&w=320&fast=true",
        )
        self.assertEqual(st_fast, 200)
        self.assertEqual(hdr_fast.get("content-type"), "image/jpeg")
        with Image.open(io.BytesIO(body_fast)) as img_fast:
            self.assertLessEqual(img_fast.width, 320)

        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/episodes/{ep0_id}/trim",
                json_body={"start_frame": 4, "end_frame": 15},
            )[0],
            200,
        )
        st_trimmed_page, _, body_trimmed_page = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/page?limit=10"
        )
        self.assertEqual(st_trimmed_page, 200)
        self.assertEqual(json.loads(body_trimmed_page)["episodes"][0]["preview_start_frame"], 4)

        st_ep_fast, hdr_ep_fast, body_ep_fast = self.request(
            "GET", f"/api/episodes/{ep0_id}/frame/observation.images.top?w=320&fast=true"
        )
        self.assertEqual(st_ep_fast, 200)
        self.assertEqual(hdr_ep_fast.get("content-type"), "image/jpeg")
        etag_ep_fast = hdr_ep_fast.get("etag", "")
        self.assertTrue(etag_ep_fast)
        with Image.open(io.BytesIO(body_ep_fast)) as img_ep:
            self.assertLessEqual(img_ep.width, 320)

        self.assertEqual(
            self.request(
                "GET",
                f"/api/episodes/{ep0_id}/frame/observation.images.top?w=320&fast=true",
                headers={"If-None-Match": etag_ep_fast},
            )[0],
            304,
        )
        self.assertEqual(
            self.request("GET", "/api/episodes/unknown/frame/observation.images.top")[0],
            404,
        )

    def test_telemetry_block_lazy_cache_and_binary_format(self) -> None:
        st_page, _, body_page = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/page?limit=10"
        )
        self.assertEqual(st_page, 200)
        ep0_id = str(json.loads(body_page)["episodes"][0]["id"])

        st_ep_tel, _, body_ep_tel = self.request("GET", f"/api/episodes/{ep0_id}/telemetry")
        self.assertEqual(st_ep_tel, 200)
        ep0_tel = json.loads(body_ep_tel)

        st_tb, hdr_tb, body_tb = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/telemetry/blocks/0"
        )
        self.assertEqual(st_tb, 200)
        self.assertEqual(hdr_tb.get("content-type"), "application/octet-stream")
        self.assertEqual(hdr_tb.get("x-ticklab-telemetry-samples"), "64")
        etag_tb = hdr_tb.get("etag", "")
        self.assertTrue(etag_tb)

        magic, slots, samples, s_dim, a_dim, meta_len, payload_offset, _reserved = (
            struct.unpack_from("<4sIIIIIII", body_tb, 0)
        )
        self.assertEqual(magic, b"TLB1")
        self.assertGreaterEqual(slots, 2)
        self.assertEqual(samples, 64)
        self.assertEqual(payload_offset % 4, 0)
        self.assertGreaterEqual(payload_offset, 32 + meta_len)

        meta = json.loads(body_tb[32 : 32 + meta_len].decode("utf-8"))
        self.assertEqual(meta["fps"], ep0_tel["fps"])
        self.assertEqual(len(meta["state_names"]), s_dim)
        self.assertEqual(len(meta["action_names"]), a_dim)

        slot_total_frames = np.frombuffer(
            body_tb, dtype="<u4", count=slots, offset=payload_offset
        )
        slot_sample_counts = np.frombuffer(
            body_tb, dtype="<u4", count=slots, offset=payload_offset + slots * 4
        )
        self.assertEqual(int(slot_total_frames[0]), ep0_tel["total_frames"])
        self.assertEqual(int(slot_sample_counts[0]), min(64, ep0_tel["total_frames"]))

        data_offset = payload_offset + slots * 8
        if s_dim > 0:
            state_arr = np.frombuffer(
                body_tb, dtype="<f4", count=slots * s_dim * samples, offset=data_offset
            ).reshape(slots, s_dim, samples)
            self.assertAlmostEqual(
                float(state_arr[0, 0, 0]),
                float(ep0_tel["state_series"][0][0]),
                places=4,
            )

        cached_files = list((self.cache_dir / "telemetry").rglob("block_00000_*.tlb"))
        self.assertEqual(len(cached_files), 1)

        st_tb_304, _, _ = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/telemetry/blocks/0",
            headers={"If-None-Match": etag_tb},
        )
        self.assertEqual(st_tb_304, 304)

        self.assertEqual(
            self.request("GET", f"/api/datasets/{self.dataset_id}/telemetry/blocks/99")[0],
            404,
        )


if __name__ == "__main__":
    unittest.main()
