"""PostgreSQL integration tests for team audit activity logging and querying."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from rovon_server.database import User
from rovon_server.export_jobs import export_job_manager
from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestTeamActivityAuditLog(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_activity_")
        self.datasets_dir = Path(self.tmp_dir.name) / "datasets"
        self.cache_dir = Path(self.tmp_dir.name) / "cache"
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
        json_body: object | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        merged = dict(cookie_headers)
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

    def test_dataset_move_and_delete_record_audit_logs_on_both_teams(self) -> None:
        self.authenticate_test_user("ActivityOwner")
        st_a, _, body_a = self.request("POST", "/api/teams", json_body={"name": "Alpha Lab"})
        self.assertEqual(st_a, 201)
        team_a = json.loads(body_a)

        st_b, _, body_b = self.request("POST", "/api/teams", json_body={"name": "Beta Lab"})
        self.assertEqual(st_b, 201)
        team_b = json.loads(body_b)

        ds_id = self._seed_dataset_in_team("ds_audit_move_01", team_a["id"])

        # Move dataset from Alpha Lab -> Beta Lab
        st_move, _, _ = self.request(
            "POST",
            f"/api/datasets/{ds_id}/move",
            json_body={"target_team_id": team_b["id"]},
        )
        self.assertEqual(st_move, 200)

        # Verify source team (Alpha Lab) recorded dataset.moved
        st_act_a, _, body_act_a = self.request("GET", f"/api/teams/{team_a['id']}/activity")
        self.assertEqual(st_act_a, 200)
        act_a = json.loads(body_act_a)
        self.assertEqual(act_a["team_id"], team_a["id"])
        self.assertEqual(act_a["total_count"], 1)
        self.assertFalse(act_a["has_more"])
        entry_a = act_a["items"][0]
        self.assertEqual(entry_a["category"], "dataset")
        self.assertEqual(entry_a["action"], "dataset.moved")
        self.assertEqual(entry_a["target_type"], "dataset")
        self.assertEqual(entry_a["target_id"], ds_id)
        self.assertEqual(entry_a["target_name"], ds_id)
        self.assertEqual(entry_a["actor"]["user_id"], self.authenticated_user_id)
        self.assertEqual(entry_a["actor"]["username"], self.authenticated_username)
        self.assertEqual(entry_a["details"]["source_team_id"], team_a["id"])
        self.assertEqual(entry_a["details"]["source_team_name"], "Alpha Lab")
        self.assertEqual(entry_a["details"]["target_team_id"], team_b["id"])
        self.assertEqual(entry_a["details"]["target_team_name"], "Beta Lab")

        # Verify target team (Beta Lab) also recorded dataset.moved
        st_act_b, _, body_act_b = self.request("GET", f"/api/teams/{team_b['id']}/activity")
        self.assertEqual(st_act_b, 200)
        act_b = json.loads(body_act_b)
        self.assertEqual(act_b["total_count"], 1)
        self.assertEqual(act_b["items"][0]["action"], "dataset.moved")
        self.assertEqual(act_b["items"][0]["details"]["source_team_id"], team_a["id"])
        self.assertEqual(act_b["items"][0]["details"]["target_team_id"], team_b["id"])

        # Delete dataset from Beta Lab with delete_files=true
        st_del, _, _ = self.request("DELETE", f"/api/datasets/{ds_id}?delete_files=true")
        self.assertEqual(st_del, 200)

        st_act_b2, _, body_act_b2 = self.request("GET", f"/api/teams/{team_b['id']}/activity")
        self.assertEqual(st_act_b2, 200)
        act_b2 = json.loads(body_act_b2)
        self.assertEqual(act_b2["total_count"], 2)
        # Newest first: dataset.deleted, then dataset.moved
        latest = act_b2["items"][0]
        self.assertEqual(latest["action"], "dataset.deleted")
        self.assertEqual(latest["target_id"], ds_id)
        self.assertEqual(latest["target_name"], ds_id)
        self.assertTrue(latest["details"]["deleted_files"])
        self.assertEqual(latest["details"]["total_episodes"], 2)

    def test_activity_filtering_pagination_permissions_and_actor_snapshot(self) -> None:
        self.authenticate_test_user("LeadUser")
        st_team, _, body_team = self.request("POST", "/api/teams", json_body={"name": "Gamma Team"})
        self.assertEqual(st_team, 201)
        team_id = json.loads(body_team)["id"]

        _, viewer_headers = self.register_extra_user("ViewerUser")
        _, outsider_headers = self.register_extra_user("OutsiderUser")

        st_add, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "ViewerUser", "role": "viewer"},
        )
        self.assertEqual(st_add, 201)

        # Create 3 datasets and delete them (2 with delete_files=false, 1 with delete_files=true)
        ds_ids = ["ds_alpha_100", "ds_beta_200", "ds_alpha_300"]
        for idx, ds_id in enumerate(ds_ids):
            self._seed_dataset_in_team(ds_id, team_id)
            delete_files = "true" if idx == 2 else "false"
            st_del, _, _ = self.request(
                "DELETE", f"/api/datasets/{ds_id}?delete_files={delete_files}"
            )
            self.assertEqual(st_del, 200)

        # Viewer (can_view) can read team activity (3 dataset deletions + 1 member.added)
        st_view, _, body_view = self._req_as(
            viewer_headers, "GET", f"/api/teams/{team_id}/activity?limit=2&offset=0"
        )
        self.assertEqual(st_view, 200)
        page1 = json.loads(body_view)
        self.assertEqual(page1["total_count"], 4)
        self.assertEqual(len(page1["items"]), 2)
        self.assertTrue(page1["has_more"])

        st_view2, _, body_view2 = self._req_as(
            viewer_headers, "GET", f"/api/teams/{team_id}/activity?limit=2&offset=2"
        )
        self.assertEqual(st_view2, 200)
        page2 = json.loads(body_view2)
        self.assertEqual(len(page2["items"]), 2)
        self.assertFalse(page2["has_more"])

        # Search query filters by target_name and escapes SQL wildcards
        st_q, _, body_q = self._req_as(
            viewer_headers, "GET", f"/api/teams/{team_id}/activity?q=alpha"
        )
        self.assertEqual(st_q, 200)
        q_res = json.loads(body_q)
        self.assertEqual(q_res["total_count"], 2)

        st_pct, _, body_pct = self._req_as(
            viewer_headers, "GET", f"/api/teams/{team_id}/activity?q=%25"
        )
        self.assertEqual(st_pct, 200)
        self.assertEqual(json.loads(body_pct)["total_count"], 0)

        # Category filter returns the member.added event for member category
        st_cat, _, body_cat = self._req_as(
            viewer_headers, "GET", f"/api/teams/{team_id}/activity?category=member"
        )
        self.assertEqual(st_cat, 200)
        cat_payload = json.loads(body_cat)
        self.assertEqual(cat_payload["total_count"], 1)
        self.assertEqual(cat_payload["items"][0]["action"], "member.added")

        # Invalid category returns 422
        st_bad_cat, _, _ = self._req_as(
            viewer_headers, "GET", f"/api/teams/{team_id}/activity?category=invalid"
        )
        self.assertEqual(st_bad_cat, 422)

        # Outsider cannot read team activity (404 prevents existence enumeration)
        st_out, _, _ = self._req_as(
            outsider_headers, "GET", f"/api/teams/{team_id}/activity"
        )
        self.assertEqual(st_out, 404)

        # Unauthenticated request returns 401
        st_unauth, _, _ = asyncio.run(
            asgi_request("GET", f"/api/teams/{team_id}/activity")
        )
        self.assertEqual(st_unauth, 401)

        # Delete actor user and verify snapshot remains intact
        lead_row = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert lead_row is not None
        lead_username = lead_row.username
        self.db.delete(lead_row)
        self.db.flush()

        st_after_del, _, body_after_del = self._req_as(
            viewer_headers, "GET", f"/api/teams/{team_id}/activity"
        )
        self.assertEqual(st_after_del, 200)
        after_items = json.loads(body_after_del)["items"]
        self.assertEqual(len(after_items), 4)
        self.assertIsNone(after_items[0]["actor"]["user_id"])
        self.assertEqual(after_items[0]["actor"]["username"], lead_username)


if __name__ == "__main__":
    unittest.main()
