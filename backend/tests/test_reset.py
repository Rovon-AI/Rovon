"""PostgreSQL integration tests for selective episode reset (1-step Undo/Redo) and dataset reset."""

from __future__ import annotations

import json
import os
import tempfile
import uuid
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import select

from rovon_server.database import CuratedEpisode, EditOperation, Episode, Team
from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestResetState(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_reset_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"reset_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (20, 18, 16), TEST_FPS)

        self.env_patch = patch.dict(
            os.environ,
            {
                "ROVON_DATASETS_DIR": str(self.datasets_dir),
                "ROVON_DEFAULT_TEAM_AUTO_JOIN": "false",
            },
        )
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        self.addCleanup(self.tmp_dir.cleanup)

        try:
            scan_datasets(datasets_dir=self.datasets_dir, session=self.db)

            self.owner_username = f"Owner{uuid.uuid4().hex[:6]}"
            self.authenticate_test_user(username=self.owner_username)
            self.assign_default_team_owner(self.owner_username)

            default_team = self.db.scalar(select(Team).where(Team.slug == "default"))
            assert default_team is not None
            self.default_team_id = str(default_team.id)

            self.editor_username = f"Editor{uuid.uuid4().hex[:6]}"
            self.editor_id, self.editor_cookie = self.register_extra_user(self.editor_username)
            self._add_team_member(self.default_team_id, self.editor_username, "editor")

            self.viewer_username = f"Viewer{uuid.uuid4().hex[:6]}"
            self.viewer_id, self.viewer_cookie = self.register_extra_user(self.viewer_username)
            self._add_team_member(self.default_team_id, self.viewer_username, "viewer")

            self.outsider_username = f"Outsider{uuid.uuid4().hex[:6]}"
            self.outsider_id, self.outsider_cookie = self.register_extra_user(self.outsider_username)
        except Exception:
            super().tearDown()
            raise

    def _add_team_member(self, team_id: str, username: str, role: str) -> None:
        st, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": username, "role": role},
        )
        self.assertEqual(st, 201)

    def _headers(
        self,
        cookie_hdr: dict[str, str] | None = None,
        actor_id: str = "tab-1",
    ) -> dict[str, str]:
        hdrs = dict(cookie_hdr or self.auth_headers)
        hdrs["X-Rovon-Actor-Id"] = actor_id
        return hdrs

    def _list_episodes(self) -> list[dict[str, object]]:
        st, _, body = self.request(
            "GET",
            f"/api/datasets/{self.dataset_id}/episodes",
            headers=self._headers(),
        )
        self.assertEqual(st, 200)
        return json.loads(body)

    def _get_detail(self, episode_id: str) -> dict[str, object]:
        st, _, body = self.request(
            "GET",
            f"/api/episodes/{episode_id}?include_preview=false",
            headers=self._headers(),
        )
        self.assertEqual(st, 200, body.decode("utf-8", errors="replace"))
        return json.loads(body)

    def test_episode_selective_reset_and_single_undo_redo(self) -> None:
        eps = self._list_episodes()
        ep0_id = str(eps[0]["id"])
        orig_task = str(eps[0]["task_summary"])

        # Trim [2..15] (14 frames), edit task, add subtasks, delete.
        st, _, body = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/trim",
            headers=self._headers(self.editor_cookie, "ed-1"),
            json_body={"start_frame": 2, "end_frame": 15, "expected_version": 1},
        )
        self.assertEqual(st, 200, body.decode())
        ver = int(json.loads(body)["updated_versions"][ep0_id])

        st, _, body = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/task",
            headers=self._headers(self.editor_cookie, "ed-1"),
            json_body={"task_text": "Edited task text", "expected_version": ver},
        )
        self.assertEqual(st, 200, body.decode())
        ver = int(json.loads(body)["updated_versions"][ep0_id])

        st, _, body = self.request(
            "PUT",
            f"/api/episodes/{ep0_id}/subtasks",
            headers=self._headers(self.editor_cookie, "ed-1"),
            json_body={
                "subtasks": [
                    {"id": "s1", "start_frame": 0, "end_frame": 7, "label": "Reach"},
                    {"id": "s2", "start_frame": 7, "end_frame": 14, "label": "Grasp"},
                ],
                "expected_version": ver,
            },
        )
        self.assertEqual(st, 200, body.decode())
        ver = int(json.loads(body)["updated_versions"][ep0_id])

        st, _, body = self.request(
            "DELETE",
            f"/api/episodes/{ep0_id}?expected_version={ver}",
            headers=self._headers(self.editor_cookie, "ed-1"),
        )
        self.assertEqual(st, 200, body.decode())
        ver = int(json.loads(body)["version"])

        # Reset ONLY task + deleted.
        reset_opts = {
            "reset_structure": False,
            "reset_trim": False,
            "reset_task": True,
            "reset_subtasks": False,
            "reset_deleted": True,
        }
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers=self._headers(self.editor_cookie, "ed-1"),
            json_body={
                "episode_ids": [ep0_id],
                "expected_versions": {ep0_id: ver},
                **reset_opts,
            },
        )
        self.assertEqual(st, 200, body.decode())
        detail = self._get_detail(ep0_id)
        self.assertEqual(detail["task_summary"], orig_task)
        self.assertFalse(detail["is_deleted"])
        self.assertEqual(detail["length"], 14)
        self.assertEqual(len(detail["subtasks"]), 2)  # type: ignore[arg-type]

        # Single Undo reverts BOTH task and deleted together.
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._headers(self.editor_cookie, "ed-1"),
        )
        self.assertEqual(st, 200, body.decode())
        after_undo = self._get_detail(ep0_id)
        self.assertEqual(after_undo["task_summary"], "Edited task text")
        self.assertTrue(after_undo["is_deleted"])

        # Single Redo reapplies BOTH task and deleted together.
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/redo",
            headers=self._headers(self.editor_cookie, "ed-1"),
        )
        self.assertEqual(st, 200, body.decode())
        after_redo = self._get_detail(ep0_id)
        self.assertEqual(after_redo["task_summary"], orig_task)
        self.assertFalse(after_redo["is_deleted"])

    def test_episode_reset_structure_expands_split_merge_group_and_undo_redo(self) -> None:
        eps = self._list_episodes()
        ep0_id = str(eps[0]["id"])
        ep1_id = str(eps[1]["id"])
        orig_len_0 = int(eps[0]["length"])  # type: ignore[arg-type]
        orig_len_1 = int(eps[1]["length"])  # type: ignore[arg-type]

        # Split ep0 at frame 8 -> [partA, partB]
        st, _, body = self.request(
            "POST",
            f"/api/episodes/{ep0_id}/split",
            headers=self._headers(self.editor_cookie, "ed-struct"),
            json_body={"split_at_frame": 8, "expected_version": 1},
        )
        self.assertEqual(st, 200, body.decode())
        after_split = self._list_episodes()
        self.assertEqual(len(after_split), 4)
        part_a_id = str(after_split[0]["id"])
        part_b_id = str(after_split[1]["id"])

        # Merge partB with ep1
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/merge",
            headers=self._headers(self.editor_cookie, "ed-struct"),
            json_body={
                "episode_ids": [part_b_id, ep1_id],
                "expected_versions": {
                    part_b_id: int(after_split[1]["version"]),  # type: ignore[arg-type]
                    ep1_id: int(after_split[2]["version"]),  # type: ignore[arg-type]
                },
            },
        )
        self.assertEqual(st, 200, body.decode())
        after_merge = self._list_episodes()
        self.assertEqual(len(after_merge), 3)
        merged_id = str(after_merge[1]["id"])

        # Preview resetting ONLY partA with reset_structure=True -> should pull in merged_id!
        opts = {
            "reset_structure": True,
            "reset_trim": True,
            "reset_task": True,
            "reset_subtasks": True,
            "reset_deleted": True,
        }
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset/preview",
            headers=self._headers(self.editor_cookie, "ed-struct"),
            json_body={"episode_ids": [part_a_id], **opts},
        )
        self.assertEqual(st, 200, body.decode())
        preview = json.loads(body)
        self.assertEqual(preview["extra_episode_ids"], [merged_id])
        self.assertEqual(preview["affected_episode_count"], 2)
        self.assertEqual(preview["resulting_episode_count"], 2)

        # Execute with exact affected_versions from preview
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers=self._headers(self.editor_cookie, "ed-struct"),
            json_body={
                "episode_ids": [part_a_id],
                "expected_versions": preview["affected_versions"],
                **opts,
            },
        )
        self.assertEqual(st, 200, body.decode())
        after_reset = self._list_episodes()
        self.assertEqual(len(after_reset), 3)
        self.assertEqual(int(after_reset[0]["length"]), orig_len_0)  # type: ignore[arg-type]
        self.assertEqual(int(after_reset[1]["length"]), orig_len_1)  # type: ignore[arg-type]

        # Undo in 1 step restores split/merged rows!
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._headers(self.editor_cookie, "ed-struct"),
        )
        self.assertEqual(st, 200, body.decode())
        after_undo = self._list_episodes()
        self.assertEqual(str(after_undo[0]["id"]), part_a_id)
        self.assertEqual(str(after_undo[1]["id"]), merged_id)

        # Redo in 1 step restores 1:1 original rows!
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/redo",
            headers=self._headers(self.editor_cookie, "ed-struct"),
        )
        self.assertEqual(st, 200, body.decode())
        after_redo = self._list_episodes()
        self.assertEqual(int(after_redo[0]["length"]), orig_len_0)  # type: ignore[arg-type]
        self.assertEqual(int(after_redo[1]["length"]), orig_len_1)  # type: ignore[arg-type]

    def test_episode_reset_structure_without_trim_preserves_envelope(self) -> None:
        eps = self._list_episodes()
        ep0_id = str(eps[0]["id"])

        st, _, body = self.request(
            "POST",
            f"/api/episodes/{ep0_id}/split",
            headers=self._headers(self.editor_cookie, "ed-env"),
            json_body={"split_at_frame": 10, "expected_version": 1},
        )
        self.assertEqual(st, 200, body.decode())
        after_split = self._list_episodes()
        part_a_id, part_b_id = str(after_split[0]["id"]), str(after_split[1]["id"])

        st, _, body = self.request(
            "PATCH",
            f"/api/episodes/{part_a_id}/trim",
            headers=self._headers(self.editor_cookie, "ed-env"),
            json_body={
                "start_frame": 2,
                "end_frame": 9,
                "expected_version": int(after_split[0]["version"]),  # type: ignore[arg-type]
            },
        )
        self.assertEqual(st, 200, body.decode())
        st, _, body = self.request(
            "PATCH",
            f"/api/episodes/{part_b_id}/trim",
            headers=self._headers(self.editor_cookie, "ed-env"),
            json_body={
                "start_frame": 0,
                "end_frame": 5,
                "expected_version": int(after_split[1]["version"]),  # type: ignore[arg-type]
            },
        )
        self.assertEqual(st, 200, body.decode())

        opts = {
            "reset_structure": True,
            "reset_trim": False,
            "reset_task": False,
            "reset_subtasks": False,
            "reset_deleted": False,
        }
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset/preview",
            headers=self._headers(self.editor_cookie, "ed-env"),
            json_body={"episode_ids": [part_a_id], **opts},
        )
        self.assertEqual(st, 200, body.decode())
        preview = json.loads(body)

        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers=self._headers(self.editor_cookie, "ed-env"),
            json_body={
                "episode_ids": [part_a_id],
                "expected_versions": preview["affected_versions"],
                **opts,
            },
        )
        self.assertEqual(st, 200, body.decode())
        after_reset = self._list_episodes()
        # Envelope [2..15] -> 14 frames
        self.assertEqual(int(after_reset[0]["length"]), 14)  # type: ignore[arg-type]

    def test_episode_reset_partial_task_on_merged_and_subtask_auto_clear(self) -> None:
        sources = list(
            self.db.scalars(
                select(Episode).where(Episode.dataset_id == self.dataset_id).order_by(Episode.episode_index.asc())
            ).all()
        )
        sources[0].task_summary = "Task A"
        sources[1].task_summary = "Task B"
        self.db.flush()

        eps = self._list_episodes()
        ep0_id, ep1_id = str(eps[0]["id"]), str(eps[1]["id"])

        # Trim ep0 to 10 frames and add subtasks
        st, _, body = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/trim",
            headers=self._headers(self.editor_cookie, "ed-sub"),
            json_body={"start_frame": 0, "end_frame": 9, "expected_version": 1},
        )
        self.assertEqual(st, 200, body.decode())
        ver0 = int(json.loads(body)["updated_versions"][ep0_id])

        st, _, body = self.request(
            "PUT",
            f"/api/episodes/{ep0_id}/subtasks",
            headers=self._headers(self.editor_cookie, "ed-sub"),
            json_body={
                "subtasks": [{"id": "a", "start_frame": 0, "end_frame": 10, "label": "Hold"}],
                "expected_version": ver0,
            },
        )
        self.assertEqual(st, 200, body.decode())
        ver0 = int(json.loads(body)["updated_versions"][ep0_id])

        # Preview reset_trim=True, reset_subtasks=False -> should flag auto_cleared_subtasks_count == 1
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset/preview",
            headers=self._headers(self.editor_cookie, "ed-sub"),
            json_body={
                "episode_ids": [ep0_id],
                "reset_structure": False,
                "reset_trim": True,
                "reset_task": False,
                "reset_subtasks": False,
                "reset_deleted": False,
            },
        )
        self.assertEqual(st, 200, body.decode())
        self.assertEqual(json.loads(body)["auto_cleared_subtasks_count"], 1)

        # Merge ep0 and ep1, change task, reset ONLY task
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/merge",
            headers=self._headers(self.editor_cookie, "ed-sub"),
            json_body={
                "episode_ids": [ep0_id, ep1_id],
                "expected_versions": {ep0_id: ver0, ep1_id: 1},
            },
        )
        self.assertEqual(st, 200, body.decode())
        merge_res = json.loads(body)
        merged_id = str(merge_res["selected_episode_id"])
        merged_ver_before_task = int(merge_res["updated_versions"][merged_id])
        st, _, body = self.request(
            "PATCH",
            f"/api/episodes/{merged_id}/task",
            headers=self._headers(self.editor_cookie, "ed-sub"),
            json_body={
                "task_text": "Merged Custom Task",
                "expected_version": merged_ver_before_task,
            },
        )
        self.assertEqual(st, 200, body.decode())
        merged_ver = int(json.loads(body)["updated_versions"][merged_id])

        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers=self._headers(self.editor_cookie, "ed-sub"),
            json_body={
                "episode_ids": [merged_id],
                "expected_versions": {merged_id: merged_ver},
                "reset_structure": False,
                "reset_trim": False,
                "reset_task": True,
                "reset_subtasks": False,
                "reset_deleted": False,
            },
        )
        self.assertEqual(st, 200, body.decode())
        self.assertEqual(self._get_detail(merged_id)["task_summary"], "Task A / Task B")

    def test_dataset_full_and_partial_reset_clear_history_and_bump_versions(self) -> None:
        eps = self._list_episodes()
        ep0_id = str(eps[0]["id"])

        st, _, body = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/task",
            headers=self._headers(self.editor_cookie, "ed-ds"),
            json_body={"task_text": "Temporary change", "expected_version": 1},
        )
        self.assertEqual(st, 200, body.decode())

        # Partial dataset reset still clears edit_operations.
        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset/preview",
            headers=self._headers(self.auth_headers, "owner-1"),
            json_body={
                "reset_structure": False,
                "reset_trim": False,
                "reset_task": True,
                "reset_subtasks": False,
                "reset_deleted": False,
            },
        )
        self.assertEqual(st, 200, body.decode())
        preview = json.loads(body)
        self.assertEqual(preview["affected_episode_count"], 1)
        self.assertEqual(preview["history_operations_count"], 1)

        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset",
            headers=self._headers(self.auth_headers, "owner-1"),
            json_body={
                "reset_structure": False,
                "reset_trim": False,
                "reset_task": True,
                "reset_subtasks": False,
                "reset_deleted": False,
            },
        )
        self.assertEqual(st, 200, body.decode())
        res = json.loads(body)
        self.assertEqual(res["cleared_history_operations"], 1)
        self.assertFalse(res["history"]["can_undo"])

        ops_after = list(
            self.db.scalars(select(EditOperation).where(EditOperation.dataset_id == self.dataset_id)).all()
        )
        self.assertEqual(ops_after, [])

        # Full dataset reset after split bumps version > prior max.
        curated_before = list(
            self.db.scalars(select(CuratedEpisode).where(CuratedEpisode.dataset_id == self.dataset_id)).all()
        )
        max_ver_before = max(int(r.version) for r in curated_before)

        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset",
            headers=self._headers(self.auth_headers, "owner-1"),
            json_body={
                "reset_structure": True,
                "reset_trim": True,
                "reset_task": True,
                "reset_subtasks": True,
                "reset_deleted": True,
            },
        )
        self.assertEqual(st, 200, body.decode())
        curated_after = list(
            self.db.scalars(select(CuratedEpisode).where(CuratedEpisode.dataset_id == self.dataset_id)).all()
        )
        self.assertEqual(len(curated_after), 3)
        self.assertTrue(all(int(r.version) > max_ver_before for r in curated_after))

    def test_reset_permissions_and_validation(self) -> None:
        eps = self._list_episodes()
        ep0_id = str(eps[0]["id"])
        all_true = {
            "reset_structure": True,
            "reset_trim": True,
            "reset_task": True,
            "reset_subtasks": True,
            "reset_deleted": True,
        }
        all_false = {k: False for k in all_true}

        # Unauthenticated -> 401
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset",
            headers={"Cookie": ""},
            json_body=all_true,
        )
        self.assertEqual(st, 401)
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers={"Cookie": ""},
            json_body={"episode_ids": [ep0_id], "expected_versions": {ep0_id: 1}, **all_true},
        )
        self.assertEqual(st, 401)

        # Viewer -> 403
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers=self._headers(self.viewer_cookie),
            json_body={"episode_ids": [ep0_id], "expected_versions": {ep0_id: 1}, **all_true},
        )
        self.assertEqual(st, 403)
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset",
            headers=self._headers(self.viewer_cookie),
            json_body=all_true,
        )
        self.assertEqual(st, 403)

        # Editor -> 403 on dataset-wide reset (requires can_delete_dataset)
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset/preview",
            headers=self._headers(self.editor_cookie),
            json_body=all_true,
        )
        self.assertEqual(st, 403)
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset",
            headers=self._headers(self.editor_cookie),
            json_body=all_true,
        )
        self.assertEqual(st, 403)

        # Outsider -> 404
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset",
            headers=self._headers(self.outsider_cookie),
            json_body=all_true,
        )
        self.assertEqual(st, 404)
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers=self._headers(self.outsider_cookie),
            json_body={"episode_ids": [ep0_id], "expected_versions": {ep0_id: 1}, **all_true},
        )
        self.assertEqual(st, 404)

        # All checkboxes false -> 400
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/reset",
            headers=self._headers(self.auth_headers),
            json_body=all_false,
        )
        self.assertEqual(st, 400)

        # Stale expected_version -> 409
        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/reset",
            headers=self._headers(self.editor_cookie),
            json_body={"episode_ids": [ep0_id], "expected_versions": {ep0_id: 99}, **all_true},
        )
        self.assertEqual(st, 409)
