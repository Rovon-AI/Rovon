"""PostgreSQL integration tests for bulk episode logical deletion and single-step Undo/Redo."""

from __future__ import annotations

import json
import os
import tempfile
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import select

from rovon_server.database import EditOperation, EpisodePresence, Team
from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestBulkDeleteEpisodes(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_bulk_del_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"bulk_del_ds_{uuid.uuid4().hex[:8]}"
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

    def test_bulk_delete_and_single_undo_redo(self) -> None:
        episodes = self._list_episodes()
        self.assertEqual(len(episodes), 3)
        target_ids = [str(episodes[0]["id"]), str(episodes[2]["id"])]
        expected_versions = {
            str(episodes[0]["id"]): int(episodes[0]["version"]),  # type: ignore[arg-type]
            str(episodes[2]["id"]): int(episodes[2]["version"]),  # type: ignore[arg-type]
        }

        st, _, body = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(self.editor_cookie, actor_id="editor-tab"),
            json_body={
                "episode_ids": target_ids,
                "expected_versions": expected_versions,
            },
        )
        self.assertEqual(st, 200, body.decode("utf-8", errors="replace"))
        result = json.loads(body)
        self.assertEqual(result["action_label"], "Delete 2 Episodes")
        self.assertEqual(result["affected_episode_ids"], target_ids)
        self.assertTrue(result["history"]["can_undo"])
        self.assertEqual(result["history"]["undo_label"], "Delete 2 Episodes")

        after_delete = self._list_episodes()
        self.assertTrue(after_delete[0]["is_deleted"])
        self.assertFalse(after_delete[1]["is_deleted"])
        self.assertTrue(after_delete[2]["is_deleted"])

        # Only one EditOperation row should have been recorded.
        ops = list(
            self.db.scalars(
                select(EditOperation).where(EditOperation.dataset_id == self.dataset_id)
            ).all()
        )
        self.assertEqual(len(ops), 1)
        self.assertEqual(ops[0].op_type, "bulk_delete")

        # Single Undo restores both episodes at once.
        st_undo, _, body_undo = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._headers(self.editor_cookie, actor_id="editor-tab"),
        )
        self.assertEqual(st_undo, 200, body_undo.decode("utf-8", errors="replace"))
        undo_result = json.loads(body_undo)
        self.assertFalse(undo_result["history"]["can_undo"])
        self.assertTrue(undo_result["history"]["can_redo"])

        after_undo = self._list_episodes()
        self.assertEqual([bool(ep["is_deleted"]) for ep in after_undo], [False, False, False])

        # Single Redo marks both episodes deleted again.
        st_redo, _, body_redo = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/redo",
            headers=self._headers(self.editor_cookie, actor_id="editor-tab"),
        )
        self.assertEqual(st_redo, 200, body_redo.decode("utf-8", errors="replace"))
        after_redo = self._list_episodes()
        self.assertEqual([bool(ep["is_deleted"]) for ep in after_redo], [True, False, True])

    def test_bulk_delete_permissions(self) -> None:
        episodes = self._list_episodes()
        target_ids = [str(episodes[0]["id"])]

        # Unauthenticated -> 401
        st_unauth, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers={"Cookie": ""},
            json_body={"episode_ids": target_ids},
        )
        self.assertEqual(st_unauth, 401)

        # Viewer -> 403
        st_viewer, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(self.viewer_cookie, actor_id="viewer-tab"),
            json_body={"episode_ids": target_ids},
        )
        self.assertEqual(st_viewer, 403)

        # Outsider -> 403 or 404
        st_outsider, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(self.outsider_cookie, actor_id="outsider-tab"),
            json_body={"episode_ids": target_ids},
        )
        self.assertIn(st_outsider, (403, 404))

    def test_bulk_delete_rejects_locked_episode_atomically(self) -> None:
        st_lock_on, _, _ = self.request(
            "PATCH",
            f"/api/teams/{self.default_team_id}/settings",
            json_body={"episode_auto_lock": True},
        )
        self.assertEqual(st_lock_on, 200)

        episodes = self._list_episodes()
        ep0_id = str(episodes[0]["id"])
        ep1_id = str(episodes[1]["id"])

        now = datetime.now(UTC)
        self.db.add(
            EpisodePresence(
                dataset_id=self.dataset_id,
                episode_id=uuid.UUID(ep1_id),
                actor_id="other-actor",
                user_id=uuid.UUID(self.editor_id),
                can_edit=True,
                mode="editing",
                has_lock=True,
                last_heartbeat_at=now,
                expires_at=now + timedelta(minutes=5),
            )
        )
        self.db.flush()

        st, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(actor_id="owner-tab"),
            json_body={"episode_ids": [ep0_id, ep1_id]},
        )
        self.assertEqual(st, 423)

        # Neither episode should be deleted.
        after = self._list_episodes()
        self.assertFalse(after[0]["is_deleted"])
        self.assertFalse(after[1]["is_deleted"])

    def test_bulk_delete_validation_and_conflict_errors(self) -> None:
        episodes = self._list_episodes()
        ep0_id = str(episodes[0]["id"])
        ep1_id = str(episodes[1]["id"])

        # Empty list -> 422
        st_empty, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(),
            json_body={"episode_ids": []},
        )
        self.assertEqual(st_empty, 422)

        # Duplicate IDs -> 400
        st_dup, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(),
            json_body={"episode_ids": [ep0_id, ep0_id]},
        )
        self.assertEqual(st_dup, 400)

        # Missing episode -> 404
        st_missing, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(),
            json_body={"episode_ids": [ep0_id, str(uuid.uuid4())]},
        )
        self.assertEqual(st_missing, 404)

        # Version conflict -> 409
        st_conflict, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/bulk-delete",
            headers=self._headers(),
            json_body={
                "episode_ids": [ep0_id, ep1_id],
                "expected_versions": {ep0_id: 999, ep1_id: 1},
            },
        )
        self.assertEqual(st_conflict, 409)
