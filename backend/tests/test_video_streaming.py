"""Unit and PostgreSQL integration tests for bounded HTTP Range and video streaming."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import pyarrow as pa
import pyarrow.parquet as pq

from ticklab_server.scanner import scan_datasets
from ticklab_server.services import MAX_RANGE_CHUNK_BYTES, InvalidRangeError, parse_byte_range

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase


def _create_dummy_lerobot_dataset(datasets_dir: Path, dataset_id: str, video_bytes: bytes) -> None:
    """Create a minimal LeRobot v3.0 dataset with two episodes sharing one MP4 file."""
    ds_root = datasets_dir / dataset_id
    (ds_root / "meta" / "episodes" / "chunk-000").mkdir(parents=True, exist_ok=True)
    (ds_root / "data" / "chunk-000").mkdir(parents=True, exist_ok=True)
    (ds_root / "videos" / "observation.images.top" / "chunk-000").mkdir(parents=True, exist_ok=True)

    video_path = ds_root / "videos" / "observation.images.top" / "chunk-000" / "file-000.mp4"
    video_path.write_bytes(video_bytes)

    info = {
        "codebase_version": "v3.0",
        "robot_type": "so101",
        "total_episodes": 2,
        "total_frames": 20,
        "total_tasks": 1,
        "chunks_size": 1000,
        "fps": 30,
        "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
        "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
        "features": {
            "observation.images.top": {
                "dtype": "video",
                "shape": [480, 640, 3],
                "names": ["height", "width", "channels"],
                "info": {
                    "video.height": 480,
                    "video.width": 640,
                    "video.fps": 30,
                    "video.codec": "h264",
                    "video.pix_fmt": "yuv420p",
                },
            },
            "observation.state": {
                "dtype": "float32",
                "shape": [2],
                "names": ["j0", "j1"],
            },
            "action": {
                "dtype": "float32",
                "shape": [2],
                "names": ["j0", "j1"],
            },
        },
    }
    (ds_root / "meta" / "info.json").write_text(json.dumps(info), encoding="utf-8")

    data_table = pa.table(
        {
            "episode_index": pa.array([0] * 10 + [1] * 10, type=pa.int64()),
            "frame_index": pa.array(list(range(10)) + list(range(10)), type=pa.int64()),
            "index": pa.array(list(range(20)), type=pa.int64()),
            "task_index": pa.array([0] * 20, type=pa.int64()),
            "timestamp": pa.array([i / 30.0 for i in range(10)] * 2, type=pa.float32()),
            "observation.state": pa.array(
                [[float(i), float(i)] for i in range(20)], type=pa.list_(pa.float32(), 2)
            ),
            "action": pa.array(
                [[float(i), float(i)] for i in range(20)], type=pa.list_(pa.float32(), 2)
            ),
        }
    )
    pq.write_table(data_table, ds_root / "data" / "chunk-000" / "file-000.parquet")

    episodes_table = pa.table(
        {
            "episode_index": pa.array([0, 1], type=pa.int64()),
            "tasks": pa.array([["pick cube"], ["place cube"]]),
            "length": pa.array([10, 10], type=pa.int64()),
            "data/chunk_index": pa.array([0, 0], type=pa.int64()),
            "data/file_index": pa.array([0, 0], type=pa.int64()),
            "dataset_from_index": pa.array([0, 10], type=pa.int64()),
            "dataset_to_index": pa.array([10, 20], type=pa.int64()),
            "videos/observation.images.top/chunk_index": pa.array([0, 0], type=pa.int64()),
            "videos/observation.images.top/file_index": pa.array([0, 0], type=pa.int64()),
            "videos/observation.images.top/from_timestamp": pa.array([0.0, 10.0 / 30.0], type=pa.float64()),
            "videos/observation.images.top/to_timestamp": pa.array([10.0 / 30.0, 20.0 / 30.0], type=pa.float64()),
        }
    )
    pq.write_table(episodes_table, ds_root / "meta" / "episodes" / "chunk-000" / "file-000.parquet")


class TestParseByteRange(unittest.TestCase):
    def test_open_ended_range_is_capped_for_large_files(self) -> None:
        large_size = 209 * 1024 * 1024
        start, end = parse_byte_range("bytes=0-", large_size, max_range_bytes=MAX_RANGE_CHUNK_BYTES)
        self.assertEqual((start, end), (0, MAX_RANGE_CHUNK_BYTES - 1))

    def test_oversized_explicit_range_is_capped(self) -> None:
        large_size = 209 * 1024 * 1024
        start, end = parse_byte_range(
            "bytes=0-100000000", large_size, max_range_bytes=MAX_RANGE_CHUNK_BYTES
        )
        self.assertEqual((start, end), (0, MAX_RANGE_CHUNK_BYTES - 1))

    def test_continuation_open_ended_range_advances_window(self) -> None:
        large_size = 209 * 1024 * 1024
        start, end = parse_byte_range(
            f"bytes={MAX_RANGE_CHUNK_BYTES}-",
            large_size,
            max_range_bytes=MAX_RANGE_CHUNK_BYTES,
        )
        self.assertEqual((start, end), (MAX_RANGE_CHUNK_BYTES, 2 * MAX_RANGE_CHUNK_BYTES - 1))

    def test_small_range_returns_exact_bounds(self) -> None:
        self.assertEqual(
            parse_byte_range("bytes=100-500", 10_000, max_range_bytes=MAX_RANGE_CHUNK_BYTES),
            (100, 500),
        )

    def test_suffix_range_respects_cap_from_file_end(self) -> None:
        self.assertEqual(
            parse_byte_range("bytes=-512", 10_000, max_range_bytes=MAX_RANGE_CHUNK_BYTES),
            (9_488, 9_999),
        )
        file_size = 20_000_000
        self.assertEqual(
            parse_byte_range("bytes=-10000000", file_size, max_range_bytes=MAX_RANGE_CHUNK_BYTES),
            (file_size - MAX_RANGE_CHUNK_BYTES, file_size - 1),
        )

    def test_invalid_ranges_raise_error(self) -> None:
        with self.assertRaises(InvalidRangeError):
            parse_byte_range("bytes=0-", 0)
        with self.assertRaises(InvalidRangeError):
            parse_byte_range("items=0-10", 100)
        with self.assertRaises(InvalidRangeError):
            parse_byte_range("bytes=0-1,2-3", 100)
        with self.assertRaises(InvalidRangeError):
            parse_byte_range("bytes=200-300", 100)
        with self.assertRaises(InvalidRangeError):
            parse_byte_range("bytes=50-10", 100)
        with self.assertRaises(InvalidRangeError):
            parse_byte_range("bytes=-0", 100)
        with self.assertRaises(ValueError):
            parse_byte_range("bytes=0-", 100, max_range_bytes=0)


class TestVideoStreamingEndpoints(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="ticklab_pg_stream_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"sample_ds_{uuid.uuid4().hex[:8]}"
        self.video_payload = bytes((i % 251 for i in range(5000)))
        _create_dummy_lerobot_dataset(self.datasets_dir, self.dataset_id, self.video_payload)

        self.env_patch = patch.dict(
            os.environ,
            {"TICKLAB_DATASETS_DIR": str(self.datasets_dir)},
        )
        self.env_patch.start()
        scan_datasets(datasets_dir=self.datasets_dir, session=self.db)

        status, _, body = self.request("GET", f"/api/datasets/{self.dataset_id}/episodes")
        self.assertEqual(status, 200)
        episodes = json.loads(body)
        self.ep0_id = str(episodes[0]["id"])
        self.ep1_id = str(episodes[1]["id"])

    def tearDown(self) -> None:
        self.env_patch.stop()
        self.tmp_dir.cleanup()
        super().tearDown()

    def test_episodes_sharing_mp4_emit_identical_physical_stream_url(self) -> None:
        status0, _, body0 = self.request("GET", f"/api/episodes/{self.ep0_id}")
        status1, _, body1 = self.request("GET", f"/api/episodes/{self.ep1_id}")
        self.assertEqual(status0, 200)
        self.assertEqual(status1, 200)

        detail0 = json.loads(body0)
        detail1 = json.loads(body1)
        url0 = detail0["clips"][0]["cameras"][0]["stream_url"]
        url1 = detail1["clips"][0]["cameras"][0]["stream_url"]
        expected = f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0"
        self.assertEqual(url0, expected)
        self.assertEqual(url1, expected)

    def test_dataset_video_caps_open_ended_range_and_sets_cache_headers(self) -> None:
        with patch("ticklab_server.routers.MAX_RANGE_CHUNK_BYTES", 1024):
            status1, hdrs1, body1 = self.request(
                "GET",
                f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0",
                headers={"Range": "bytes=0-"},
            )
            self.assertEqual(status1, 206)
            self.assertEqual(hdrs1["accept-ranges"], "bytes")
            self.assertEqual(hdrs1["cache-control"], "private, max-age=3600")
            self.assertIn("etag", hdrs1)
            self.assertEqual(hdrs1["content-range"], "bytes 0-1023/5000")
            self.assertEqual(hdrs1["content-length"], "1024")
            self.assertEqual(body1, self.video_payload[:1024])

            status2, hdrs2, body2 = self.request(
                "GET",
                f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0",
                headers={"Range": "bytes=1024-"},
            )
            self.assertEqual(status2, 206)
            self.assertEqual(hdrs2["content-range"], "bytes 1024-2047/5000")
            self.assertEqual(body2, self.video_payload[1024:2048])

    def test_head_requests_and_conditional_headers(self) -> None:
        with patch("ticklab_server.routers.MAX_RANGE_CHUNK_BYTES", 1024):
            status_r, hdrs_r, body_r = self.request(
                "HEAD",
                f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0",
                headers={"Range": "bytes=0-"},
            )
            self.assertEqual(status_r, 206)
            self.assertEqual(hdrs_r["content-length"], "1024")
            self.assertEqual(hdrs_r["content-range"], "bytes 0-1023/5000")
            self.assertEqual(body_r, b"")

            status_full, hdrs_full, body_full = self.request(
                "HEAD",
                f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0",
            )
            self.assertEqual(status_full, 200)
            self.assertEqual(hdrs_full["content-length"], "5000")
            self.assertEqual(body_full, b"")

            etag = hdrs_full["etag"]
            status_304, _, _ = self.request(
                "GET",
                f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0",
                headers={"If-None-Match": etag},
            )
            self.assertEqual(status_304, 304)

            status_stale, _, body_stale = self.request(
                "GET",
                f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0",
                headers={"Range": "bytes=0-99", "If-Range": '"stale-etag"'},
            )
            self.assertEqual(status_stale, 200)
            self.assertEqual(len(body_stale), 5000)

    def test_legacy_episode_video_endpoint_remains_capped_and_compatible(self) -> None:
        with patch("ticklab_server.routers.MAX_RANGE_CHUNK_BYTES", 1024):
            status, hdrs, body = self.request(
                "GET",
                f"/api/episodes/{self.ep0_id}/videos/observation.images.top",
                headers={"Range": "bytes=0-"},
            )
            self.assertEqual(status, 206)
            self.assertEqual(hdrs["content-length"], "1024")
            self.assertEqual(body, self.video_payload[:1024])

    def test_invalid_video_requests_return_404_or_416(self) -> None:
        self.assertEqual(
            self.request("GET", "/api/datasets/unknown/videos/observation.images.top/0/0")[0],
            404,
        )
        self.assertEqual(
            self.request(
                "GET", f"/api/datasets/{self.dataset_id}/videos/observation.images.invalid/0/0"
            )[0],
            404,
        )
        self.assertEqual(
            self.request(
                "GET", f"/api/datasets/{self.dataset_id}/videos/observation.images.top/-1/0"
            )[0],
            404,
        )
        status_416, hdrs_416, _ = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/videos/observation.images.top/0/0",
            headers={"Range": "bytes=99999-"},
        )
        self.assertEqual(status_416, 416)
        self.assertEqual(hdrs_416["content-range"], "bytes */5000")


if __name__ == "__main__":
    unittest.main()
