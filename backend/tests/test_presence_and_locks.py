"""PostgreSQL integration tests for episode presence, lease locks, team settings, and history skip."""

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


class TestPresenceAndLocks(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_presence_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.dataset_id = f"presence_ds_{uuid.uuid4().hex[:8]}"
        _create_real_lerobot_dataset(self.datasets_dir, self.dataset_id, (24, 20, 16), TEST_FPS)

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

            self.admin_username = f"Admin{uuid.uuid4().hex[:6]}"
            self.admin_id, self.admin_cookie = self.register_extra_user(self.admin_username)
            self._add_team_member(self.default_team_id, self.admin_username, "admin")

            self.viewer_username = f"Viewer{uuid.uuid4().hex[:6]}"
            self.viewer_id, self.viewer_cookie = self.register_extra_user(self.viewer_username)
            self._add_team_member(self.default_team_id, self.viewer_username, "viewer")

            self.outsider_username = f"Outsider{uuid.uuid4().hex[:6]}"
            self.outsider_id, self.outsider_cookie = self.register_extra_user(self.outsider_username)
        except Exception:
            super().tearDown()
            raise

    def tearDown(self) -> None:
        super().tearDown()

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
        st, _, body = self.request("GET", f"/api/datasets/{self.dataset_id}/episodes")
        self.assertEqual(st, 200)
        return list(json.loads(body))

    def test_presence_lifecycle_and_ttl_pruning(self) -> None:
        episodes = self._list_episodes()
        ep0_id = str(episodes[0]["id"])
        ep1_id = str(episodes[1]["id"])

        # Owner joins ep0 in default soft mode.
        st, _, body = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(actor_id="owner-tab"),
            json_body={"episode_id": ep0_id},
        )
        self.assertEqual(st, 200)
        payload = json.loads(body)
        self.assertFalse(payload["episode_auto_lock"])
        self.assertEqual(payload["lease_ttl_s"], 45)
        self.assertIsNotNone(payload["self_presence"])
        self.assertEqual(payload["self_presence"]["mode"], "editing")
        self.assertFalse(payload["self_presence"]["has_lock"])
        self.assertEqual(payload["self_presence"]["episode_index"], 0)

        # Editor joins ep1.
        st_ed, _, _ = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(self.editor_cookie, actor_id="editor-tab"),
            json_body={"episode_id": ep1_id},
        )
        self.assertEqual(st_ed, 200)

        # GET presence lists both.
        st_list, _, body_list = self.request("GET", f"/api/datasets/{self.dataset_id}/presence")
        self.assertEqual(st_list, 200)
        participants = json.loads(body_list)["participants"]
        self.assertEqual(len(participants), 2)

        # Simulate expired lease on editor row -> GET prunes expired entry.
        editor_row = self.db.scalar(
            select(EpisodePresence).where(
                EpisodePresence.dataset_id == self.dataset_id,
                EpisodePresence.actor_id == f"{self.editor_id}:editor-tab",
            )
        )
        assert editor_row is not None
        editor_row.expires_at = datetime.now(UTC) - timedelta(seconds=5)
        self.db.flush()

        st_after_exp, _, body_after_exp = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/presence"
        )
        self.assertEqual(st_after_exp, 200)
        self.assertEqual(len(json.loads(body_after_exp)["participants"]), 1)

        # Owner leaves via POST /leave (beacon endpoint) -> roster becomes empty.
        st_leave, _, body_leave = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/presence/leave?actor_id=owner-tab",
            headers=self._headers(actor_id="owner-tab"),
        )
        self.assertEqual(st_leave, 200)
        self.assertTrue(json.loads(body_leave)["removed"])

        st_empty, _, body_empty = self.request("GET", f"/api/datasets/{self.dataset_id}/presence")
        self.assertEqual(st_empty, 200)
        self.assertEqual(json.loads(body_empty)["participants"], [])

    def test_soft_mode_concurrent_editing_updated_by_and_history_skip(self) -> None:
        episodes = self._list_episodes()
        ep0_id = str(episodes[0]["id"])

        # Both owner and editor open ep0 in soft mode -> both have mode="editing", no locks.
        st1, _, b1 = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(actor_id="o-1"),
            json_body={"episode_id": ep0_id},
        )
        st2, _, b2 = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(self.editor_cookie, actor_id="e-1"),
            json_body={"episode_id": ep0_id},
        )
        self.assertEqual(st1, 200)
        self.assertEqual(st2, 200)
        self.assertFalse(json.loads(b1)["self_presence"]["has_lock"])
        self.assertFalse(json.loads(b2)["self_presence"]["has_lock"])

        # Owner edits task on ep0 (succeeds, sets updated_by_user).
        st_task, _, body_task = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/task",
            headers=self._headers(actor_id="o-1"),
            json_body={"task_text": "owner updated task", "expected_version": 1},
        )
        self.assertEqual(st_task, 200)
        ep_detail = json.loads(body_task)["episode_detail"]
        self.assertIsNotNone(ep_detail["updated_by_user"])
        self.assertEqual(ep_detail["updated_by_user"]["username"], self.owner_username)
        self.assertIsNotNone(ep_detail["updated_at"])

        # Editor trims ep0 with stale expected_version=1 -> 409 Conflict (not 423).
        st_stale, _, _ = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/trim",
            headers=self._headers(self.editor_cookie, actor_id="e-1"),
            json_body={"start_frame": 1, "end_frame": 10, "expected_version": 1},
        )
        self.assertEqual(st_stale, 409)

        # Editor trims ep0 with current version=2 -> succeeds and updates updated_by_user to editor.
        st_ed_trim, _, body_ed_trim = self.request(
            "PATCH",
            f"/api/episodes/{ep0_id}/trim",
            headers=self._headers(self.editor_cookie, actor_id="e-1"),
            json_body={"start_frame": 1, "end_frame": 10, "expected_version": 2},
        )
        self.assertEqual(st_ed_trim, 200)
        self.assertEqual(
            json.loads(body_ed_trim)["episode_detail"]["updated_by_user"]["username"],
            self.editor_username,
        )

        # Owner tries Undo -> 409 Conflict, and EditOperation remains "applied".
        st_undo_409, _, _ = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/undo",
            headers=self._headers(actor_id="o-1"),
        )
        self.assertEqual(st_undo_409, 409)
        op_row = self.db.scalar(
            select(EditOperation).where(
                EditOperation.dataset_id == self.dataset_id,
                EditOperation.actor_id == self.scoped_actor_id("o-1"),
            )
        )
        assert op_row is not None
        self.assertEqual(op_row.status, "applied")

        # Owner explicitly skips the conflicting undo entry -> history clears cleanly.
        st_skip, _, body_skip = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/history/skip",
            headers=self._headers(actor_id="o-1"),
            json_body={"direction": "undo"},
        )
        self.assertEqual(st_skip, 200)
        self.assertFalse(json.loads(body_skip)["can_undo"])

    def test_team_settings_rbac_personal_guard_and_env_default(self) -> None:
        # Locate owner's personal team.
        st_teams, _, body_teams = self.request("GET", "/api/teams")
        self.assertEqual(st_teams, 200)
        teams_list = json.loads(body_teams)
        personal_team = next(t for t in teams_list if t["is_personal"])
        self.assertFalse(personal_team["episode_auto_lock"])

        # Personal team rejects auto-lock toggle (400).
        st_personal, _, _ = self.request(
            "PATCH",
            f"/api/teams/{personal_team['id']}/settings",
            json_body={"episode_auto_lock": True},
        )
        self.assertEqual(st_personal, 400)

        # Editor, Viewer get 403; Outsider gets 404.
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/teams/{self.default_team_id}/settings",
                headers=self.editor_cookie,
                json_body={"episode_auto_lock": True},
            )[0],
            403,
        )
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/teams/{self.default_team_id}/settings",
                headers=self.viewer_cookie,
                json_body={"episode_auto_lock": True},
            )[0],
            403,
        )
        self.assertEqual(
            self.request(
                "PATCH",
                f"/api/teams/{self.default_team_id}/settings",
                headers=self.outsider_cookie,
                json_body={"episode_auto_lock": True},
            )[0],
            404,
        )

        # Admin (can_manage_members) can enable auto-lock on shared team.
        st_admin_on, _, body_admin_on = self.request(
            "PATCH",
            f"/api/teams/{self.default_team_id}/settings",
            headers=self.admin_cookie,
            json_body={"episode_auto_lock": True},
        )
        self.assertEqual(st_admin_on, 200)
        self.assertTrue(json.loads(body_admin_on)["episode_auto_lock"])

        # Environment variable ROVON_DEFAULT_EPISODE_AUTO_LOCK=true applies to new shared teams only.
        with patch.dict(os.environ, {"ROVON_DEFAULT_EPISODE_AUTO_LOCK": "true"}):
            st_create, _, body_create = self.request(
                "POST",
                "/api/teams",
                json_body={"name": f"EnvLockedTeam_{uuid.uuid4().hex[:6]}"},
            )
            self.assertEqual(st_create, 201)
            self.assertTrue(json.loads(body_create)["episode_auto_lock"])

    def test_auto_lock_enforcement_takeover_split_transfer_and_force_release(self) -> None:
        episodes = self._list_episodes()
        ep0_id = str(episodes[0]["id"])
        ep1_id = str(episodes[1]["id"])

        # Enable episode_auto_lock on Default team.
        st_on, _, _ = self.request(
            "PATCH",
            f"/api/teams/{self.default_team_id}/settings",
            json_body={"episode_auto_lock": True},
        )
        self.assertEqual(st_on, 200)

        # Viewer opens ep0 -> never acquires lock.
        st_viewer, _, body_viewer = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(self.viewer_cookie, actor_id="v-1"),
            json_body={"episode_id": ep0_id},
        )
        self.assertEqual(st_viewer, 200)
        self.assertFalse(json.loads(body_viewer)["self_presence"]["has_lock"])
        self.assertEqual(json.loads(body_viewer)["self_presence"]["mode"], "viewing")

        # Editor opens ep0 -> acquires lock.
        st_ed, _, body_ed = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(self.editor_cookie, actor_id="e-tab1"),
            json_body={"episode_id": ep0_id},
        )
        self.assertEqual(st_ed, 200)
        self.assertTrue(json.loads(body_ed)["self_presence"]["has_lock"])
        self.assertEqual(json.loads(body_ed)["self_presence"]["mode"], "editing")

        # Owner opens ep0 -> lock denied by Editor.
        st_owner, _, body_owner = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(actor_id="o-tab1"),
            json_body={"episode_id": ep0_id},
        )
        self.assertEqual(st_owner, 200)
        owner_payload = json.loads(body_owner)
        self.assertFalse(owner_payload["self_presence"]["has_lock"])
        self.assertEqual(owner_payload["self_presence"]["mode"], "viewing")
        self.assertIsNotNone(owner_payload["lock_denied_by"])
        self.assertEqual(owner_payload["lock_denied_by"]["username"], self.editor_username)

        # Owner tries to mutate locked ep0 (trim, task, split, delete, merge) -> 423 Locked!
        for method, path, body in (
            ("PATCH", f"/api/episodes/{ep0_id}/trim", {"start_frame": 0, "end_frame": 10}),
            ("POST", f"/api/episodes/{ep0_id}/trim/reset", None),
            ("PATCH", f"/api/episodes/{ep0_id}/task", {"task_text": "blocked"}),
            ("POST", f"/api/episodes/{ep0_id}/split", {"split_at_frame": 5}),
            ("DELETE", f"/api/episodes/{ep0_id}", None),
            (
                "POST",
                f"/api/datasets/{self.dataset_id}/episodes/merge",
                {"episode_ids": [ep0_id, ep1_id]},
            ),
        ):
            st_423, _, body_423 = self.request(
                method,
                path,
                headers=self._headers(actor_id="o-tab1"),
                json_body=body,
            )
            self.assertEqual(st_423, 423, f"Expected 423 for {method} {path}, got {st_423}")
            detail = json.loads(body_423)["detail"]
            self.assertEqual(detail["code"], "episode_locked")
            self.assertEqual(detail["locked_by"]["username"], self.editor_username)

        # Editor opens ep0 in a second tab (same user) -> automatic lock takeover!
        st_ed_tab2, _, body_ed_tab2 = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(self.editor_cookie, actor_id="e-tab2"),
            json_body={"episode_id": ep0_id},
        )
        self.assertEqual(st_ed_tab2, 200)
        tab2_payload = json.loads(body_ed_tab2)
        self.assertTrue(tab2_payload["self_presence"]["has_lock"])
        old_tab = next(
            p for p in tab2_payload["participants"] if p["actor_id"].endswith(":e-tab1")
        )
        self.assertFalse(old_tab["has_lock"])

        # Editor (e-tab2) splits ep0 -> lock automatically transfers to the newly created second half!
        st_split, _, body_split = self.request(
            "POST",
            f"/api/episodes/{ep0_id}/split",
            headers=self._headers(self.editor_cookie, actor_id="e-tab2"),
            json_body={"split_at_frame": 10},
        )
        self.assertEqual(st_split, 200)
        second_ep_id = str(json.loads(body_split)["selected_episode_id"])

        st_pres_after_split, _, body_pres_after_split = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/presence"
        )
        self.assertEqual(st_pres_after_split, 200)
        tab2_after = next(
            p
            for p in json.loads(body_pres_after_split)["participants"]
            if p["actor_id"].endswith(":e-tab2")
        )
        self.assertTrue(tab2_after["has_lock"])
        self.assertEqual(tab2_after["episode_id"], second_ep_id)

        # Force-release permissions: Editor gets 403, Outsider gets 404, Admin succeeds (200).
        self.assertEqual(
            self.request(
                "POST",
                f"/api/datasets/{self.dataset_id}/episodes/{second_ep_id}/lock/force-release",
                headers=self._headers(self.editor_cookie, actor_id="e-tab1"),
            )[0],
            403,
        )
        self.assertEqual(
            self.request(
                "POST",
                f"/api/datasets/{self.dataset_id}/episodes/{second_ep_id}/lock/force-release",
                headers=self._headers(self.outsider_cookie, actor_id="x-1"),
            )[0],
            404,
        )
        st_force, _, body_force = self.request(
            "POST",
            f"/api/datasets/{self.dataset_id}/episodes/{second_ep_id}/lock/force-release",
            headers=self._headers(self.admin_cookie, actor_id="a-1"),
        )
        self.assertEqual(st_force, 200)
        self.assertFalse(any(p["has_lock"] for p in json.loads(body_force)["participants"]))

        # Idle-released viewing mode: request_lock=False does not acquire lock.
        st_idle, _, body_idle = self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(self.editor_cookie, actor_id="e-tab2"),
            json_body={"episode_id": second_ep_id, "request_lock": False},
        )
        self.assertEqual(st_idle, 200)
        self.assertFalse(json.loads(body_idle)["self_presence"]["has_lock"])
        self.assertEqual(json.loads(body_idle)["self_presence"]["mode"], "viewing")

        # Team presence summary endpoint & outsider 404 guard.
        st_tp, _, body_tp = self.request("GET", f"/api/teams/{self.default_team_id}/presence")
        self.assertEqual(st_tp, 200)
        ds_entries = json.loads(body_tp)["datasets"]
        self.assertEqual(len(ds_entries), 1)
        self.assertEqual(ds_entries[0]["dataset_id"], self.dataset_id)

        self.assertEqual(
            self.request(
                "GET",
                f"/api/teams/{self.default_team_id}/presence",
                headers=self.outsider_cookie,
            )[0],
            404,
        )

        # Disabling auto-lock clears any remaining locks across the team.
        self.request(
            "PUT",
            f"/api/datasets/{self.dataset_id}/presence",
            headers=self._headers(actor_id="o-tab1"),
            json_body={"episode_id": ep0_id, "request_lock": True},
        )
        st_off, _, body_off = self.request(
            "PATCH",
            f"/api/teams/{self.default_team_id}/settings",
            json_body={"episode_auto_lock": False},
        )
        self.assertEqual(st_off, 200)
        self.assertFalse(json.loads(body_off)["episode_auto_lock"])
        st_final_pres, _, body_final_pres = self.request(
            "GET", f"/api/datasets/{self.dataset_id}/presence"
        )
        self.assertEqual(st_final_pres, 200)
        self.assertFalse(any(p["has_lock"] for p in json.loads(body_final_pres)["participants"]))
