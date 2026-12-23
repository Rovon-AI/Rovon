"""Pure unit tests for Hugging Face crypto (salt+HKDF+AES-GCM) and Hub client wrapper."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from rovon_server.hf_client import (
    HF_DELETE_PATTERNS_ON_PUSH,
    HfClientError,
    HfValidationInputError,
    build_dataset_card_markdown,
    preflight_check_hf_dataset,
    push_dataset_directory_to_hf,
    validate_hf_repo_id,
    validate_hf_revision,
)
from rovon_server.hf_crypto import (
    HfTokenDecryptError,
    decrypt_hf_token,
    encrypt_hf_token,
    mask_hf_token,
    sanitize_hf_error,
)


class HfCryptoTests(unittest.TestCase):
    def setUp(self) -> None:
        self._env_patch = patch.dict(os.environ, {"ROVON_SECRET_KEY": "unit-test-secret-key"})
        self._env_patch.start()

    def tearDown(self) -> None:
        self._env_patch.stop()

    def test_encrypt_decrypt_roundtrip_uses_unique_salt_per_record(self) -> None:
        token = "hf_superSecretToken123456"
        env_a = encrypt_hf_token(token, aad="user-1")
        env_b = encrypt_hf_token(token, aad="user-1")

        self.assertTrue(env_a.startswith("v1:"))
        self.assertNotEqual(env_a, env_b)
        self.assertNotIn(token, env_a)
        self.assertEqual(env_a.split(":")[1] != env_b.split(":")[1], True)
        self.assertEqual(decrypt_hf_token(env_a, aad="user-1"), token)
        self.assertEqual(decrypt_hf_token(env_b, aad="user-1"), token)

    def test_aad_binding_blocks_cross_user_ciphertext_swap(self) -> None:
        token = "hf_crossUserTest98765"
        envelope = encrypt_hf_token(token, aad="user-alice")
        with self.assertRaises(HfTokenDecryptError):
            decrypt_hf_token(envelope, aad="user-bob")

    def test_wrong_master_key_fails_decryption(self) -> None:
        token = "hf_keyRotationTest1234"
        envelope = encrypt_hf_token(token, aad="user-1")
        with patch.dict(os.environ, {"ROVON_SECRET_KEY": "different-secret-key"}):
            with self.assertRaises(HfTokenDecryptError):
                decrypt_hf_token(envelope, aad="user-1")

    def test_tampered_ciphertext_fails_authentication(self) -> None:
        envelope = encrypt_hf_token("hf_tamperTest123456", aad="user-1")
        parts = envelope.split(":")
        flipped = parts[3][:-2] + ("AA" if parts[3][-2:] != "AA" else "BB")
        tampered = ":".join([parts[0], parts[1], parts[2], flipped])
        with self.assertRaises(HfTokenDecryptError):
            decrypt_hf_token(tampered, aad="user-1")

    def test_mask_and_sanitize_redact_tokens(self) -> None:
        secret = "hf_AbCdEfGhIjKlMnOpQrSt1234"
        self.assertEqual(mask_hf_token(secret), "hf_...1234")
        self.assertEqual(mask_hf_token("short"), "***")
        msg = f"HTTP error with bearer {secret} and extra hf_AnotherLongToken99999"
        sanitized = sanitize_hf_error(msg, secret)
        self.assertNotIn(secret, sanitized)
        self.assertNotIn("hf_AnotherLongToken99999", sanitized)
        self.assertIn("[REDACTED]", sanitized)


class HfClientTests(unittest.TestCase):
    def test_validate_repo_id_and_revision(self) -> None:
        self.assertEqual(validate_hf_repo_id("lerobot/aloha_sim"), "lerobot/aloha_sim")
        self.assertEqual(validate_hf_repo_id("  org-1/my.ds_2  "), "org-1/my.ds_2")
        for bad in (
            "",
            "onlyone",
            "a/b/c",
            "https://huggingface.co/datasets/org/ds",
            "../evil/ds",
            "org/ds.git",
            "org/..",
            "/org/ds",
        ):
            with self.assertRaises(HfValidationInputError, msg=f"Should reject {bad!r}"):
                validate_hf_repo_id(bad)

        self.assertIsNone(validate_hf_revision(None))
        self.assertIsNone(validate_hf_revision("   "))
        self.assertEqual(validate_hf_revision("v3.0"), "v3.0")
        self.assertEqual(validate_hf_revision("feature/test-1"), "feature/test-1")
        for bad_rev in ("../main", "-flag", "main//branch", "main/"):
            with self.assertRaises(HfValidationInputError, msg=f"Should reject {bad_rev!r}"):
                validate_hf_revision(bad_rev)

    def test_preflight_accepts_v3_and_v21_and_rejects_v20(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            info_file = Path(tmp) / "info.json"
            info_file.write_text(json.dumps({"codebase_version": "v3.0", "fps": 30}), encoding="utf-8")
            with patch("rovon_server.hf_client.hf_hub_download", return_value=str(info_file)):
                info = preflight_check_hf_dataset("org/v3-ds", revision="main")
                self.assertEqual(info["codebase_version"], "v3.0")

            info_file.write_text(json.dumps({"codebase_version": "v2.1", "fps": 30}), encoding="utf-8")
            with patch("rovon_server.hf_client.hf_hub_download", return_value=str(info_file)):
                info_v21 = preflight_check_hf_dataset("org/v21-ds", revision="v2.1")
                self.assertEqual(info_v21["codebase_version"], "v2.1")

            info_file.write_text(json.dumps({"codebase_version": "v2.0", "fps": 30}), encoding="utf-8")
            with patch("rovon_server.hf_client.hf_hub_download", return_value=str(info_file)):
                with self.assertRaises(HfValidationInputError) as ctx:
                    preflight_check_hf_dataset("org/v20-ds")
                self.assertIn("v2.0", str(ctx.exception))
                self.assertIn("LeRobot v2.1 and v3.0+", str(ctx.exception))

    def test_build_dataset_card_markdown(self) -> None:
        card = build_dataset_card_markdown(
            repo_id="rovon/so101_curated",
            info={
                "codebase_version": "v3.0",
                "robot_type": "so101",
                "fps": 30,
                "features": {
                    "observation.images.top": {"dtype": "video"},
                    "observation.state": {"dtype": "float32"},
                },
            },
            total_episodes=12,
            total_frames=2400,
            total_tasks=3,
        )
        self.assertIn("task_categories:", card)
        self.assertIn("- LeRobot", card)
        self.assertIn("# rovon/so101_curated", card)
        self.assertIn("`observation.images.top`", card)
        self.assertIn("| Episodes | 12 |", card)

    def test_push_dataset_direct_and_pr_modes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ds_dir = Path(tmp)
            mock_api = MagicMock()
            mock_api.create_repo.return_value = "https://huggingface.co/datasets/org/curated"
            mock_commit = MagicMock()
            mock_commit.commit_url = "https://huggingface.co/datasets/org/curated/commit/abc123"
            mock_commit.pr_url = None
            mock_commit.oid = "abc123"
            mock_api.upload_folder.return_value = mock_commit
            before_tag_called = False

            def _mark_tagging() -> None:
                nonlocal before_tag_called
                before_tag_called = True

            with patch("rovon_server.hf_client.HfApi", return_value=mock_api):
                result = push_dataset_directory_to_hf(
                    dataset_dir=ds_dir,
                    repo_id="org/curated",
                    private=True,
                    create_pr=False,
                    commit_message="Sync curated dataset",
                    codebase_version="v3.0",
                    token="hf_writeToken12345",
                    on_before_tag=_mark_tagging,
                )

            # Existing mode must NOT call create_repo
            mock_api.create_repo.assert_not_called()
            mock_api.delete_repo.assert_not_called()
            _, upload_kwargs = mock_api.upload_folder.call_args
            self.assertEqual(upload_kwargs["delete_patterns"], HF_DELETE_PATTERNS_ON_PUSH)
            self.assertFalse(upload_kwargs["create_pr"])
            self.assertTrue(before_tag_called)
            mock_api.delete_tag.assert_called_once_with(
                repo_id="org/curated",
                tag="v3.0",
                repo_type="dataset",
                token="hf_writeToken12345",
            )
            mock_api.create_tag.assert_called_once_with(
                repo_id="org/curated",
                tag="v3.0",
                revision="abc123",
                repo_type="dataset",
                token="hf_writeToken12345",
                exist_ok=False,
            )
            self.assertEqual(result.commit_url, mock_commit.commit_url)
            self.assertIsNone(result.pr_url)

            # New mode with overwrite_existing=True deletes and recreates repo
            mock_api.reset_mock()
            mock_api.create_repo.return_value = "https://huggingface.co/datasets/org/curated"
            mock_api.upload_folder.return_value = mock_commit
            with patch("rovon_server.hf_client.HfApi", return_value=mock_api):
                push_dataset_directory_to_hf(
                    dataset_dir=ds_dir,
                    repo_id="org/curated",
                    repo_mode="new",
                    overwrite_existing=True,
                    private=False,
                    create_pr=False,
                    commit_message="Recreate",
                    codebase_version="v3.0",
                    token="hf_writeToken12345",
                )
            mock_api.delete_repo.assert_called_once_with(
                repo_id="org/curated",
                repo_type="dataset",
                token="hf_writeToken12345",
                missing_ok=True,
            )
            mock_api.create_repo.assert_called_once_with(
                repo_id="org/curated",
                token="hf_writeToken12345",
                private=False,
                repo_type="dataset",
                exist_ok=False,
            )

            # PR mode must skip tagging main branch
            mock_api.reset_mock()
            mock_pr_commit = MagicMock()
            mock_pr_commit.commit_url = "https://huggingface.co/datasets/org/curated/commit/def456"
            mock_pr_commit.pr_url = "https://huggingface.co/datasets/org/curated/discussions/1"
            mock_api.upload_folder.return_value = mock_pr_commit

            with patch("rovon_server.hf_client.HfApi", return_value=mock_api):
                pr_result = push_dataset_directory_to_hf(
                    dataset_dir=ds_dir,
                    repo_id="org/curated",
                    private=False,
                    create_pr=True,
                    commit_message=None,
                    codebase_version="v3.0",
                    token="hf_writeToken12345",
                )

            mock_api.delete_tag.assert_not_called()
            mock_api.create_tag.assert_not_called()
            self.assertEqual(pr_result.pr_url, mock_pr_commit.pr_url)

    def test_push_without_token_fails_clearly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(HfClientError):
                push_dataset_directory_to_hf(
                    dataset_dir=Path(tmp),
                    repo_id="org/curated",
                    private=True,
                    create_pr=False,
                    commit_message=None,
                    codebase_version="v3.0",
                    token=None,
                )


if __name__ == "__main__":
    unittest.main()
