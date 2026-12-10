"""PostgreSQL integration tests for team workspaces, RBAC, custom permissions, and IDOR isolation."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import delete, select

from ticklab_server.auth import reset_rate_limiters
from ticklab_server.database import Dataset, EditOperation, Team, TeamMember, User
from ticklab_server.export_jobs import export_job_manager
from ticklab_server.scanner import scan_datasets
from ticklab_server.team_cli import main as team_cli_main
from ticklab_server.teams import ensure_default_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestTeamWorkspacesAndRBAC(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="ticklab_pg_teams_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.cache_dir = Path(self.tmp_dir.name) / "cache"
        self.external_dir = Path(self.tmp_dir.name) / "external_source"
        self.datasets_dir.mkdir(parents=True, exist_ok=True)
        self.cache_dir.mkdir(parents=True, exist_ok=True)

        self.env_patch = patch.dict(
            os.environ,
            {
                "TICKLAB_DATASETS_DIR": str(self.datasets_dir),
                "TICKLAB_CACHE_DIR": str(self.cache_dir),
                "TICKLAB_DEV_AUTH_MODE": "true",
            },
        )
        self.env_patch.start()

    def tearDown(self) -> None:
        export_job_manager.shutdown()
        self.env_patch.stop()
        self.tmp_dir.cleanup()
        super().tearDown()

    def _req_as(
        self,
        cookie_headers: dict[str, str],
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: object | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        merged = dict(cookie_headers)
        if headers:
            merged.update(headers)
        raw_body = b""
        if json_body is not None:
            raw_body = json.dumps(json_body).encode("utf-8")
            merged.setdefault("content-type", "application/json")
        return asyncio.run(asgi_request(method, path, headers=merged, body=raw_body))

    def _seed_dataset_in_team(self, ds_id: str, team_id: str) -> str:
        _create_real_lerobot_dataset(self.datasets_dir, ds_id, (10, 12), TEST_FPS)
        scan_datasets(
            datasets_dir=self.datasets_dir,
            session=self.db,
            default_team_id=uuid.UUID(team_id),
        )
        return ds_id

    def test_personal_and_default_team_provisioning_on_register_and_dev_login(self) -> None:
        default_team = ensure_default_team(self.db)
        self.db.execute(delete(TeamMember).where(TeamMember.team_id == default_team.id))
        self.db.execute(delete(User).where(User.username_normalized == "dev"))
        self.db.flush()

        with patch.dict(os.environ, {"TICKLAB_DEFAULT_TEAM_AUTO_JOIN": "false"}):
            self.authenticate_test_user("Alice01")
            st_teams, _, body_teams = self.request("GET", "/api/teams")
            self.assertEqual(st_teams, 200)
            teams = json.loads(body_teams)
            personal = [t for t in teams if t["is_personal"]]
            default = [t for t in teams if t["is_default"]]
            self.assertEqual(len(personal), 1)
            self.assertEqual(personal[0]["my_role"], "owner")
            # Default auto-join is disabled by default so newly registered users start only on Personal
            self.assertEqual(len(default), 0)

            st_boot, _, body_boot = self.request("GET", "/api/workspace/bootstrap")
            self.assertEqual(st_boot, 200)
            boot = json.loads(body_boot)
            self.assertEqual(boot["selected_team_id"], personal[0]["id"])

            # Second user gets own Personal team only
            _, bob_headers = self.register_extra_user("Bob02")
            st_bob, _, body_bob = self._req_as(bob_headers, "GET", "/api/teams")
            self.assertEqual(st_bob, 200)
            bob_teams = json.loads(body_bob)
            self.assertEqual(len(bob_teams), 1)
            self.assertTrue(bob_teams[0]["is_personal"])
            self.assertNotEqual(bob_teams[0]["id"], personal[0]["id"])

            # Dev login also provisions only a Personal team by default
            reset_rate_limiters()
            st_dev, hdrs_dev, _ = self.request("POST", "/api/auth/dev-login")
            self.assertEqual(st_dev, 200)
            dev_cookie = {"cookie": hdrs_dev["set-cookie"].split(";", 1)[0]}
            st_dev_teams, _, body_dev_teams = self._req_as(dev_cookie, "GET", "/api/teams")
            self.assertEqual(st_dev_teams, 200)
            dev_teams = json.loads(body_dev_teams)
            self.assertEqual(len(dev_teams), 1)
            self.assertTrue(dev_teams[0]["is_personal"])
            self.assertEqual(dev_teams[0]["my_role"], "owner")

    def test_default_team_auto_join_opt_in_grants_viewer_only_and_starts_on_personal(self) -> None:
        default_team = ensure_default_team(self.db)
        ds_id = self._seed_dataset_in_team(
            f"default_ds_{uuid.uuid4().hex[:6]}", str(default_team.id)
        )

        with patch.dict(os.environ, {"TICKLAB_DEFAULT_TEAM_AUTO_JOIN": "true"}):
            _, user_headers = self.register_extra_user("OptInUser")

        teams = json.loads(self._req_as(user_headers, "GET", "/api/teams")[2])
        personal = next(t for t in teams if t["is_personal"])
        default = next(t for t in teams if t["is_default"])
        self.assertEqual(personal["my_role"], "owner")
        self.assertEqual(default["my_role"], "viewer")
        self.assertFalse(default["my_permissions"]["can_edit"])

        # Initial workspace bootstrap must still land on Personal even though Default has datasets
        boot = json.loads(self._req_as(user_headers, "GET", "/api/workspace/bootstrap")[2])
        self.assertEqual(boot["selected_team_id"], personal["id"])

        # Viewer in Default can view episodes but cannot edit them
        eps = json.loads(
            self._req_as(user_headers, "GET", f"/api/datasets/{ds_id}/episodes")[2]
        )
        self.assertEqual(
            self._req_as(
                user_headers,
                "PATCH",
                f"/api/episodes/{eps[0]['id']}/task",
                json_body={"task_text": "blocked"},
            )[0],
            403,
        )

    def test_explicit_initial_owner_env_and_cli_assignment(self) -> None:
        default_team = ensure_default_team(self.db)
        self.db.execute(delete(TeamMember).where(TeamMember.team_id == default_team.id))
        self.db.flush()
        # First-come user NOT matching TICKLAB_INITIAL_OWNER_USERNAME does NOT become Default owner
        with patch.dict(
            os.environ,
            {
                "TICKLAB_INITIAL_OWNER_USERNAME": "DesignatedAdmin",
                "TICKLAB_DEFAULT_TEAM_AUTO_JOIN": "false",
            },
        ):
            _, other_headers = self.register_extra_user("FirstArriver")
            other_teams = json.loads(self._req_as(other_headers, "GET", "/api/teams")[2])
            self.assertFalse(any(t["is_default"] for t in other_teams))

            # Matching user (case-insensitive) becomes Default owner
            admin_id, admin_headers = self.register_extra_user("designatedadmin")
            admin_teams = json.loads(self._req_as(admin_headers, "GET", "/api/teams")[2])
            admin_default = next(t for t in admin_teams if t["is_default"])
            self.assertEqual(admin_default["my_role"], "owner")

        # Register another user and reassign Default owner via CLI helper
        second_id, second_headers = self.register_extra_user("NextOwner")
        with (
            patch("ticklab_server.team_cli.init_db"),
            patch("ticklab_server.team_cli.get_session") as mock_get_session,
        ):
            mock_get_session.return_value.__enter__.return_value = self.db
            mock_get_session.return_value.__exit__.return_value = False
            exit_code = team_cli_main(["set-default-owner", "NextOwner"])
            self.assertEqual(exit_code, 0)
            bad_exit = team_cli_main(["set-default-owner", "MissingUser99"])
            self.assertEqual(bad_exit, 1)

        second_teams = json.loads(self._req_as(second_headers, "GET", "/api/teams")[2])
        second_default = next(t for t in second_teams if t["is_default"])
        self.assertEqual(second_default["my_role"], "owner")
        # Previous owner was demoted to admin
        prev_member = self.db.get(TeamMember, (default_team.id, uuid.UUID(admin_id)))
        self.assertIsNotNone(prev_member)
        assert prev_member is not None
        self.assertEqual(prev_member.role, "admin")
        del second_id

    def test_team_crud_and_system_team_guards(self) -> None:
        self.authenticate_test_user("OwnerUser")
        self.assign_default_team_owner()
        teams = json.loads(self.request("GET", "/api/teams")[2])
        personal_id = next(t["id"] for t in teams if t["is_personal"])
        default_id = next(t["id"] for t in teams if t["is_default"])

        # System teams cannot be renamed or deleted
        self.assertEqual(
            self.request("PATCH", f"/api/teams/{personal_id}", json_body={"name": "Nope"})[0],
            400,
        )
        self.assertEqual(self.request("DELETE", f"/api/teams/{personal_id}")[0], 400)
        self.assertEqual(self.request("DELETE", f"/api/teams/{default_id}")[0], 400)

        # Create, rename, block delete when dataset exists, allow delete when empty
        st_create, _, body_create = self.request(
            "POST", "/api/teams", json_body={"name": "Lab Alpha"}
        )
        self.assertEqual(st_create, 201)
        team_id = json.loads(body_create)["id"]

        st_rename, _, body_rename = self.request(
            "PATCH", f"/api/teams/{team_id}", json_body={"name": "Lab Beta"}
        )
        self.assertEqual(st_rename, 200)
        self.assertEqual(json.loads(body_rename)["name"], "Lab Beta")

        ds_id = self._seed_dataset_in_team(f"team_ds_{uuid.uuid4().hex[:6]}", team_id)
        st_del_nonempty, _, _ = self.request("DELETE", f"/api/teams/{team_id}")
        self.assertEqual(st_del_nonempty, 409)

        # Delete dataset first, then team deletion succeeds
        st_del_ds, _, _ = self.request("DELETE", f"/api/datasets/{ds_id}")
        self.assertEqual(st_del_ds, 200)
        st_del_empty, _, _ = self.request("DELETE", f"/api/teams/{team_id}")
        self.assertEqual(st_del_empty, 200)
        self.assertEqual(self.request("GET", f"/api/teams/{team_id}")[0], 404)

    def test_member_management_custom_permissions_and_ownership_transfer(self) -> None:
        alice_headers = self.authenticate_test_user("AliceOwner")
        bob_id, bob_headers = self.register_extra_user("BobMember")
        carol_id, carol_headers = self.register_extra_user("CarolViewer")

        team_id = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "Robotics"})[2]
        )["id"]

        # Unknown user -> 404
        self.assertEqual(
            self._req_as(
                alice_headers,
                "POST",
                f"/api/teams/{team_id}/members",
                json_body={"username": "NoSuchUser99", "role": "viewer"},
            )[0],
            404,
        )

        # Add Bob as admin (case-insensitive username)
        st_add_bob, _, _ = self._req_as(
            alice_headers,
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "bobmember", "role": "admin"},
        )
        self.assertEqual(st_add_bob, 201)

        # Duplicate add -> 409
        self.assertEqual(
            self._req_as(
                alice_headers,
                "POST",
                f"/api/teams/{team_id}/members",
                json_body={"username": "BobMember", "role": "editor"},
            )[0],
            409,
        )

        # Add Carol as viewer + can_export=True override
        st_add_carol, _, body_carol = self._req_as(
            bob_headers,
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={
                "username": "CarolViewer",
                "role": "viewer",
                "custom_permissions": {"can_export": True},
            },
        )
        self.assertEqual(st_add_carol, 201)
        carol_data = json.loads(body_carol)
        self.assertTrue(carol_data["effective_permissions"]["can_export"])
        self.assertFalse(carol_data["effective_permissions"]["can_edit"])

        # Non-owner (admin Bob) cannot modify owner Alice or delete team
        alice_teams = json.loads(self._req_as(alice_headers, "GET", "/api/teams")[2])
        owner_id = json.loads(self._req_as(alice_headers, "GET", "/api/auth/me")[2])["user"]["id"]
        self.assertEqual(
            self._req_as(
                bob_headers,
                "PATCH",
                f"/api/teams/{team_id}/members/{owner_id}",
                json_body={"role": "viewer"},
            )[0],
            403,
        )
        self.assertEqual(self._req_as(bob_headers, "DELETE", f"/api/teams/{team_id}")[0], 403)
        del alice_teams

        # Custom role with only can_edit=True & can_export=False
        st_custom, _, body_custom = self._req_as(
            alice_headers,
            "PATCH",
            f"/api/teams/{team_id}/members/{carol_id}",
            json_body={"role": "custom", "custom_permissions": {"can_edit": True}},
        )
        self.assertEqual(st_custom, 200)
        custom_perms = json.loads(body_custom)["effective_permissions"]
        self.assertTrue(custom_perms["can_edit"])
        self.assertFalse(custom_perms["can_export"])

        # Privilege escalation guard: editor/custom with can_manage_members cannot grant can_export if they don't have it
        self._req_as(
            alice_headers,
            "PATCH",
            f"/api/teams/{team_id}/members/{carol_id}",
            json_body={
                "role": "custom",
                "custom_permissions": {"can_manage_members": True},
            },
        )
        dave_id, _ = self.register_extra_user("DaveEscalation")
        st_esc, _, _ = self._req_as(
            carol_headers,
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={
                "username": "DaveEscalation",
                "role": "custom",
                "custom_permissions": {"can_export": True},
            },
        )
        self.assertEqual(st_esc, 403)
        del dave_id

        # Ownership transfer: Alice -> Bob
        st_transfer, _, body_transfer = self._req_as(
            alice_headers,
            "POST",
            f"/api/teams/{team_id}/transfer-ownership",
            json_body={"target_user_id": bob_id},
        )
        self.assertEqual(st_transfer, 200)
        members = {m["user_id"]: m for m in json.loads(body_transfer)["members"]}
        self.assertEqual(members[bob_id]["role"], "owner")
        self.assertEqual(members[owner_id]["role"], "admin")

        # Carol leaves voluntarily
        st_leave, _, _ = self._req_as(
            carol_headers, "DELETE", f"/api/teams/{team_id}/members/{carol_id}"
        )
        self.assertEqual(st_leave, 200)
        self.assertEqual(self._req_as(carol_headers, "GET", f"/api/teams/{team_id}")[0], 404)

    def test_strict_idor_isolation_and_rbac_enforcement(self) -> None:
        alice_headers = self.authenticate_test_user("AliceIso")
        _, outsider_headers = self.register_extra_user("OutsiderUser")
        viewer_id, viewer_headers = self.register_extra_user("ViewerUser")
        editor_id, editor_headers = self.register_extra_user("EditorUser")

        team_id = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "PrivateLab"})[2]
        )["id"]
        ds_id = self._seed_dataset_in_team(f"private_ds_{uuid.uuid4().hex[:6]}", team_id)

        self._req_as(
            alice_headers,
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "ViewerUser", "role": "viewer"},
        )
        self._req_as(
            alice_headers,
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "EditorUser", "role": "editor"},
        )

        # Fetch episode ID as owner Alice
        eps = json.loads(
            self._req_as(alice_headers, "GET", f"/api/datasets/{ds_id}/episodes")[2]
        )
        ep0_id = eps[0]["id"]
        ep1_id = eps[1]["id"]

        # Outsider gets 404 across every dataset/episode/media/export/SSE endpoint
        outsider_ds_list = json.loads(self._req_as(outsider_headers, "GET", "/api/datasets")[2])
        self.assertFalse(any(d["id"] == ds_id for d in outsider_ds_list))
        for method, path, body in (
            ("GET", f"/api/workspace/bootstrap?team_id={team_id}", None),
            ("GET", f"/api/datasets/{ds_id}/episodes", None),
            ("GET", f"/api/datasets/{ds_id}/episodes/page", None),
            ("GET", f"/api/datasets/{ds_id}/episodes/resolved", None),
            ("GET", f"/api/datasets/{ds_id}/history", None),
            ("GET", f"/api/datasets/{ds_id}/events?max_events=1", None),
            ("GET", f"/api/datasets/{ds_id}/sprites/observation.images.top/0", None),
            ("GET", f"/api/datasets/{ds_id}/telemetry/blocks/0", None),
            ("GET", f"/api/datasets/{ds_id}/videos/observation.images.top/0/0", None),
            ("GET", f"/api/datasets/{ds_id}/videos/observation.images.top/0/0/frame?t=0.0", None),
            ("GET", f"/api/datasets/{ds_id}/export", None),
            ("POST", f"/api/datasets/{ds_id}/export/jobs", {}),
            ("GET", f"/api/episodes/{ep0_id}", None),
            ("GET", f"/api/episodes/{ep0_id}/preview", None),
            ("GET", f"/api/episodes/{ep0_id}/telemetry", None),
            ("GET", f"/api/episodes/{ep0_id}/frame/observation.images.top", None),
            ("GET", f"/api/episodes/{ep0_id}/videos/observation.images.top", None),
            ("PATCH", f"/api/episodes/{ep0_id}/task", {"task_text": "hacked"}),
            ("DELETE", f"/api/datasets/{ds_id}", None),
        ):
            st, _, _ = self._req_as(outsider_headers, method, path, json_body=body)
            self.assertEqual(st, 404, f"Expected 404 for outsider on {method} {path}, got {st}")

        # Viewer: 200 on read/media/sprite/TLB1, 403 on edit/export/delete/move
        self.assertEqual(
            self._req_as(viewer_headers, "GET", f"/api/episodes/{ep0_id}")[0], 200
        )
        self.assertEqual(
            self._req_as(
                viewer_headers, "GET", f"/api/datasets/{ds_id}/sprites/observation.images.top/0"
            )[0],
            200,
        )
        self.assertEqual(
            self._req_as(viewer_headers, "GET", f"/api/datasets/{ds_id}/telemetry/blocks/0")[0],
            200,
        )
        self.assertEqual(
            self._req_as(
                viewer_headers,
                "GET",
                f"/api/datasets/{ds_id}/videos/observation.images.top/0/0/frame?t=0.0",
            )[0],
            200,
        )
        for method, path, body in (
            ("PATCH", f"/api/episodes/{ep0_id}/task", {"task_text": "nope"}),
            ("PATCH", f"/api/episodes/{ep0_id}/trim", {"start_frame": 0, "end_frame": 5}),
            ("POST", f"/api/episodes/{ep0_id}/split", {"split_at_frame": 3}),
            ("POST", f"/api/datasets/{ds_id}/episodes/merge", {"episode_ids": [ep0_id, ep1_id]}),
            ("POST", f"/api/datasets/{ds_id}/undo", None),
            ("GET", f"/api/datasets/{ds_id}/export", None),
            ("POST", f"/api/datasets/{ds_id}/export/jobs", {}),
            ("DELETE", f"/api/datasets/{ds_id}", None),
        ):
            st, _, _ = self._req_as(viewer_headers, method, path, json_body=body)
            self.assertEqual(st, 403, f"Expected 403 for viewer on {method} {path}, got {st}")

        # Viewer + can_export=True override can export, still cannot edit
        self._req_as(
            alice_headers,
            "PATCH",
            f"/api/teams/{team_id}/members/{viewer_id}",
            json_body={"role": "viewer", "custom_permissions": {"can_export": True}},
        )
        st_job, _, body_job = self._req_as(
            viewer_headers, "POST", f"/api/datasets/{ds_id}/export/jobs", json_body={}
        )
        self.assertEqual(st_job, 202)
        job_id = json.loads(body_job)["job_id"]
        # Editor (not creator and not admin) cannot inspect Viewer's export job -> 404
        self.assertEqual(
            self._req_as(editor_headers, "GET", f"/api/datasets/{ds_id}/export/jobs/{job_id}")[0],
            404,
        )
        # Admin/Owner Alice can inspect Viewer's export job -> 200
        self.assertEqual(
            self._req_as(alice_headers, "GET", f"/api/datasets/{ds_id}/export/jobs/{job_id}")[0],
            200,
        )
        self.assertEqual(
            self._req_as(
                viewer_headers, "PATCH", f"/api/episodes/{ep0_id}/task", json_body={"task_text": "x"}
            )[0],
            403,
        )

        # Editor can edit, cannot delete/move/manage members
        self.assertEqual(
            self._req_as(
                editor_headers,
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                json_body={"task_text": "editor updated"},
            )[0],
            200,
        )
        self.assertEqual(
            self._req_as(editor_headers, "DELETE", f"/api/datasets/{ds_id}")[0], 403
        )
        self.assertEqual(
            self._req_as(
                editor_headers,
                "POST",
                f"/api/teams/{team_id}/members",
                json_body={"username": "OutsiderUser", "role": "viewer"},
            )[0],
            403,
        )
        del editor_id

    def test_actor_id_bound_to_user_isolates_undo_stacks(self) -> None:
        alice_headers = self.authenticate_test_user("AliceActor")
        _, bob_headers = self.register_extra_user("BobActor")
        team_id = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "SharedActors"})[2]
        )["id"]
        self._req_as(
            alice_headers,
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "BobActor", "role": "editor"},
        )
        ds_id = self._seed_dataset_in_team(f"actor_ds_{uuid.uuid4().hex[:6]}", team_id)
        eps = json.loads(self._req_as(alice_headers, "GET", f"/api/datasets/{ds_id}/episodes")[2])
        ep0_id = eps[0]["id"]
        ep1_id = eps[1]["id"]

        same_tab_header = {"X-TickLab-Actor-Id": "shared-tab-1"}
        self.assertEqual(
            self._req_as(
                alice_headers,
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                headers=same_tab_header,
                json_body={"task_text": "alice task"},
            )[0],
            200,
        )
        self.assertEqual(
            self._req_as(
                bob_headers,
                "PATCH",
                f"/api/episodes/{ep1_id}/task",
                headers=same_tab_header,
                json_body={"task_text": "bob task"},
            )[0],
            200,
        )

        # Undo as Alice only reverts ep0, leaving Bob's ep1 intact
        st_undo, _, _ = self._req_as(
            alice_headers, "POST", f"/api/datasets/{ds_id}/undo", headers=same_tab_header
        )
        self.assertEqual(st_undo, 200)
        eps_after = json.loads(
            self._req_as(alice_headers, "GET", f"/api/datasets/{ds_id}/episodes")[2]
        )
        self.assertEqual(eps_after[1]["task_summary"], "bob task")

        # Verify EditOperation.actor_id rows have distinct user prefixes
        actor_ids = set(
            self.db.scalars(
                select(EditOperation.actor_id).where(EditOperation.dataset_id == ds_id)
            ).all()
        )
        self.assertEqual(len(actor_ids), 2)

    def test_move_dataset_delete_symlink_safety_and_scan_scoping(self) -> None:
        alice_headers = self.authenticate_test_user("AliceMove")
        _, bob_headers = self.register_extra_user("BobMove")

        team_a = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "TeamA"})[2]
        )["id"]
        team_b = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "TeamB"})[2]
        )["id"]
        bob_teams = json.loads(self._req_as(bob_headers, "GET", "/api/teams")[2])
        bob_personal = next(t["id"] for t in bob_teams if t["is_personal"])

        # Import local dataset via symlink into TeamA
        _create_real_lerobot_dataset(self.external_dir.parent, self.external_dir.name, (8,), TEST_FPS)
        ds_name = f"linked_ds_{uuid.uuid4().hex[:6]}"
        st_imp, _, body_imp = self._req_as(
            alice_headers,
            "POST",
            "/api/datasets/import-local",
            json_body={
                "source_path": str(self.external_dir),
                "mode": "link",
                "dataset_name": ds_name,
                "team_id": team_a,
            },
        )
        self.assertEqual(st_imp, 200)
        imp_payload = json.loads(body_imp)
        ds_id = imp_payload["dataset_id"]
        uuid.UUID(ds_id)
        self.assertEqual(imp_payload["dataset_name"], ds_name)
        self.assertEqual(imp_payload["team_id"], team_a)
        self.assertTrue((self.datasets_dir / team_a / ds_id).is_symlink())

        # Cannot move into a team where Alice is not a member
        self.assertEqual(
            self._req_as(
                alice_headers,
                "POST",
                f"/api/datasets/{ds_id}/move",
                json_body={"target_team_id": bob_personal},
            )[0],
            404,
        )

        # Move TeamA -> TeamB succeeds and relocates symlink to data/datasets/<team_b>/<ds_id>
        st_move, _, body_move = self._req_as(
            alice_headers,
            "POST",
            f"/api/datasets/{ds_id}/move",
            json_body={"target_team_id": team_b},
        )
        self.assertEqual(st_move, 200)
        move_payload = json.loads(body_move)
        self.assertEqual(move_payload["team_id"], team_b)
        self.assertEqual(move_payload["name"], ds_name)
        self.assertFalse((self.datasets_dir / team_a / ds_id).is_symlink())
        self.assertTrue((self.datasets_dir / team_b / ds_id).is_symlink())

        # Drop another dataset manually and scan with ?team_id=team_a:
        # new dataset goes to team_a, existing ds_id stays in team_b!
        manual_ds = f"manual_ds_{uuid.uuid4().hex[:6]}"
        _create_real_lerobot_dataset(self.datasets_dir, manual_ds, (6,), TEST_FPS)
        st_scan, _, body_scan = self._req_as(
            alice_headers, "POST", f"/api/scan?team_id={team_a}"
        )
        self.assertEqual(st_scan, 200)
        scan_payload = json.loads(body_scan)
        self.assertIn(manual_ds, scan_payload["dataset_ids"])
        self.assertIn(ds_id, scan_payload["dataset_ids"])
        self.assertEqual(
            str(self.db.get(Dataset, ds_id).team_id), team_b  # type: ignore[union-attr]
        )
        self.assertEqual(
            str(self.db.get(Dataset, manual_ds).team_id), team_a  # type: ignore[union-attr]
        )

        # Bob scanning Default should NOT leak Alice's private team_a / team_b dataset IDs
        st_bob_scan, _, body_bob_scan = self._req_as(bob_headers, "POST", "/api/scan")
        self.assertEqual(st_bob_scan, 200)
        bob_scan_ids = json.loads(body_bob_scan)["dataset_ids"]
        self.assertNotIn(ds_id, bob_scan_ids)
        self.assertNotIn(manual_ds, bob_scan_ids)

        # Delete symlinked dataset: unlinks symlink without deleting external source directory!
        st_del, _, body_del = self._req_as(alice_headers, "DELETE", f"/api/datasets/{ds_id}")
        self.assertEqual(st_del, 200)
        self.assertTrue(json.loads(body_del)["deleted_files"])
        self.assertFalse((self.datasets_dir / team_b / ds_id).exists())
        self.assertFalse((self.datasets_dir / team_b / ds_id).is_symlink())
        self.assertTrue((self.external_dir / "meta" / "info.json").is_file())

    def test_cross_team_same_dataset_name_isolation_and_no_409_leak(self) -> None:
        _, alice_headers = self.register_extra_user("IsoAlice")
        _, bob_headers = self.register_extra_user("IsoBob")
        default_team = ensure_default_team(self.db)
        alice_teams = json.loads(self._req_as(alice_headers, "GET", "/api/teams")[2])
        alice_personal = next(t["id"] for t in alice_teams if t["is_personal"])
        bob_teams = json.loads(self._req_as(bob_headers, "GET", "/api/teams")[2])
        bob_personal = next(t["id"] for t in bob_teams if t["is_personal"])

        # Create a shared team owned by Alice and make Alice owner of Default as well
        shared_team = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "SharedLab"})[2]
        )["id"]
        from ticklab_server.teams import assign_default_team_owner

        assign_default_team_owner(self.db, "IsoAlice")
        self.db.flush()

        _create_real_lerobot_dataset(self.external_dir.parent, self.external_dir.name, (6,), TEST_FPS)
        shared_name = "so101_same_task"

        # Personal, Shared team, Default team, AND another user's Personal team can all import
        # the exact same dataset name without 409 conflict or existence leak!
        imported_ids: dict[str, str] = {}
        for label, hdrs, tid in (
            ("alice_personal", alice_headers, alice_personal),
            ("shared_team", alice_headers, shared_team),
            ("default_team", alice_headers, str(default_team.id)),
            ("bob_personal", bob_headers, bob_personal),
        ):
            st, _, body = self._req_as(
                hdrs,
                "POST",
                "/api/datasets/import-local",
                json_body={
                    "source_path": str(self.external_dir),
                    "mode": "link",
                    "dataset_name": shared_name,
                    "team_id": tid,
                },
            )
            self.assertEqual(st, 200, f"Failed for {label}: {body!r}")
            payload = json.loads(body)
            ds_id = payload["dataset_id"]
            self.assertEqual(payload["dataset_name"], shared_name)
            self.assertEqual(payload["team_id"], tid)
            self.assertTrue((self.datasets_dir / tid / ds_id).is_symlink())
            imported_ids[label] = ds_id

        self.assertEqual(len(set(imported_ids.values())), 4)

        # Duplicate name within the SAME team still returns 409 Conflict
        st_same_dup, _, _ = self._req_as(
            alice_headers,
            "POST",
            "/api/datasets/import-local",
            json_body={
                "source_path": str(self.external_dir),
                "mode": "link",
                "dataset_name": shared_name,
                "team_id": shared_team,
            },
        )
        self.assertEqual(st_same_dup, 409)

        # Moving a dataset into a team that already has the same name returns 409 Conflict
        st_move_dup, _, _ = self._req_as(
            alice_headers,
            "POST",
            f"/api/datasets/{imported_ids['alice_personal']}/move",
            json_body={"target_team_id": shared_team},
        )
        self.assertEqual(st_move_dup, 409)

    def test_strict_boolean_permissions_json_rejects_string_coercion(self) -> None:
        from ticklab_server.authorization import resolve_member_permissions

        _, alice_headers = self.register_extra_user("PermAlice")
        bob_id, _ = self.register_extra_user("PermBob")
        team_id = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "StrictTeam"})[2]
        )["id"]

        # String "false" / "true" or integer 1 must be rejected at Pydantic boundary (422)
        for bad_val in ("false", "true", 1, 0):
            st_add, _, _ = self._req_as(
                alice_headers,
                "POST",
                f"/api/teams/{team_id}/members",
                json_body={
                    "username": "PermBob",
                    "role": "viewer",
                    "custom_permissions": {"can_edit": bad_val},
                },
            )
            self.assertEqual(st_add, 422, f"Expected 422 for add with can_edit={bad_val!r}")

        # Add cleanly as viewer, then attempt PATCH with string "false"
        self.assertEqual(
            self._req_as(
                alice_headers,
                "POST",
                f"/api/teams/{team_id}/members",
                json_body={"username": "PermBob", "role": "viewer"},
            )[0],
            201,
        )
        for bad_val in ("false", "true", 1):
            st_patch, _, _ = self._req_as(
                alice_headers,
                "PATCH",
                f"/api/teams/{team_id}/members/{bob_id}",
                json_body={"role": "custom", "custom_permissions": {"can_edit": bad_val}},
            )
            self.assertEqual(st_patch, 422, f"Expected 422 for patch with can_edit={bad_val!r}")

        # Read-side defense-in-depth: even if corrupted JSONB string exists in DB, it is ignored
        resolved = resolve_member_permissions("viewer", {"can_edit": "false"})  # type: ignore[dict-item]
        self.assertFalse(resolved.can_edit)

    def test_sse_stream_disconnects_immediately_after_member_removal(self) -> None:
        from ticklab_server.realtime import dataset_event_hub

        _, alice_headers = self.register_extra_user("SseAlice")
        bob_id, bob_headers = self.register_extra_user("SseBob")
        team_id = json.loads(
            self._req_as(alice_headers, "POST", "/api/teams", json_body={"name": "SseTeam"})[2]
        )["id"]
        self.assertEqual(
            self._req_as(
                alice_headers,
                "POST",
                f"/api/teams/{team_id}/members",
                json_body={"username": "SseBob", "role": "viewer"},
            )[0],
            201,
        )
        ds_id = self._seed_dataset_in_team(f"sse_ds_{uuid.uuid4().hex[:6]}", team_id)

        async def _run_sse_revocation() -> tuple[int, str]:
            stream_task = asyncio.create_task(
                asgi_request(
                    "GET",
                    f"/api/datasets/{ds_id}/events",
                    headers=bob_headers,
                )
            )
            for _ in range(50):
                if dataset_event_hub.subscriber_count(ds_id) >= 1:
                    break
                await asyncio.sleep(0.02)
            self.assertGreaterEqual(dataset_event_hub.subscriber_count(ds_id), 1)

            # Remove Bob from the team and trigger access-change fan-out (simulating post-commit notify)
            st_rm, _, _ = await asgi_request(
                "DELETE",
                f"/api/teams/{team_id}/members/{bob_id}",
                headers=alice_headers,
            )
            self.assertEqual(st_rm, 200)
            dataset_event_hub.publish_local(
                {
                    "type": "access_changed",
                    "team_id": team_id,
                    "user_id": bob_id,
                    "dataset_id": None,
                    "session_id": None,
                    "reason": "member_removed",
                }
            )
            # Also publish a subsequent mutation event to ensure Bob NEVER receives it
            dataset_event_hub.publish_local(
                {
                    "type": "dataset_mutated",
                    "dataset_id": ds_id,
                    "actor_id": "alice-actor",
                    "op_type": "task",
                    "action_label": "Update task",
                    "affected_episode_ids": [],
                    "requires_window_sync": True,
                }
            )
            status_code, _, body = await asyncio.wait_for(stream_task, timeout=5.0)
            return status_code, body.decode("utf-8")

        st_sse, sse_text = asyncio.run(_run_sse_revocation())
        self.assertEqual(st_sse, 200)
        self.assertIn("event: access_revoked", sse_text)
        self.assertNotIn("event: dataset_mutated", sse_text)
        self.assertEqual(dataset_event_hub.subscriber_count(ds_id), 0)


if __name__ == "__main__":
    unittest.main()
