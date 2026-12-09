"""PostgreSQL integration tests for O(1) fractional ordering and per-actor differential Undo/Redo."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import select

from ticklab_server.database import CuratedEpisode, EditOperation
from ticklab_server.editor import MAX_HISTORY_GENERATIONS
from ticklab_server.order_key import validate_order_key
from ticklab_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


ACTOR_ALICE = "actor-alice"
ACTOR_BOB = "actor-bob"


class TestConcurrentEditing(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="ticklab_pg_concurrent_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"concurrent_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (24, 20, 16), TEST_FPS)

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

    def _actor_headers(self, actor_id: str) -> dict[str, str]:
        return {"X-TickLab-Actor-Id": actor_id}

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
            .where(EditOperation.dataset_id == self.dataset_id, EditOperation.actor_id == ACTOR_ALICE)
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
                    EditOperation.actor_id == ACTOR_ALICE,
                )
            ).all()
        )
        bob_ops = list(
            self.db.scalars(
                select(EditOperation).where(
                    EditOperation.dataset_id == self.dataset_id,
                    EditOperation.actor_id == ACTOR_BOB,
                )
            ).all()
        )
        self.assertEqual(len(alice_ops), MAX_HISTORY_GENERATIONS)
        self.assertEqual(len(bob_ops), 2)


if __name__ == "__main__":
    unittest.main()
