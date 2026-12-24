"""PostgreSQL SAVEPOINT integration tests for Hugging Face API endpoints and token isolation."""

from __future__ import annotations

import json
import os
import unittest
import uuid
from unittest.mock import patch

from pg_test_base import PostgreSQLTransactionTestCase

from rovon_server.database import Dataset, Team, UserHuggingFaceToken
from rovon_server.models import HfImportJobStatus


class HfIntegrationApiTests(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self._env_patch = patch.dict(
            os.environ,
            {"ROVON_SECRET_KEY": "integration-test-hf-secret", "HF_TOKEN": ""},
        )
        self._env_patch.start()

    def tearDown(self) -> None:
        self._env_patch.stop()
        super().tearDown()

    def test_token_endpoints_require_auth(self) -> None:
        status, _, _ = self.request("GET", "/api/users/me/integrations/huggingface")
        self.assertEqual(status, 401)
        status, _, _ = self.request(
            "PUT",
            "/api/users/me/integrations/huggingface",
            json_body={"token": "hf_unauthToken12345"},
        )
        self.assertEqual(status, 401)

    def test_token_save_isolation_and_delete(self) -> None:
        self.authenticate_test_user("hfalice01")
        alice_id = uuid.UUID(self.authenticated_user_id)
        raw_token = "hf_aliceSecretValue9999"

        with patch("rovon_server.hf_router.verify_hf_token", return_value="alice_hf"):
            status, headers, body = self.request(
                "PUT",
                "/api/users/me/integrations/huggingface",
                json_body={"token": raw_token},
            )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("cache-control"), "no-store")
        data = json.loads(body)
        self.assertTrue(data["configured"])
        self.assertEqual(data["hf_username"], "alice_hf")
        self.assertEqual(data["token_hint"], "hf_...9999")
        self.assertNotIn(raw_token, body.decode("utf-8"))

        # Verify DB stores ciphertext rather than plaintext token.
        stored = self.db.get(UserHuggingFaceToken, alice_id)
        self.assertIsNotNone(stored)
        assert stored is not None
        self.assertTrue(stored.encrypted_token.startswith("v1:"))
        self.assertNotIn(raw_token, stored.encrypted_token)

        # Different user must not see Alice's token.
        _, bob_headers = self.register_extra_user("hfbob01")
        status, _, body = self.request(
            "GET",
            "/api/users/me/integrations/huggingface",
            headers=bob_headers,
        )
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["configured"])

        # Alice can delete her own token.
        status, _, body = self.request("DELETE", "/api/users/me/integrations/huggingface")
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["configured"])

    def test_hf_import_validation_duplicate_409_and_enqueue(self) -> None:
        self.authenticate_test_user("hfimp01")
        alice_id = uuid.UUID(self.authenticated_user_id)

        status, _, _ = self.request(
            "POST",
            "/api/datasets/import-hf/jobs",
            json_body={"repo_id": "../invalid/repo"},
        )
        self.assertEqual(status, 400)

        personal_team = (
            self.db.query(Team)
            .filter(Team.is_personal.is_(True), Team.created_by == alice_id)
            .one()
        )
        self.db.add(
            Dataset(
                id="existing-dup-id",
                name="demo",
                team_id=personal_team.id,
                created_by=alice_id,
                root_path="existing-dup-id",
                codebase_version="v3.0",
                fps=30,
                total_episodes=0,
                total_frames=0,
                total_tasks=0,
                chunks_size=1000,
                data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
                cameras_json="[]",
                updated_at="2026-12-21T00:00:00Z",
            )
        )
        self.db.flush()

        # Duplicate dataset name in same team returns 409 immediately before enqueue.
        status, _, _ = self.request(
            "POST",
            "/api/datasets/import-hf/jobs",
            json_body={"repo_id": "org/demo", "revision": "main"},
        )
        self.assertEqual(status, 409)

        with patch("rovon_server.hf_import_jobs.HfImportJobManager.start_job") as mock_start:
            mock_start.return_value = HfImportJobStatus(
                job_id="job-test-1",
                repo_id="org/demo",
                revision="main",
                dataset_name="demo_v2",
                team_id=str(personal_team.id),
                status="queued",
                stage="queued",
                progress_percent=0,
                created_at="2026-12-21T00:00:00Z",
                updated_at="2026-12-21T00:00:00Z",
            )
            status, _, body = self.request(
                "POST",
                "/api/datasets/import-hf/jobs",
                json_body={"repo_id": "org/demo", "revision": "main", "dataset_name": "demo_v2"},
            )
            self.assertEqual(status, 202)
            self.assertEqual(json.loads(body)["job_id"], "job-test-1")

    def test_hf_export_nonexistent_dataset_returns_404(self) -> None:
        self.authenticate_test_user("hfexp01")
        status, _, _ = self.request(
            "POST",
            "/api/datasets/nonexistent/export-hf/jobs",
            json_body={"repo_id": "owner/repo", "private": True, "create_pr": False},
        )
        self.assertEqual(status, 404)

    def test_cancel_export_job_auth_and_success(self) -> None:
        # Unauthenticated request returns 401
        status, _, _ = self.request("POST", "/api/datasets/ds-any/export/jobs/job-1/cancel")
        self.assertEqual(status, 401)

        self.authenticate_test_user("hfcan01")
        alice_id = uuid.UUID(self.authenticated_user_id)
        personal_team = (
            self.db.query(Team)
            .filter(Team.is_personal.is_(True), Team.created_by == alice_id)
            .one()
        )
        self.db.add(
            Dataset(
                id="ds-cancel-api",
                name="cancel_demo",
                team_id=personal_team.id,
                created_by=alice_id,
                root_path="ds-cancel-api",
                codebase_version="v3.0",
                fps=30,
                total_episodes=0,
                total_frames=0,
                total_tasks=0,
                chunks_size=1000,
                data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
                cameras_json="[]",
                updated_at="2026-12-21T00:00:00Z",
            )
        )
        self.db.flush()

        # Unknown job returns 404
        status, _, _ = self.request("POST", "/api/datasets/ds-cancel-api/export/jobs/missing/cancel")
        self.assertEqual(status, 404)

        from rovon_server.models import ExportJobStatus

        with patch("rovon_server.export_jobs.ExportJobManager.cancel_job") as mock_cancel:
            mock_cancel.return_value = ExportJobStatus(
                job_id="job-cancel-1",
                dataset_id="ds-cancel-api",
                target="huggingface",
                status="cancelled",
                stage="cancelled",
                progress_percent=10,
                created_at="2026-12-21T00:00:00Z",
                updated_at="2026-12-21T00:00:01Z",
            )
            status, _, body = self.request(
                "POST",
                "/api/datasets/ds-cancel-api/export/jobs/job-cancel-1/cancel",
            )
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["status"], "cancelled")

    def test_hf_export_repo_mode_existence_checks(self) -> None:
        self.authenticate_test_user("hfmode01")
        alice_id = uuid.UUID(self.authenticated_user_id)
        personal_team = (
            self.db.query(Team)
            .filter(Team.is_personal.is_(True), Team.created_by == alice_id)
            .one()
        )
        self.db.add(
            Dataset(
                id="ds-hf-mode",
                name="mode_demo",
                team_id=personal_team.id,
                created_by=alice_id,
                root_path="ds-hf-mode",
                codebase_version="v3.0",
                fps=30,
                total_episodes=0,
                total_frames=0,
                total_tasks=0,
                chunks_size=1000,
                data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
                cameras_json="[]",
                updated_at="2026-12-21T00:00:00Z",
            )
        )
        self.db.flush()

        # Existing mode with missing remote repo returns 404
        with patch("rovon_server.hf_router.check_hf_dataset_repo_exists", return_value=False):
            status, _, _ = self.request(
                "POST",
                "/api/datasets/ds-hf-mode/export-hf/jobs",
                json_body={
                    "repo_id": "owner/missing",
                    "repo_mode": "existing",
                    "private": True,
                    "create_pr": False,
                    "token": "hf_test_token_12345",
                },
            )
            self.assertEqual(status, 404)

        # New mode with existing remote repo and overwrite_existing=False returns 409 code
        with patch("rovon_server.hf_router.check_hf_dataset_repo_exists", return_value=True):
            status, _, body = self.request(
                "POST",
                "/api/datasets/ds-hf-mode/export-hf/jobs",
                json_body={
                    "repo_id": "owner/existing",
                    "repo_mode": "new",
                    "overwrite_existing": False,
                    "private": True,
                    "create_pr": False,
                    "token": "hf_test_token_12345",
                },
            )
            self.assertEqual(status, 409)
            self.assertEqual(json.loads(body)["detail"]["code"], "hf_repo_already_exists")


if __name__ == "__main__":
    unittest.main()
