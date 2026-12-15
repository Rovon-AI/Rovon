"""PostgreSQL integration tests for workspace bootstrap, pagination, frame preview, sprites, and TLB1 telemetry."""

from __future__ import annotations

import io
import json
import os
import struct
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestMediaAndBootstrap(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_media_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.cache_dir = Path(self.tmp_dir.name) / "cache"
        self.dataset_id = f"media_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (20, 25, 18), TEST_FPS)

        self.env_patch = patch.dict(
            os.environ,
            {
                "ROVON_DATASETS_DIR": str(self.datasets_dir),
                "ROVON_CACHE_DIR": str(self.cache_dir),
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
        self.assertEqual(hdr_sp.get("x-rovon-sprite-cols"), "10")
        self.assertEqual(hdr_sp.get("x-rovon-sprite-rows"), "1")
        self.assertEqual(hdr_sp.get("x-rovon-sprite-tile-width"), "240")
        self.assertEqual(hdr_sp.get("x-rovon-sprite-tile-height"), "135")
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
        self.assertEqual(hdr_tb.get("x-rovon-telemetry-samples"), "64")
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

    def test_corrupt_telemetry_cache_is_rebuilt_cleanly(self) -> None:
        st_tb, _, body_tb = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/telemetry/blocks/0"
        )
        self.assertEqual(st_tb, 200)
        self.assertEqual(body_tb[:4], b"TLB1")

        cached_files = list((self.cache_dir / "telemetry").rglob("block_00000_*.tlb"))
        self.assertEqual(len(cached_files), 1)
        cache_file = cached_files[0]

        # Corrupt the cached .tlb file on disk and verify the endpoint rebuilds it.
        cache_file.write_bytes(b"CORRUPT")
        st_rebuilt, _, body_rebuilt = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/telemetry/blocks/0"
        )
        self.assertEqual(st_rebuilt, 200)
        self.assertEqual(body_rebuilt[:4], b"TLB1")
        self.assertEqual(cache_file.read_bytes(), body_rebuilt)


if __name__ == "__main__":
    unittest.main()
