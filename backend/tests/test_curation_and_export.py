"""PostgreSQL integration tests for clip-array curation, Undo/Redo, rescan preservation, and ZIP export."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
import uuid
import zipfile
from fractions import Fraction
from pathlib import Path
from unittest.mock import patch

import av
import numpy as np
import pandas as pd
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


def _encode_synthetic_mp4(path: Path, total_frames: int, fps: int, base_color: tuple[int, int, int]) -> None:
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
            rgb[:, :, 0] = (base_color[0] + frame_idx * 5) % 256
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
) -> None:
    """Create a LeRobot v3.0 dataset with 2 PyAV MP4 cameras and distinguishable Parquet states."""
    ds_root = datasets_dir / dataset_id
    (ds_root / "meta" / "episodes" / "chunk-000").mkdir(parents=True, exist_ok=True)
    (ds_root / "data" / "chunk-000").mkdir(parents=True, exist_ok=True)

    total_frames = sum(episode_lengths)
    camera_keys = ("observation.images.top", "observation.images.wrist")
    for idx, cam_key in enumerate(camera_keys):
        mp4_path = ds_root / "videos" / cam_key / "chunk-000" / "file-000.mp4"
        _encode_synthetic_mp4(mp4_path, total_frames, fps, (30 + idx * 40, 80, 140))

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
        for cam_key in camera_keys:
            ep_rows[f"videos/{cam_key}/chunk_index"].append(0)
            ep_rows[f"videos/{cam_key}/file_index"].append(0)
            ep_rows[f"videos/{cam_key}/from_timestamp"].append(cursor / float(fps))
            ep_rows[f"videos/{cam_key}/to_timestamp"].append((cursor + ep_len) / float(fps))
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
        self.dataset_id = f"curate_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (20, 25, 18), TEST_FPS)

        self.env_patch = patch.dict(
            os.environ,
            {"TICKLAB_DATASETS_DIR": str(self.datasets_dir)},
        )
        self.env_patch.start()
        scan_datasets(datasets_dir=self.datasets_dir, session=self.db)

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

            for cam_key in ("observation.images.top", "observation.images.wrist"):
                mp4_out = exported_root / "videos" / cam_key / "chunk-000" / "file-000.mp4"
                with av.open(str(mp4_out), mode="r") as container:
                    decoded_count = sum(1 for _ in container.decode(video=0))
                self.assertEqual(decoded_count, 37)
        finally:
            import shutil

            shutil.rmtree(temp_dir, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
