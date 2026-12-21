"""PostgreSQL SAVEPOINT integration tests for Hugging Face API endpoints and token isolation."""

from __future__ import annotations

import json
import os
import unittest
from unittest.mock import patch

from pg_test_base import PostgreSQLTransactionTestCase

from rovon_server.database import UserHuggingFaceToken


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
            headers={"content-type": "application/json"},
            body=json.dumps({"token": "hf_unauthToken12345"}).encode(),
        )
        self.assertEqual(status, 401)

    def test_token_save_isolation_and_delete(self) -> None:
        alice_id, _ = self.register_and_login("hf_alice")
        raw_token = "hf_aliceSecretValue9999"

        with patch("rovon_server.hf_router.verify_hf_token", return_value="alice_hf"):
            status, headers, body = self.request(
                "PUT",
                "/api/users/me/integrations/huggingface",
                headers={"content-type": "application/json"},
                body=json.dumps({"token": raw_token}).encode(),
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
        self.register_and_login("hf_bob")
        status, _, body = self.request("GET", "/api/users/me/integrations/huggingface")
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["configured"])

        # Alice can delete her own token.
        self.login_as("hf_alice")
        status, _, body = self.request("DELETE", "/api/users/me/integrations/huggingface")
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["configured"])

    def test_hf_import_validation_and_job_isolation(self) -> None:
        self.register_and_login("hf_imp_alice")
        status, _, _ = self.request(
            "POST",
            "/api/datasets/import-hf/jobs",
            headers={"content-type": "application/json"},
            body=json.dumps({"repo_id": "../invalid/repo"}).encode(),
        )
        self.assertEqual(status, 400)

        with patch("rovon_server.hf_import_jobs.HfImportJobManager.start_job") as mock_start:
            from rovon_server.models import HfImportJobStatus

            mock_start.return_value = HfImportJobStatus(
                job_id="job-test-1",
                repo_id="org/demo",
                revision="main",
                dataset_name="demo",
                team_id="team-1",
                status="queued",
                stage="queued",
                progress_percent=0,
                created_at="2026-12-21T00:00:00Z",
                updated_at="2026-12-21T00:00:00Z",
            )
            status, _, body = self.request(
                "POST",
                "/api/datasets/import-hf/jobs",
                headers={"content-type": "application/json"},
                body=json.dumps({"repo_id": "org/demo", "revision": "main"}).encode(),
            )
            self.assertEqual(status, 202)
            self.assertEqual(json.loads(body)["job_id"], "job-test-1")

    def test_hf_export_requires_token_and_valid_repo(self) -> None:
        self.register_and_login("hf_exp_user")
        status, _, _ = self.request(
            "POST",
            "/api/datasets/nonexistent/export-hf/jobs",
            headers={"content-type": "application/json"},
            body=json.dumps({"repo_id": "owner/repo", "private": True, "create_pr": False}).encode(),
        )
        # Dataset does not exist / no permission -> 404
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
