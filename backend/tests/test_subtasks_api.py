"""PostgreSQL SAVEPOINT integration tests for subtask API, 3-way merge, Undo/Redo, and permissions."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


ACTOR_ALICE = "subtask-alice"
ACTOR_BOB = "subtask-bob"


class TestSubtasksApiIntegration(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_subtasks_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"subtasks_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (24, 20), TEST_FPS)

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

    def _first_episode(self) -> dict[str, object]:
        st, _, body = self.request("GET", f"/api/datasets/{self.dataset_id}/episodes")
        self.assertEqual(st, 200)
        items = json.loads(body)
        return dict(items[0])

    def _put_subtasks(
        self,
        ep_id: str,
        subtasks: list[dict[str, object]],
        expected_version: int,
        *,
        actor_id: str = ACTOR_ALICE,
    ) -> tuple[int, dict[str, object]]:
        st, _, body = self.request(
            "PUT",
            f"/api/episodes/{ep_id}/subtasks",
            headers={"X-Rovon-Actor-Id": actor_id},
            json_body={"subtasks": subtasks, "expected_version": expected_version},
        )
        return st, json.loads(body) if body else {}

    def test_save_fetch_undo_redo_subtasks(self) -> None:
        ep = self._first_episode()
        ep_id = str(ep["id"])
        subtasks = [
            {"id": "s1", "start_frame": 0, "end_frame": 10, "label": "reach"},
            {"id": "s2", "start_frame": 10, "end_frame": 24, "label": "grasp"},
        ]
        st, payload = self._put_subtasks(ep_id, subtasks, expected_version=1)
        self.assertEqual(st, 200)
        detail = payload["episode_detail"]
        self.assertIsInstance(detail, dict)
        self.assertEqual(detail["subtasks"], subtasks)  # type: ignore[index]

        # Undo restores empty subtasks.
        st_u, _, body_u = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo?episode_id={ep_id}",
            headers={"X-Rovon-Actor-Id": ACTOR_ALICE},
        )
        self.assertEqual(st_u, 200)
        self.assertEqual(json.loads(body_u)["episode_detail"]["subtasks"], [])

        # Redo restores saved subtasks.
        st_r, _, body_r = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/redo?episode_id={ep_id}",
            headers={"X-Rovon-Actor-Id": ACTOR_ALICE},
        )
        self.assertEqual(st_r, 200)
        self.assertEqual(json.loads(body_r)["episode_detail"]["subtasks"], subtasks)

    def test_three_way_auto_merge_and_conflict(self) -> None:
        ep = self._first_episode()
        ep_id = str(ep["id"])

        # Alice edits task -> version becomes 2.
        st_t, _, _ = self.request(
            "PATCH",
            f"/api/episodes/{ep_id}/task",
            headers={"X-Rovon-Actor-Id": ACTOR_ALICE},
            json_body={"task_text": "updated task", "expected_version": 1},
        )
        self.assertEqual(st_t, 200)

        # Bob submits subtasks against stale expected_version=1 -> auto-merges cleanly!
        bob_subtasks = [
            {"id": "b1", "start_frame": 0, "end_frame": 12, "label": "approach"},
            {"id": "b2", "start_frame": 12, "end_frame": 24, "label": "lift"},
        ]
        st_m, merged_payload = self._put_subtasks(
            ep_id, bob_subtasks, expected_version=1, actor_id=ACTOR_BOB
        )
        self.assertEqual(st_m, 200)
        self.assertTrue(merged_payload["auto_merged"])
        self.assertEqual(merged_payload["merged_fields"], ["subtasks"])

        # Concurrent stale subtask update against version=1 now conflicts with 409.
        st_c, conflict_payload = self._put_subtasks(
            ep_id,
            [{"id": "c1", "start_frame": 0, "end_frame": 24, "label": "other"}],
            expected_version=1,
            actor_id=ACTOR_ALICE,
        )
        self.assertEqual(st_c, 409)
        self.assertEqual(conflict_payload["detail"]["reason"], "field_conflict")  # type: ignore[index]

    def test_validation_errors_return_400(self) -> None:
        ep = self._first_episode()
        ep_id = str(ep["id"])
        # Gap between segments
        st_gap, _ = self._put_subtasks(
            ep_id,
            [
                {"id": "a", "start_frame": 0, "end_frame": 8, "label": "x"},
                {"id": "b", "start_frame": 10, "end_frame": 24, "label": "y"},
            ],
            expected_version=1,
        )
        self.assertEqual(st_gap, 400)

    def test_trim_and_split_propagate_subtasks(self) -> None:
        ep = self._first_episode()
        ep_id = str(ep["id"])
        subtasks = [
            {"id": "s1", "start_frame": 0, "end_frame": 10, "label": "reach"},
            {"id": "s2", "start_frame": 10, "end_frame": 24, "label": "grasp"},
        ]
        st, _ = self._put_subtasks(ep_id, subtasks, expected_version=1)
        self.assertEqual(st, 200)

        # Trim [4, 19] -> length 16, s1=[0, 6), s2=[6, 16)
        st_trim, _, trim_body = self.request(
            "PATCH",
            f"/api/episodes/{ep_id}/trim",
            headers={"X-Rovon-Actor-Id": ACTOR_ALICE},
            json_body={"start_frame": 4, "end_frame": 19, "expected_version": 2},
        )
        self.assertEqual(st_trim, 200)
        trimmed_detail = json.loads(trim_body)["episode_detail"]
        self.assertEqual(
            trimmed_detail["subtasks"],
            [
                {"id": "s1", "start_frame": 0, "end_frame": 6, "label": "reach"},
                {"id": "s2", "start_frame": 6, "end_frame": 16, "label": "grasp"},
            ],
        )

        # Split at frame 8 -> second half starts at 0 with length 8 and label "grasp"
        st_split, _, split_body = self.request(
            "POST",
            f"/api/episodes/{ep_id}/split",
            headers={"X-Rovon-Actor-Id": ACTOR_ALICE},
            json_body={"split_at_frame": 8, "expected_version": 3},
        )
        self.assertEqual(st_split, 200)
        second_detail = json.loads(split_body)["episode_detail"]
        self.assertEqual(len(second_detail["subtasks"]), 1)
        self.assertEqual(second_detail["subtasks"][0]["start_frame"], 0)
        self.assertEqual(second_detail["subtasks"][0]["end_frame"], 8)
        self.assertEqual(second_detail["subtasks"][0]["label"], "grasp")

    def test_unauthenticated_and_non_member_boundaries(self) -> None:
        ep = self._first_episode()
        ep_id = str(ep["id"])
        # Clear auth cookie -> 401
        self._auth_cookie_header = None
        st_unauth, _ = self._put_subtasks(ep_id, [], expected_version=1)
        self.assertEqual(st_unauth, 401)

        # Non-existent episode with auth -> 404
        self.authenticate_test_user()
        st_missing, _ = self._put_subtasks(str(uuid.uuid4()), [], expected_version=1)
        self.assertEqual(st_missing, 404)


if __name__ == "__main__":
    unittest.main()
