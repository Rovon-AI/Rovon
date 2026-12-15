"""PostgreSQL integration tests for O(1) fractional ordering and per-actor differential Undo/Redo."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import select

from rovon_server.database import CuratedEpisode, EditOperation
from rovon_server.editor import MAX_HISTORY_GENERATIONS
from rovon_server.order_key import validate_order_key
from rovon_server.realtime import dataset_event_hub
from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


ACTOR_ALICE = "actor-alice"
ACTOR_BOB = "actor-bob"


class TestConcurrentEditing(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_concurrent_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"concurrent_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (24, 20, 16), TEST_FPS)

        self.env_patch = patch.dict(
            os.environ,
            {"ROVON_DATASETS_DIR": str(self.datasets_dir)},
        )
        self.env_patch.start()
        scan_datasets(datasets_dir=self.datasets_dir, session=self.db)
        self.authenticate_test_user()
        self.assign_default_team_owner()

    def tearDown(self) -> None:
        self.env_patch.stop()
        self.tmp_dir.cleanup()
        super().tearDown()

    def _actor_headers(self, actor_id: str) -> dict[str, str]:
        return {"X-Rovon-Actor-Id": actor_id}

    def _list_episodes(self, actor_id: str | None = None) -> list[dict[str, object]]:
        headers = self._actor_headers(actor_id) if actor_id else None
        status, _, body = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes", headers=headers
        )
        self.assertEqual(status, 200)
        return list(json.loads(body))

    def test_independent_multi_actor_undo_and_redo(self) -> None:
        initial = self._list_episodes()
        ep0_id = str(initial[0]["id"])
        ep1_id = str(initial[1]["id"])

        # Alice trims ep0; Bob edits task on ep1.
        st_trim, _, _ = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/trim",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={"start_frame": 2, "end_frame": 11},
        )
        self.assertEqual(st_trim, 200)

        st_task, _, _ = self.request(
            "PATCH",
            f"/api/episodes/{ep1_id}/task",
            headers=self._actor_headers(ACTOR_BOB),
            json_body={"task_text": "bob custom task"},
        )
        self.assertEqual(st_task, 200)

        # Each actor only sees their own history stack.
        st_ha, _, body_ha = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/history",
            headers=self._actor_headers(ACTOR_ALICE),
        )
        st_hb, _, body_hb = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/history",
            headers=self._actor_headers(ACTOR_BOB),
        )
        self.assertEqual(st_ha, 200)
        self.assertEqual(st_hb, 200)
        hist_a = json.loads(body_ha)
        hist_b = json.loads(body_hb)
        self.assertEqual(hist_a["current_step"], 1)
        self.assertEqual(hist_a["undo_label"], "Trim [2..11]")
        self.assertEqual(hist_b["current_step"], 1)
        self.assertEqual(hist_b["undo_label"], "Edit Task")

        # Alice undoes ep0 -> ep0 reverts to 24 frames, Bob's edit on ep1 remains intact.
        st_undo_a, _, body_undo_a = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._actor_headers(ACTOR_ALICE),
        )
        self.assertEqual(st_undo_a, 200)
        self.assertFalse(json.loads(body_undo_a)["history"]["can_undo"])
        self.assertTrue(json.loads(body_undo_a)["history"]["can_redo"])

        after_alice_undo = self._list_episodes()
        self.assertEqual(after_alice_undo[0]["length"], 24)
        self.assertEqual(after_alice_undo[1]["task_summary"], "bob custom task")

        # Bob independently undoes and redoes ep1.
        st_undo_b, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._actor_headers(ACTOR_BOB),
        )
        self.assertEqual(st_undo_b, 200)
        self.assertEqual(self._list_episodes()[1]["task_summary"], "task_1")

        st_redo_b, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/redo",
            headers=self._actor_headers(ACTOR_BOB),
        )
        self.assertEqual(st_redo_b, 200)
        self.assertEqual(self._list_episodes()[1]["task_summary"], "bob custom task")

    def test_cross_actor_undo_and_redo_conflicts_return_409(self) -> None:
        initial = self._list_episodes()
        ep0_id = str(initial[0]["id"])
        ep1_id = str(initial[1]["id"])

        # Case A: Alice trims ep0, Bob updates task on ep0, Alice tries Undo -> 409 Conflict.
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/episodes/{ep0_id}/trim",
                headers=self._actor_headers(ACTOR_ALICE),
                json_body={"start_frame": 0, "end_frame": 9},
            )[0],
            200,
        )
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                headers=self._actor_headers(ACTOR_BOB),
                json_body={"task_text": "bob owns ep0 now"},
            )[0],
            200,
        )
        st_conflict_a, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._actor_headers(ACTOR_ALICE),
        )
        self.assertEqual(st_conflict_a, 409)
        self.assertEqual(self._list_episodes()[0]["task_summary"], "bob owns ep0 now")
        self.assertEqual(self._list_episodes()[0]["length"], 10)

        alice_latest = self.db.scalar(
            select(EditOperation)
            .where(
                EditOperation.dataset_id == self.dataset_id,
                EditOperation.actor_id == self.scoped_actor_id(ACTOR_ALICE),
            )
            .order_by(EditOperation.actor_seq.desc())
            .limit(1)
        )
        self.assertIsNotNone(alice_latest)
        assert alice_latest is not None
        self.assertEqual(alice_latest.status, "applied")

        # Case B: Alice splits ep1, Bob deletes split half, Alice tries Undo -> 409 Conflict.
        st_split, _, body_split = self.request(
            "POST",
            f"/api/episodes/{ep1_id}/split",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={"split_at_frame": 8},
        )
        self.assertEqual(st_split, 200)
        split_second_id = json.loads(body_split)["selected_episode_id"]

        self.assertEqual(
            self.request(
                "DELETE",
                f"/api/episodes/{split_second_id}",
                headers=self._actor_headers(ACTOR_BOB),
            )[0],
            200,
        )
        st_conflict_b, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._actor_headers(ACTOR_ALICE),
        )
        self.assertEqual(st_conflict_b, 409)
        self.assertEqual(len(self._list_episodes()), 4)

        # Case C: Bob trims ep0, undoes it, Alice modifies ep0, Bob tries Redo -> 409 Conflict.
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/episodes/{ep0_id}/trim",
                headers=self._actor_headers(ACTOR_BOB),
                json_body={"start_frame": 1, "end_frame": 6},
            )[0],
            200,
        )
        self.assertEqual(
            self.request(
                "POST",
                f"/api/datasets/{self.dataset_id}/undo",
                headers=self._actor_headers(ACTOR_BOB),
            )[0],
            200,
        )
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                headers=self._actor_headers(ACTOR_ALICE),
                json_body={"task_text": "alice blocks bob redo"},
            )[0],
            200,
        )
        st_conflict_c, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/redo",
            headers=self._actor_headers(ACTOR_BOB),
        )
        self.assertEqual(st_conflict_c, 409)

    def test_o1_sort_key_leaves_unrelated_episodes_untouched(self) -> None:
        initial = self._list_episodes()
        ep0_id = str(initial[0]["id"])
        ep1_id = str(initial[1]["id"])
        ep2_uuid = uuid.UUID(str(initial[2]["id"]))

        ep2_before = self.db.get(CuratedEpisode, ep2_uuid)
        assert ep2_before is not None
        ep2_sort_key_before = ep2_before.sort_key
        ep2_updated_at_before = ep2_before.updated_at

        # Split ep0 -> Merge ep0's halves -> Unmerge clip -> unrelated ep2 must not be touched!
        st_split, _, body_split = self.request(
            "POST",
            f"/api/episodes/{ep0_id}/split",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={"split_at_frame": 10},
        )
        self.assertEqual(st_split, 200)
        part1_id, part2_id = json.loads(body_split)["affected_episode_ids"]

        st_merge, _, body_merge = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/merge",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={"episode_ids": [part1_id, part2_id]},
        )
        self.assertEqual(st_merge, 200)
        merged_id = json.loads(body_merge)["selected_episode_id"]

        st_unmerge, _, _ = self.request(
            "POST",
            f"/api/episodes/{merged_id}/clips/unmerge",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={"clip_index": 1},
        )
        self.assertEqual(st_unmerge, 200)

        self.db.expire_all()
        ep2_after = self.db.get(CuratedEpisode, ep2_uuid)
        assert ep2_after is not None
        self.assertEqual(ep2_after.sort_key, ep2_sort_key_before)
        self.assertEqual(ep2_after.updated_at, ep2_updated_at_before)
        self.assertIsNotNone(self.db.get(CuratedEpisode, uuid.UUID(ep1_id)))

    def test_repeated_splits_preserve_strict_sort_key_order_and_undo_redo(self) -> None:
        current_id = str(self._list_episodes()[0]["id"])
        for _ in range(10):
            st, _, body = self.request(
                "POST",
                f"/api/episodes/{current_id}/split",
                headers=self._actor_headers(ACTOR_ALICE),
                json_body={"split_at_frame": 1},
            )
            self.assertEqual(st, 200)
            current_id = str(json.loads(body)["selected_episode_id"])

        eps = self._list_episodes(actor_id=ACTOR_ALICE)
        self.assertEqual(len(eps), 13)
        sort_keys = [str(ep["sort_key"]) for ep in eps]
        for idx, sk in enumerate(sort_keys):
            validate_order_key(sk)
            if idx > 0:
                self.assertLess(sort_keys[idx - 1], sk)

        for _ in range(10):
            self.assertEqual(
                self.request(
                    "POST",
                    f"/api/datasets/{self.dataset_id}/undo",
                    headers=self._actor_headers(ACTOR_ALICE),
                )[0],
                200,
            )
        self.assertEqual([ep["length"] for ep in self._list_episodes()], [24, 20, 16])

        for _ in range(10):
            self.assertEqual(
                self.request(
                    "POST",
                    f"/api/datasets/{self.dataset_id}/redo",
                    headers=self._actor_headers(ACTOR_ALICE),
                )[0],
                200,
            )
        self.assertEqual(len(self._list_episodes()), 13)

    def test_per_actor_history_pruning_cap_is_isolated(self) -> None:
        eps = self._list_episodes()
        ep0_id = str(eps[0]["id"])
        ep1_id = str(eps[1]["id"])

        for step in range(MAX_HISTORY_GENERATIONS + 5):
            st, _, _ = self.request(
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                headers=self._actor_headers(ACTOR_ALICE),
                json_body={"task_text": f"alice_step_{step}"},
            )
            self.assertEqual(st, 200)

        for step in range(2):
            st, _, _ = self.request(
                "PATCH",
                f"/api/episodes/{ep1_id}/task",
                headers=self._actor_headers(ACTOR_BOB),
                json_body={"task_text": f"bob_step_{step}"},
            )
            self.assertEqual(st, 200)

        alice_ops = list(
            self.db.scalars(
                select(EditOperation).where(
                    EditOperation.dataset_id == self.dataset_id,
                    EditOperation.actor_id == self.scoped_actor_id(ACTOR_ALICE),
                )
            ).all()
        )
        bob_ops = list(
            self.db.scalars(
                select(EditOperation).where(
                    EditOperation.dataset_id == self.dataset_id,
                    EditOperation.actor_id == self.scoped_actor_id(ACTOR_BOB),
                )
            ).all()
        )
        self.assertEqual(len(alice_ops), MAX_HISTORY_GENERATIONS)
        self.assertEqual(len(bob_ops), 2)

    def test_optimistic_locking_expected_version_guards_and_increments(self) -> None:
        eps = self._list_episodes()
        ep0_id = str(eps[0]["id"])
        ep1_id = str(eps[1]["id"])
        self.assertEqual(eps[0]["version"], 1)

        # Current version (1) succeeds and bumps version to 2.
        st_trim, _, body_trim = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/trim",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={"start_frame": 0, "end_frame": 15, "expected_version": 1},
        )
        self.assertEqual(st_trim, 200)
        self.assertEqual(json.loads(body_trim)["episode_detail"]["version"], 2)

        # Stale expected_version=1 must return 409 across all single-episode mutations.
        stale_requests = [
            (
                "PATCH",
                f"/api/episodes/{ep0_id}/trim",
                {"start_frame": 0, "end_frame": 8, "expected_version": 1},
            ),
            (
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                {"task_text": "stale task", "expected_version": 1},
            ),
            (
                "POST",
                f"/api/episodes/{ep0_id}/split",
                {"split_at_frame": 5, "expected_version": 1},
            ),
            ("POST", f"/api/episodes/{ep0_id}/trim/reset?expected_version=1", None),
            ("DELETE", f"/api/episodes/{ep0_id}?expected_version=1", None),
        ]
        for method, path, payload in stale_requests:
            st, _, _ = self.request(
                method,
                path,
                headers=self._actor_headers(ACTOR_BOB),
                json_body=payload,
            )
            self.assertEqual(st, 409, f"Expected 409 for {method} {path}")

        # Verify ep0 remained at version 2 with length 16.
        st_det, _, body_det = self.request("GET", f"/api/episodes/{ep0_id}?include_preview=false")
        self.assertEqual(st_det, 200)
        self.assertEqual(json.loads(body_det)["version"], 2)
        self.assertEqual(json.loads(body_det)["length"], 16)

        # Delete with current version 2 -> version 3; stale restore with version 2 -> 409; version 3 -> 200 (v4).
        st_del, _, body_del = self.request(
            "DELETE",
            f"/api/episodes/{ep0_id}?expected_version=2",
            headers=self._actor_headers(ACTOR_BOB),
        )
        self.assertEqual(st_del, 200)
        self.assertEqual(json.loads(body_del)["version"], 3)
        self.assertEqual(
            self.request(
                "POST",
                f"/api/episodes/{ep0_id}/restore?expected_version=2",
                headers=self._actor_headers(ACTOR_BOB),
            )[0],
            409,
        )
        st_res, _, body_res = self.request(
            "POST",
            f"/api/episodes/{ep0_id}/restore?expected_version=3",
            headers=self._actor_headers(ACTOR_BOB),
        )
        self.assertEqual(st_res, 200)
        self.assertEqual(json.loads(body_res)["version"], 4)

        # Merge with stale expected_versions -> 409; current versions -> 200.
        st_merge_409, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/merge",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={
                "episode_ids": [ep0_id, ep1_id],
                "expected_versions": {ep0_id: 2, ep1_id: 1},
            },
        )
        self.assertEqual(st_merge_409, 409)
        self.assertEqual(len(self._list_episodes()), 3)

        st_merge_ok, _, body_merge = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/merge",
            headers=self._actor_headers(ACTOR_ALICE),
            json_body={
                "episode_ids": [ep0_id, ep1_id],
                "expected_versions": {ep0_id: 4, ep1_id: 1},
            },
        )
        self.assertEqual(st_merge_ok, 200)
        merged_ep = json.loads(body_merge)["episode_detail"]
        self.assertEqual(merged_ep["version"], 5)

        # Reorder and Unmerge with stale expected_version -> 409.
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/episodes/{ep0_id}/clips/reorder",
                headers=self._actor_headers(ACTOR_BOB),
                json_body={"clip_indices": [1, 0], "expected_version": 4},
            )[0],
            409,
        )
        self.assertEqual(
            self.request(
                "POST",
                f"/api/episodes/{ep0_id}/clips/unmerge",
                headers=self._actor_headers(ACTOR_BOB),
                json_body={"clip_index": 1, "expected_version": 4},
            )[0],
            409,
        )

    def test_keyset_pagination_stability_and_denormalized_frame_count(self) -> None:
        # Paginate all 3 episodes with limit=1 using next_cursor (after_sort_key).
        collected: list[dict[str, object]] = []
        cursor: str | None = None
        while True:
            suffix = f"limit=1&after_sort_key={cursor}" if cursor else "limit=1"
            st, _, body = self.request(
                "GET", f"/api/datasets/{self.dataset_id}/episodes/page?{suffix}"
            )
            self.assertEqual(st, 200)
            page = json.loads(body)
            collected.extend(page["episodes"])
            if not page["has_more"]:
                self.assertIsNone(page["next_cursor"])
                break
            cursor = page["next_cursor"]
            self.assertIsNotNone(cursor)

        self.assertEqual([ep["episode_index"] for ep in collected], [0, 1, 2])
        self.assertEqual([ep["length"] for ep in collected], [24, 20, 16])

        # Fetch page 0 (limit=1), split ep0 BEFORE the cursor, and verify next page via cursor starts cleanly at ep1!
        st_p0, _, body_p0 = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/page?limit=1"
        )
        self.assertEqual(st_p0, 200)
        p0 = json.loads(body_p0)
        ep0_id = str(p0["episodes"][0]["id"])
        page0_cursor = str(p0["next_cursor"])

        self.assertEqual(
            self.request(
                "POST",
                f"/api/episodes/{ep0_id}/split",
                headers=self._actor_headers(ACTOR_ALICE),
                json_body={"split_at_frame": 10},
            )[0],
            200,
        )
        st_p1, _, body_p1 = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/episodes/page?limit=10&after_sort_key={page0_cursor}",
        )
        self.assertEqual(st_p1, 200)
        p1 = json.loads(body_p1)
        # Note: split inserts second half AFTER ep0 (which has sort_key > ep0), so ep0_part2 + ep1 + ep2 follow page0_cursor without duplicating ep0_part1!
        self.assertEqual([ep["length"] for ep in p1["episodes"]], [14, 20, 16])
        self.assertEqual([ep["episode_index"] for ep in p1["episodes"]], [1, 2, 3])

        # Soft-delete ep1 (now index 2) and test include_deleted=false with keyset cursor + search.
        ep1_id = str(p1["episodes"][1]["id"])
        self.assertEqual(self.request("DELETE", f"/api/episodes/{ep1_id}")[0], 200)

        active_collected: list[dict[str, object]] = []
        cursor = None
        while True:
            suffix = (
                f"limit=2&include_deleted=false&after_sort_key={cursor}"
                if cursor
                else "limit=2&include_deleted=false"
            )
            st_a, _, body_a = self.request(
                "GET", f"/api/datasets/{self.dataset_id}/episodes/page?{suffix}"
            )
            self.assertEqual(st_a, 200)
            pa = json.loads(body_a)
            active_collected.extend(pa["episodes"])
            if not pa["has_more"]:
                break
            cursor = pa["next_cursor"]

        self.assertEqual([ep["length"] for ep in active_collected], [10, 14, 16])
        self.assertEqual([ep["episode_index"] for ep in active_collected], [0, 1, 3])

        # Verify search query + keyset cursor.
        st_q, _, body_q = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/episodes/page?q=task_0&limit=1"
        )
        self.assertEqual(st_q, 200)
        pq_res = json.loads(body_q)
        self.assertEqual(pq_res["total_count"], 2)
        self.assertTrue(pq_res["has_more"])
        st_q2, _, body_q2 = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/episodes/page?q=task_0&limit=1&after_sort_key={pq_res['next_cursor']}",
        )
        self.assertEqual(st_q2, 200)
        self.assertFalse(json.loads(body_q2)["has_more"])

        # Verify denormalized frame_count matches /api/datasets total_frames (10 + 14 + 16 = 40).
        st_ds, _, body_ds = self.request("GET", "/api/datasets")
        self.assertEqual(st_ds, 200)
        ds_entry = next(d for d in json.loads(body_ds) if d["id"] == self.dataset_id)
        self.assertEqual(ds_entry["total_frames"], 40)

    def test_sse_events_endpoint_streams_mutations_and_cleans_up(self) -> None:
        st_404, _, _ = self.request("GET", "/api/datasets/nonexistent_ds/events")
        self.assertEqual(st_404, 404)

        async def _consume_one_event() -> tuple[int, dict[str, str], bytes]:
            task = asyncio.create_task(
                asgi_request(
                    "GET",
                    f"/api/datasets/{self.dataset_id}/events?max_events=1",
                    headers=self.auth_headers,
                )
            )
            # Wait briefly until the SSE handler registers its subscriber queue.
            for _ in range(50):
                if dataset_event_hub.subscriber_count(self.dataset_id) >= 1:
                    break
                await asyncio.sleep(0.01)

            self.assertEqual(dataset_event_hub.subscriber_count(self.dataset_id), 1)
            dataset_event_hub.publish_local(
                {
                    "type": "dataset_mutated",
                    "dataset_id": self.dataset_id,
                    "actor_id": ACTOR_BOB,
                    "op_type": "edit_task",
                    "action_label": "Edit Task",
                    "affected_episode_ids": ["ep-test-1"],
                    "requires_window_sync": False,
                    "timestamp": "2026-12-09T00:00:00+00:00",
                }
            )
            return await asyncio.wait_for(task, timeout=3.0)

        status, headers, raw_body = asyncio.run(_consume_one_event())
        self.assertEqual(status, 200)
        self.assertTrue(headers.get("content-type", "").startswith("text/event-stream"))
        decoded = raw_body.decode("utf-8")
        self.assertIn(": connected", decoded)
        self.assertIn("event: dataset_mutated", decoded)
        self.assertIn('"actor_id":"actor-bob"', decoded)
        self.assertEqual(dataset_event_hub.subscriber_count(self.dataset_id), 0)

    def test_sse_events_presence_type_and_access_changed_branch(self) -> None:
        async def _consume_presence_after_access_check() -> tuple[int, bytes]:
            task = asyncio.create_task(
                asgi_request(
                    "GET",
                    f"/api/datasets/{self.dataset_id}/events?max_events=1",
                    headers=self.auth_headers,
                )
            )
            for _ in range(50):
                if dataset_event_hub.subscriber_count(self.dataset_id) >= 1:
                    break
                await asyncio.sleep(0.01)

            self.assertEqual(dataset_event_hub.subscriber_count(self.dataset_id), 1)
            # access_changed while still authorized is skipped without closing stream.
            dataset_event_hub.publish_local(
                {
                    "type": "access_changed",
                    "dataset_id": self.dataset_id,
                }
            )
            dataset_event_hub.publish_local(
                {
                    "type": "presence_changed",
                    "dataset_id": self.dataset_id,
                    "actor_id": ACTOR_BOB,
                }
            )
            status, _, body = await asyncio.wait_for(task, timeout=3.0)
            return status, body

        status, raw_body = asyncio.run(_consume_presence_after_access_check())
        self.assertEqual(status, 200)
        decoded = raw_body.decode("utf-8")
        self.assertIn("event: presence_changed", decoded)
        self.assertEqual(dataset_event_hub.subscriber_count(self.dataset_id), 0)


if __name__ == "__main__":
    unittest.main()
