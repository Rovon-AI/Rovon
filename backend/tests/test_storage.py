"""Unit and PostgreSQL integration tests for Storage & Cache metrics and clearing."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from rovon_server.database import Dataset
from rovon_server.storage import (
    DatasetStorageSnapshot,
    TeamStorageSnapshot,
    _classify_dataset_entry,
    _compute_directory_stats,
    clear_preview_cache,
)
from rovon_server.telemetry_blocks import get_telemetry_cache_namespace
from rovon_server.video_sprites import get_sprite_cache_namespace

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request


class StorageUnitTests(unittest.TestCase):
    """Pure unit tests for symlink safety, tmp entry exclusion, and dataset classification."""

    def test_compute_directory_stats_skips_symlinks_and_tmp_entries(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_storage_unit_") as tmp:
            root = Path(tmp)
            target_dir = root / "target"
            outside_dir = root / "outside"
            target_dir.mkdir()
            outside_dir.mkdir()

            (target_dir / "block_00000_abcd.webp").write_bytes(b"12345")
            sub = target_dir / "nested"
            sub.mkdir()
            (sub / "extra.bin").write_bytes(b"1234567")
            (target_dir / ".tmp_block_00001_xyz.webp").write_bytes(b"tempbytes")
            (outside_dir / "secret.bin").write_bytes(b"should_not_count")

            os.symlink(outside_dir / "secret.bin", target_dir / "link_file.bin")
            os.symlink(outside_dir, target_dir / "link_dir")
            os.symlink(target_dir, sub / "loop_back")

            size_with_tmp, count_with_tmp = _compute_directory_stats(
                target_dir, ignore_tmp_prefix=False
            )
            self.assertEqual(size_with_tmp, 5 + 7 + 9)
            self.assertEqual(count_with_tmp, 3)

            size_no_tmp, count_no_tmp = _compute_directory_stats(
                target_dir, ignore_tmp_prefix=True
            )
            self.assertEqual(size_no_tmp, 5 + 7)
            self.assertEqual(count_no_tmp, 2)

    def test_classify_dataset_entry_handles_managed_linked_and_escaping_paths(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_storage_cls_") as tmp:
            base = Path(tmp)
            datasets_dir = base / "datasets"
            external_dir = base / "external_ds"
            datasets_dir.mkdir()
            external_dir.mkdir()
            (external_dir / "data.parquet").write_bytes(b"parquet")

            team_id = str(uuid.uuid4())
            team_dir = datasets_dir / team_id
            team_dir.mkdir()

            managed_dir = team_dir / "ds-managed"
            managed_dir.mkdir()
            linked_entry = team_dir / "ds-linked"
            os.symlink(external_dir, linked_entry, target_is_directory=True)

            kind_m, path_m = _classify_dataset_entry(f"{team_id}/ds-managed", datasets_dir)
            self.assertEqual(kind_m, "managed")
            self.assertEqual(path_m, managed_dir.resolve())

            kind_l, path_l = _classify_dataset_entry(f"{team_id}/ds-linked", datasets_dir)
            self.assertEqual(kind_l, "linked")
            self.assertIsNone(path_l)

            kind_missing, path_missing = _classify_dataset_entry(f"{team_id}/missing", datasets_dir)
            self.assertEqual(kind_missing, "missing")
            self.assertIsNone(path_missing)

            kind_escape, path_escape = _classify_dataset_entry("../external_ds", datasets_dir)
            self.assertEqual(kind_escape, "missing")
            self.assertIsNone(path_escape)

    def test_clear_preview_cache_skips_symlinked_namespace_and_tmp_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_storage_clear_safe_") as tmp:
            root = Path(tmp)
            datasets_dir = root / "datasets"
            cache_dir = root / "cache"
            outside_dir = root / "outside"
            datasets_dir.mkdir()
            (cache_dir / "sprites").mkdir(parents=True)
            (cache_dir / "telemetry").mkdir(parents=True)
            outside_dir.mkdir()

            outside_file = outside_dir / "keep.webp"
            outside_file.write_bytes(b"important")

            ds_id = "ds-safe-test"
            spr_ns = get_sprite_cache_namespace(ds_id, "observation.images.top")
            tel_ns = get_telemetry_cache_namespace(ds_id)

            os.symlink(outside_dir, cache_dir / "sprites" / spr_ns, target_is_directory=True)
            tel_dir = cache_dir / "telemetry" / tel_ns
            tel_dir.mkdir()
            (tel_dir / "block_00000_abcd.tlb").write_bytes(b"tlb1")
            (tel_dir / ".tmp_block_00001_abcd.tlb").write_bytes(b"inflight")

            snapshot = TeamStorageSnapshot(
                team_id=uuid.uuid4(),
                team_name="Personal",
                is_personal=True,
                my_role="owner",
                can_clear_cache=True,
                datasets=(
                    DatasetStorageSnapshot(
                        dataset_id=ds_id,
                        team_id=uuid.uuid4(),
                        root_path="ds-safe-test",
                        camera_keys=("observation.images.top",),
                    ),
                ),
            )

            res = clear_preview_cache(
                [snapshot],
                target="all",
                datasets_dir=datasets_dir,
                cache_dir=cache_dir,
            )
            self.assertTrue(outside_file.is_file())
            self.assertEqual(res.sprite_deleted_files, 0)
            self.assertEqual(res.telemetry_deleted_files, 1)
            self.assertEqual(res.telemetry_deleted_bytes, 4)
            self.assertTrue((tel_dir / ".tmp_block_00001_abcd.tlb").is_file())


class StorageIntegrationTests(PostgreSQLTransactionTestCase):
    """PostgreSQL integration tests for /api/storage/summary and /api/storage/cache/clear."""

    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_storage_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.cache_dir = Path(self.tmp_dir.name) / "cache"
        self.external_dir = Path(self.tmp_dir.name) / "external_source"
        self.datasets_dir.mkdir(parents=True, exist_ok=True)
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.external_dir.mkdir(parents=True, exist_ok=True)

        self.env_patch = patch.dict(
            os.environ,
            {
                "ROVON_DEFAULT_TEAM_AUTO_JOIN": "false",
            },
        )
        self.ds_patch = patch(
            "rovon_server.storage.get_datasets_dir",
            return_value=self.datasets_dir,
        )
        self.cache_patch = patch(
            "rovon_server.storage.get_cache_dir",
            return_value=self.cache_dir,
        )
        self.env_patch.start()
        self.ds_patch.start()
        self.cache_patch.start()

    def tearDown(self) -> None:
        self.cache_patch.stop()
        self.ds_patch.stop()
        self.env_patch.stop()
        self.tmp_dir.cleanup()
        super().tearDown()

    def _req_as(
        self,
        cookie_headers: dict[str, str],
        method: str,
        path: str,
        *,
        json_body: object | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        headers = dict(cookie_headers)
        raw_body = b""
        if json_body is not None:
            raw_body = json.dumps(json_body).encode("utf-8")
            headers["content-type"] = "application/json"
        return asyncio.run(asgi_request(method, path, headers=headers, body=raw_body))

    def _create_dataset_with_caches(
        self,
        *,
        dataset_id: str,
        name: str,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        camera_key: str,
        managed_bytes: int | None,
        linked_target_bytes: int | None,
        sprite_bytes: int,
        telemetry_bytes: int,
    ) -> None:
        team_dir = self.datasets_dir / str(team_id)
        team_dir.mkdir(parents=True, exist_ok=True)
        entry_path = team_dir / dataset_id

        if managed_bytes is not None:
            entry_path.mkdir(parents=True, exist_ok=True)
            (entry_path / "data.parquet").write_bytes(b"d" * managed_bytes)
        elif linked_target_bytes is not None:
            ext_target = self.external_dir / dataset_id
            ext_target.mkdir(parents=True, exist_ok=True)
            (ext_target / "external.parquet").write_bytes(b"e" * linked_target_bytes)
            os.symlink(ext_target, entry_path, target_is_directory=True)

        ds = Dataset(
            id=dataset_id,
            name=name,
            team_id=team_id,
            created_by=created_by,
            root_path=f"{team_id}/{dataset_id}",
            codebase_version="v3.0",
            robot_type="so101",
            fps=30,
            total_episodes=1,
            total_frames=10,
            total_tasks=1,
            chunks_size=1000,
            data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
            video_path_template="videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
            cameras_json=json.dumps(
                [{"key": camera_key, "label": "Top", "width": 640, "height": 480}]
            ),
            state_info_json=None,
            action_info_json=None,
            updated_at="2026-12-14T00:00:00Z",
        )
        self.db.add(ds)
        self.db.flush()

        if sprite_bytes > 0:
            spr_dir = self.cache_dir / "sprites" / get_sprite_cache_namespace(dataset_id, camera_key)
            spr_dir.mkdir(parents=True, exist_ok=True)
            (spr_dir / "block_00000_hash.webp").write_bytes(b"s" * sprite_bytes)

        if telemetry_bytes > 0:
            tel_dir = self.cache_dir / "telemetry" / get_telemetry_cache_namespace(dataset_id)
            tel_dir.mkdir(parents=True, exist_ok=True)
            (tel_dir / "block_00000_hash.tlb").write_bytes(b"t" * telemetry_bytes)

    def test_requires_authentication(self) -> None:
        st_sum, _, _ = asyncio.run(asgi_request("GET", "/api/storage/summary"))
        self.assertEqual(st_sum, 401)

        st_clr, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/storage/cache/clear",
                headers={"content-type": "application/json"},
                body=b'{"target":"all"}',
            )
        )
        self.assertEqual(st_clr, 401)

    def test_team_scoping_linked_datasets_permissions_and_selective_clear(self) -> None:
        alice_headers = self.authenticate_test_user("AliceStorage")
        alice_id = uuid.UUID(self.authenticated_user_id)
        bob_id_str, bob_headers = self.register_extra_user("BobStorage")
        bob_id = uuid.UUID(bob_id_str)

        # Fetch Alice's Personal team and create Shared Team A (Alice=owner, Bob=viewer)
        st_at, _, body_at = self._req_as(alice_headers, "GET", "/api/teams")
        self.assertEqual(st_at, 200)
        alice_personal_id = uuid.UUID(
            next(t["id"] for t in json.loads(body_at) if t["is_personal"])
        )

        st_ta, _, body_ta = self._req_as(
            alice_headers, "POST", "/api/teams", json_body={"name": "Shared Lab A"}
        )
        self.assertEqual(st_ta, 201)
        team_a_id = uuid.UUID(json.loads(body_ta)["id"])

        st_add, _, _ = self._req_as(
            alice_headers,
            "POST",
            f"/api/teams/{team_a_id}/members",
            json_body={"username": "BobStorage", "role": "viewer"},
        )
        self.assertEqual(st_add, 201)

        # Bob creates Private Team B (Alice is NOT a member)
        st_tb, _, body_tb = self._req_as(
            bob_headers, "POST", "/api/teams", json_body={"name": "Bob Private B"}
        )
        self.assertEqual(st_tb, 201)
        team_b_id = uuid.UUID(json.loads(body_tb)["id"])

        # Seed datasets + caches
        # 1) Alice Personal: managed (100 B), sprite (20 B), telemetry (30 B)
        self._create_dataset_with_caches(
            dataset_id="ds-alice-personal",
            name="Alice Personal DS",
            team_id=alice_personal_id,
            created_by=alice_id,
            camera_key="cam.front",
            managed_bytes=100,
            linked_target_bytes=None,
            sprite_bytes=20,
            telemetry_bytes=30,
        )
        # 2) Shared Team A: managed (200 B) + linked (9999 B target should NOT add to managed bytes)
        self._create_dataset_with_caches(
            dataset_id="ds-team-a-managed",
            name="Team A Managed",
            team_id=team_a_id,
            created_by=alice_id,
            camera_key="cam.top",
            managed_bytes=200,
            linked_target_bytes=None,
            sprite_bytes=40,
            telemetry_bytes=50,
        )
        self._create_dataset_with_caches(
            dataset_id="ds-team-a-linked",
            name="Team A Linked",
            team_id=team_a_id,
            created_by=alice_id,
            camera_key="cam.wrist",
            managed_bytes=None,
            linked_target_bytes=9999,
            sprite_bytes=15,
            telemetry_bytes=25,
        )
        # 3) Bob Private Team B: managed (500 B), sprite (60 B), telemetry (70 B)
        self._create_dataset_with_caches(
            dataset_id="ds-bob-private",
            name="Bob Private DS",
            team_id=team_b_id,
            created_by=bob_id,
            camera_key="cam.left",
            managed_bytes=500,
            linked_target_bytes=None,
            sprite_bytes=60,
            telemetry_bytes=70,
        )

        # Alice summary: Personal + Shared Lab A only (Team B hidden), linked target excluded from managed bytes
        st_asum, hdrs_asum, body_asum = self._req_as(alice_headers, "GET", "/api/storage/summary")
        self.assertEqual(st_asum, 200)
        self.assertEqual(hdrs_asum.get("cache-control"), "private, no-store")
        alice_summary = json.loads(body_asum)

        self.assertEqual([t["team_id"] for t in alice_summary["teams"]], [str(alice_personal_id), str(team_a_id)])
        self.assertEqual(alice_summary["total_dataset_count"], 3)
        self.assertEqual(alice_summary["managed_dataset_count"], 2)
        self.assertEqual(alice_summary["linked_dataset_count"], 1)
        self.assertEqual(alice_summary["managed_dataset_bytes"], 300)
        self.assertEqual(alice_summary["sprite_cache_bytes"], 20 + 40 + 15)
        self.assertEqual(alice_summary["sprite_cache_files"], 3)
        self.assertEqual(alice_summary["telemetry_cache_bytes"], 30 + 50 + 25)
        self.assertEqual(alice_summary["telemetry_cache_files"], 3)
        self.assertEqual(alice_summary["clearable_team_count"], 2)
        self.assertEqual(alice_summary["clearable_total_cache_bytes"], 180)
        self.assertGreater(alice_summary["datasets_volume"]["total_bytes"], 0)

        # Bob summary: sees Personal + Shared Lab A (can_clear_cache=False) + Bob Private B (can_clear_cache=True)
        st_bsum, _, body_bsum = self._req_as(bob_headers, "GET", "/api/storage/summary")
        self.assertEqual(st_bsum, 200)
        bob_summary = json.loads(body_bsum)
        bob_team_a = next(t for t in bob_summary["teams"] if t["team_id"] == str(team_a_id))
        self.assertFalse(bob_team_a["can_clear_cache"])
        self.assertEqual(bob_summary["clearable_team_count"], 2)
        self.assertEqual(bob_summary["clearable_sprite_cache_bytes"], 60)
        self.assertEqual(bob_summary["clearable_telemetry_cache_bytes"], 70)

        # Bob cannot clear Shared Lab A directly (403)
        st_bob_403, _, _ = self._req_as(
            bob_headers,
            "POST",
            "/api/storage/cache/clear",
            json_body={"target": "all", "team_id": str(team_a_id)},
        )
        self.assertEqual(st_bob_403, 403)

        # Alice gets 404 when targeting Bob's private team or invalid UUID (enumeration prevention)
        st_alice_404, _, _ = self._req_as(
            alice_headers,
            "POST",
            "/api/storage/cache/clear",
            json_body={"target": "all", "team_id": str(team_b_id)},
        )
        self.assertEqual(st_alice_404, 404)
        st_bad_uuid, _, _ = self._req_as(
            alice_headers,
            "POST",
            "/api/storage/cache/clear",
            json_body={"target": "all", "team_id": "not-a-uuid"},
        )
        self.assertEqual(st_bad_uuid, 404)

        # Invalid target fails validation (422)
        st_bad_target, _, _ = self._req_as(
            alice_headers,
            "POST",
            "/api/storage/cache/clear",
            json_body={"target": "datasets"},
        )
        self.assertEqual(st_bad_target, 422)

        # Custom role override: can_edit=True allows clearing; can_edit=False blocks (403)
        st_custom_allow, _, _ = self._req_as(
            alice_headers,
            "PATCH",
            f"/api/teams/{team_a_id}/members/{bob_id}",
            json_body={"role": "custom", "custom_permissions": {"can_edit": True}},
        )
        self.assertEqual(st_custom_allow, 200)
        st_bob_sum_allow, _, body_bob_sum_allow = self._req_as(
            bob_headers, "GET", "/api/storage/summary"
        )
        self.assertEqual(st_bob_sum_allow, 200)
        self.assertTrue(
            next(t for t in json.loads(body_bob_sum_allow)["teams"] if t["team_id"] == str(team_a_id))[
                "can_clear_cache"
            ]
        )

        # Revert Bob back to custom can_edit=False
        st_custom_deny, _, _ = self._req_as(
            alice_headers,
            "PATCH",
            f"/api/teams/{team_a_id}/members/{bob_id}",
            json_body={"role": "custom", "custom_permissions": {"can_edit": False}},
        )
        self.assertEqual(st_custom_deny, 200)
        st_bob_deny, _, _ = self._req_as(
            bob_headers,
            "POST",
            "/api/storage/cache/clear",
            json_body={"target": "all", "team_id": str(team_a_id)},
        )
        self.assertEqual(st_bob_deny, 403)

        # Alice clears ONLY sprites for Shared Lab A -> telemetry in Team A & all Personal/Team B untouched
        st_clr_spr, _, body_clr_spr = self._req_as(
            alice_headers,
            "POST",
            "/api/storage/cache/clear",
            json_body={"target": "sprites", "team_id": str(team_a_id)},
        )
        self.assertEqual(st_clr_spr, 200)
        clr_spr = json.loads(body_clr_spr)
        self.assertEqual(clr_spr["cleared_team_count"], 1)
        self.assertEqual(clr_spr["sprite_deleted_bytes"], 55)
        self.assertEqual(clr_spr["sprite_deleted_files"], 2)
        self.assertEqual(clr_spr["telemetry_deleted_bytes"], 0)
        self.assertEqual(clr_spr["summary"]["sprite_cache_bytes"], 20)
        self.assertEqual(clr_spr["summary"]["telemetry_cache_bytes"], 105)

        # Alice clears ONLY telemetry across all her editable teams -> Team A + Personal telemetry cleared; Bob Private untouched
        st_clr_tel, _, body_clr_tel = self._req_as(
            alice_headers,
            "POST",
            "/api/storage/cache/clear",
            json_body={"target": "telemetry"},
        )
        self.assertEqual(st_clr_tel, 200)
        clr_tel = json.loads(body_clr_tel)
        self.assertEqual(clr_tel["cleared_team_count"], 2)
        self.assertEqual(clr_tel["telemetry_deleted_bytes"], 105)
        self.assertEqual(clr_tel["telemetry_deleted_files"], 3)
        self.assertEqual(clr_tel["summary"]["telemetry_cache_bytes"], 0)
        self.assertEqual(clr_tel["summary"]["sprite_cache_bytes"], 20)

        # Bob Private Team B caches and source dataset files remain completely intact
        st_bsum_after, _, body_bsum_after = self._req_as(bob_headers, "GET", "/api/storage/summary")
        self.assertEqual(st_bsum_after, 200)
        bob_after = json.loads(body_bsum_after)
        bob_private_after = next(t for t in bob_after["teams"] if t["team_id"] == str(team_b_id))
        self.assertEqual(bob_private_after["sprite_cache_bytes"], 60)
        self.assertEqual(bob_private_after["telemetry_cache_bytes"], 70)
        self.assertTrue((self.datasets_dir / str(alice_personal_id) / "ds-alice-personal" / "data.parquet").is_file())
        self.assertTrue((self.external_dir / "ds-team-a-linked" / "external.parquet").is_file())

    def test_empty_user_storage_summary(self) -> None:
        self.authenticate_test_user("EmptyStorageUser")
        st, _, body = self.request("GET", "/api/storage/summary")
        self.assertEqual(st, 200)
        summary = json.loads(body)
        self.assertEqual(summary["total_dataset_count"], 0)
        self.assertEqual(summary["total_cache_bytes"], 0)
        self.assertEqual(len(summary["teams"]), 1)
