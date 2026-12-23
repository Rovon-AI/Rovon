"""PostgreSQL integration tests for GET /api/teams/{team_id}/recent-edits."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import select

from rovon_server.database import CuratedEpisode
from rovon_server.export_jobs import export_job_manager
from rovon_server.scanner import scan_datasets

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from .test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request
    from test_curation_and_export import TEST_FPS, _create_real_lerobot_dataset


class TestTeamRecentEdits(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_pg_recent_edits_")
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

    def _seed_dataset_in_team(
        self,
        ds_id: str,
        team_id: str,
        lengths: tuple[int, ...] = (10, 12),
    ) -> str:
        _create_real_lerobot_dataset(self.datasets_dir, ds_id, lengths, TEST_FPS)
        scan_datasets(
            datasets_dir=self.datasets_dir,
            session=self.db,
            default_team_id=uuid.UUID(team_id),
        )
        return ds_id

    def test_recent_edits_auth_boundaries(self) -> None:
        self.authenticate_test_user("RecentOwner")
        st_team, _, body_team = self.request("POST", "/api/teams", json_body={"name": "Owned Team"})
        self.assertEqual(st_team, 201)
        team_id = json.loads(body_team)["id"]

        # Unauthenticated request must return 401
        st_unauth, _, _ = asyncio.run(asgi_request("GET", f"/api/teams/{team_id}/recent-edits"))
        self.assertEqual(st_unauth, 401)

        # Outsider user cannot read another team's recent edits (404 / no existence leak)
        _outsider_id, outsider_headers = self.register_extra_user("RecentOutsider")
        st_out, _, _ = asyncio.run(
            asgi_request("GET", f"/api/teams/{team_id}/recent-edits", headers=outsider_headers)
        )
        self.assertIn(st_out, (403, 404))

    def test_recent_edits_orders_newest_first_with_flags_and_limit(self) -> None:
        self.authenticate_test_user("EditOwner")
        owner_id = uuid.UUID(self.authenticated_user_id)
        st_team, _, body_team = self.request("POST", "/api/teams", json_body={"name": "Curation Lab"})
        self.assertEqual(st_team, 201)
        team_id = json.loads(body_team)["id"]

        ds_id = self._seed_dataset_in_team("ds_recent_01", team_id, lengths=(10, 12, 14))

        # Before any edit, recent-edits should be empty
        st_empty, _, body_empty = self.request("GET", f"/api/teams/{team_id}/recent-edits")
        self.assertEqual(st_empty, 200)
        self.assertEqual(json.loads(body_empty)["items"], [])

        rows = list(
            self.db.scalars(
                select(CuratedEpisode)
                .where(CuratedEpisode.dataset_id == ds_id)
                .order_by(CuratedEpisode.sort_key.asc(), CuratedEpisode.id.asc())
            ).all()
        )
        self.assertEqual(len(rows), 3)

        base_time = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
        # Mark ep 0 trimmed (oldest edit)
        rows[0].updated_by = owner_id
        rows[0].updated_at = base_time
        first_clip = dict(rows[0].clips[0])
        first_clip["end_frame"] = max(first_clip["start_frame"], first_clip["end_frame"] - 2)
        rows[0].clips = [first_clip]

        # Mark ep 2 deleted (newest edit)
        rows[2].updated_by = owner_id
        rows[2].updated_at = base_time + timedelta(minutes=10)
        rows[2].is_deleted = True

        # Leave ep 1 untouched (updated_by is None)
        self.db.flush()

        st_res, _, body_res = self.request("GET", f"/api/teams/{team_id}/recent-edits?limit=5")
        self.assertEqual(st_res, 200)
        payload = json.loads(body_res)
        self.assertEqual(payload["team_id"], team_id)
        items = payload["items"]
        self.assertEqual(len(items), 2)

        self.assertEqual(items[0]["episode_id"], str(rows[2].id))
        self.assertEqual(items[0]["episode_index"], 2)
        self.assertTrue(items[0]["is_deleted"])
        self.assertEqual(items[0]["updated_by_user"]["username"], self.authenticated_username)

        self.assertEqual(items[1]["episode_id"], str(rows[0].id))
        self.assertEqual(items[1]["episode_index"], 0)
        self.assertTrue(items[1]["is_trimmed"])
        self.assertFalse(items[1]["is_deleted"])

        # Respect limit parameter
        st_lim, _, body_lim = self.request("GET", f"/api/teams/{team_id}/recent-edits?limit=1")
        self.assertEqual(st_lim, 200)
        self.assertEqual(len(json.loads(body_lim)["items"]), 1)

        # Reject invalid limit parameter
        st_bad, _, _ = self.request("GET", f"/api/teams/{team_id}/recent-edits?limit=0")
        self.assertEqual(st_bad, 422)


if __name__ == "__main__":
    unittest.main()
