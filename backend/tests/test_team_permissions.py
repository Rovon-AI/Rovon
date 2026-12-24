"""PostgreSQL integration tests for team IDOR isolation, RBAC, dataset scoping, and SSE revocation."""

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

from rovon_server.database import Dataset, EditOperation
from rovon_server.export_jobs import export_job_manager
from rovon_server.scanner import scan_datasets
from rovon_server.teams import ensure_default_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestTeamPermissionsAndIsolation(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_team_perms_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.cache_dir = Path(self.tmp_dir.name) / "cache"
        self.external_dir = Path(self.tmp_dir.name) / "external_source"
        self.datasets_dir.mkdir(parents=True, exist_ok=True)
        self.cache_dir.mkdir(parents=True, exist_ok=True)

        self.env_patch = patch.dict(
            os.environ,
            {
                "ROVON_DATASETS_DIR": str(self.datasets_dir),
                "ROVON_CACHE_DIR": str(self.cache_dir),
                "ROVON_DEV_AUTH_MODE": "true",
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
            ("PATCH", f"/api/episodes/{ep0_id}/task", {"task_text": "hacked", "expected_version": 1}),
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
            ("PATCH", f"/api/episodes/{ep0_id}/task", {"task_text": "nope", "expected_version": 1}),
            ("PATCH", f"/api/episodes/{ep0_id}/trim", {"start_frame": 0, "end_frame": 5, "expected_version": 1}),
            ("POST", f"/api/episodes/{ep0_id}/split", {"split_at_frame": 3, "expected_version": 1}),
            (
                "POST",
                f"/api/datasets/{ds_id}/episodes/merge",
                {"episode_ids": [ep0_id, ep1_id], "expected_versions": {ep0_id: 1, ep1_id: 1}},
            ),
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
        with patch.object(export_job_manager, "_persist_to_db", False):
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
                viewer_headers,
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                json_body={"task_text": "x", "expected_version": 1},
            )[0],
            403,
        )

        # Editor can edit, cannot delete/move/manage members
        self.assertEqual(
            self._req_as(
                editor_headers,
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                json_body={"task_text": "editor updated", "expected_version": 1},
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

        same_tab_header = {"X-Rovon-Actor-Id": "shared-tab-1"}
        self.assertEqual(
            self._req_as(
                alice_headers,
                "PATCH",
                f"/api/episodes/{ep0_id}/task",
                headers=same_tab_header,
                json_body={"task_text": "alice task", "expected_version": 1},
            )[0],
            200,
        )
        self.assertEqual(
            self._req_as(
                bob_headers,
                "PATCH",
                f"/api/episodes/{ep1_id}/task",
                headers=same_tab_header,
                json_body={"task_text": "bob task", "expected_version": 1},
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
        from rovon_server.teams import assign_default_team_owner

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
        from rovon_server.authorization import resolve_member_permissions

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
        from rovon_server.realtime import dataset_event_hub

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
