"""Unit and integration tests for TickLab authentication and security controls."""

from __future__ import annotations

from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import uuid

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select
from starlette.requests import Request

from ticklab_server.auth import (
    DELETE_ACCOUNT_MAX_ATTEMPTS_PER_USER,
    DEV_NON_LOGINABLE_HASH,
    SESSION_COOKIE_NAME,
    SlidingWindowRateLimiter,
    hash_password,
    hash_session_token,
    reset_rate_limiters,
    verify_password,
    verify_same_origin_request,
)
from ticklab_server.database import Dataset, Team, TeamMember, User, UserSession
from ticklab_server.models import (
    DeleteAccountRequest,
    LoginRequest,
    RegisterRequest,
    validate_password_format,
    validate_username_format,
)

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase


def _make_request(method: str, headers: dict[str, str] | None = None) -> Request:
    raw_headers = [
        (key.lower().encode("latin-1"), value.encode("latin-1"))
        for key, value in (headers or {}).items()
    ]
    return Request(
        {
            "type": "http",
            "method": method,
            "path": "/api/auth/login",
            "headers": raw_headers,
        }
    )


def _extract_session_cookie(headers: dict[str, str]) -> str | None:
    set_cookie = headers.get("set-cookie", "")
    if not set_cookie:
        return None
    jar = SimpleCookie()
    jar.load(set_cookie)
    morsel = jar.get(SESSION_COOKIE_NAME)
    if morsel is None:
        return None
    return morsel.value


class AuthUnitTests(unittest.TestCase):
    """Pure unit tests for input validation, hashing, rate limiting, and CSRF checks."""

    def test_password_policy_accepts_5_to_20_ascii_alphanumeric(self) -> None:
        self.assertEqual(validate_password_format("abc12"), "abc12")
        self.assertEqual(
            validate_password_format("A1b2C3d4E5f6G7h8I9j0"),
            "A1b2C3d4E5f6G7h8I9j0",
        )

        req = RegisterRequest(username="alice01", password="Password123")
        self.assertEqual(req.password, "Password123")
        login = LoginRequest(username="alice01", password="abc12")
        self.assertEqual(login.password, "abc12")

    def test_password_policy_rejects_symbols_spaces_lengths_and_unicode(self) -> None:
        invalid_passwords = [
            "ab12",       # 4 chars (too short)
            "A" * 21,     # 21 chars (too long)
            "abc!1",      # symbol !
            "pass_1",     # underscore
            "pass-1",     # hyphen
            "p@ss1",      # @ symbol
            "abc 1",      # space
            "ａｂｃ１２",  # full-width alphanumeric
            "あいうえお",  # Japanese
            "abc12\n",    # trailing newline
        ]
        for candidate in invalid_passwords:
            with self.subTest(candidate=candidate):
                with self.assertRaises(ValueError):
                    validate_password_format(candidate)
                with self.assertRaises(ValidationError):
                    RegisterRequest(username="alice01", password=candidate)
                with self.assertRaises(ValidationError):
                    LoginRequest(username="alice01", password=candidate)

    def test_username_policy_accepts_alphanumeric_only(self) -> None:
        self.assertEqual(validate_username_format("Alice01"), "Alice01")
        self.assertEqual(
            RegisterRequest(username="userName123", password="abc12").username,
            "userName123",
        )
        invalid_usernames = [
            "ab",          # too short
            "a" * 33,      # too long
            "user_name",   # underscore not allowed
            "user-name",   # hyphen not allowed
            "user name",   # space
            "user@host",   # symbol
            "ａｌｉｃｅ",   # full-width
            "太郎01",      # Japanese
            "abc\n",       # trailing newline
        ]
        for bad_username in invalid_usernames:
            with self.subTest(bad_username=bad_username):
                with self.assertRaises(ValueError):
                    validate_username_format(bad_username)
                with self.assertRaises(ValidationError):
                    RegisterRequest(username=bad_username, password="abc12")

    def test_scrypt_hash_and_verify(self) -> None:
        hashed = hash_password("Secret123")
        self.assertTrue(hashed.startswith("scrypt$16384$8$1$"))
        self.assertTrue(verify_password("Secret123", hashed))
        self.assertFalse(verify_password("Secret124", hashed))
        self.assertFalse(verify_password("Secret123", DEV_NON_LOGINABLE_HASH))
        self.assertFalse(verify_password("Secret123", "malformed$hash"))

    def test_sliding_window_rate_limiter(self) -> None:
        limiter = SlidingWindowRateLimiter()
        self.assertEqual(
            limiter.check_and_record("k", limit=2, window_seconds=60, now=10.0),
            (True, 0),
        )
        self.assertEqual(
            limiter.check_and_record("k", limit=2, window_seconds=60, now=20.0),
            (True, 0),
        )
        allowed, retry_after = limiter.check_and_record(
            "k", limit=2, window_seconds=60, now=30.0
        )
        self.assertFalse(allowed)
        self.assertEqual(retry_after, 40)
        self.assertEqual(
            limiter.check_and_record("k", limit=2, window_seconds=60, now=71.0),
            (True, 0),
        )

    def test_csrf_same_origin_check(self) -> None:
        verify_same_origin_request(
            _make_request("GET", {"sec-fetch-site": "cross-site"})
        )
        verify_same_origin_request(
            _make_request(
                "POST",
                {
                    "host": "localhost:3000",
                    "origin": "http://localhost:3000",
                    "sec-fetch-site": "same-origin",
                },
            )
        )
        with self.assertRaises(HTTPException) as ctx:
            verify_same_origin_request(
                _make_request(
                    "POST",
                    {
                        "host": "localhost:3000",
                        "origin": "https://evil.example",
                        "sec-fetch-site": "cross-site",
                    },
                )
            )
        self.assertEqual(ctx.exception.status_code, 403)

    def test_delete_account_request_validation(self) -> None:
        self.assertEqual(DeleteAccountRequest(password="Pass1234").password, "Pass1234")
        with self.assertRaises(ValidationError):
            DeleteAccountRequest(password="")
        with self.assertRaises(ValidationError):
            DeleteAccountRequest(password="a" * 129)


class AuthIntegrationTests(PostgreSQLTransactionTestCase):
    """Live PostgreSQL integration tests isolated in a rolled-back outer transaction."""

    def setUp(self) -> None:
        reset_rate_limiters()
        super().setUp()

    def tearDown(self) -> None:
        super().tearDown()
        reset_rate_limiters()

    def test_protected_endpoints_require_auth_and_session_lifecycle(self) -> None:
        # Unauthenticated dataset access is blocked
        status_code, _, _ = self.request("GET", "/api/datasets")
        self.assertEqual(status_code, 401)

        # Register new user (alphanumeric only)
        status_code, headers, body = self.request(
            "POST",
            "/api/auth/register",
            json_body={"username": "Alice01", "password": "Pass1234"},
        )
        self.assertEqual(status_code, 201)
        payload = json.loads(body.decode("utf-8"))
        self.assertEqual(payload["user"]["username"], "Alice01")
        self.assertEqual(payload["user"]["display_name"], "Alice01")
        self.assertEqual(payload["auth_mode"], "password")
        token = _extract_session_cookie(headers)
        self.assertIsNotNone(token)
        assert token is not None
        cookie_header = {"cookie": f"{SESSION_COOKIE_NAME}={token}"}
        session_row = self.db.scalar(
            select(UserSession).where(UserSession.token_hash == hash_session_token(token))
        )
        self.assertIsNotNone(session_row)
        assert session_row is not None
        self.assertIsNone(session_row.revoked_at)

        # Authenticated endpoints now succeed
        status_code, _, _ = self.request("GET", "/api/auth/me", headers=cookie_header)
        self.assertEqual(status_code, 200)
        status_code, _, _ = self.request("GET", "/api/datasets", headers=cookie_header)
        self.assertEqual(status_code, 200)

        # Case-insensitive duplicate username returns 409
        status_code, _, _ = self.request(
            "POST",
            "/api/auth/register",
            json_body={"username": "alice01", "password": "Pass1234"},
        )
        self.assertEqual(status_code, 409)

        # Reserved username is rejected
        status_code, _, _ = self.request(
            "POST",
            "/api/auth/register",
            json_body={"username": "dev", "password": "Pass1234"},
        )
        self.assertEqual(status_code, 400)

        # Logout revokes session
        status_code, _, _ = self.request(
            "POST", "/api/auth/logout", headers=cookie_header
        )
        self.assertEqual(status_code, 200)
        self.db.expire_all()
        revoked_row = self.db.scalar(
            select(UserSession).where(UserSession.token_hash == hash_session_token(token))
        )
        self.assertIsNotNone(revoked_row)
        assert revoked_row is not None
        self.assertIsNotNone(revoked_row.revoked_at)
        status_code, _, _ = self.request("GET", "/api/auth/me", headers=cookie_header)
        self.assertEqual(status_code, 401)
        status_code, _, _ = self.request("GET", "/api/datasets", headers=cookie_header)
        self.assertEqual(status_code, 401)

        # Wrong password fails with 401
        status_code, _, _ = self.request(
            "POST",
            "/api/auth/login",
            json_body={"username": "alice01", "password": "Wrong123"},
        )
        self.assertEqual(status_code, 401)

        # Correct password logs back in
        status_code, login_headers, _ = self.request(
            "POST",
            "/api/auth/login",
            json_body={"username": "alice01", "password": "Pass1234"},
        )
        self.assertEqual(status_code, 200)
        new_token = _extract_session_cookie(login_headers)
        self.assertIsNotNone(new_token)
        assert new_token is not None
        new_session_row = self.db.scalar(
            select(UserSession).where(UserSession.token_hash == hash_session_token(new_token))
        )
        self.assertIsNotNone(new_session_row)
        assert new_session_row is not None
        self.assertIsNone(new_session_row.revoked_at)
        status_code, _, _ = self.request(
            "GET",
            "/api/auth/me",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={new_token}"},
        )
        self.assertEqual(status_code, 200)

        # Logging in while holding an existing session cookie rotates and revokes the old session
        status_code, rotated_headers, _ = self.request(
            "POST",
            "/api/auth/login",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={new_token}"},
            json_body={"username": "alice01", "password": "Pass1234"},
        )
        self.assertEqual(status_code, 200)
        rotated_token = _extract_session_cookie(rotated_headers)
        self.assertIsNotNone(rotated_token)
        assert rotated_token is not None
        self.db.expire_all()
        old_session_after_rotate = self.db.scalar(
            select(UserSession).where(UserSession.token_hash == hash_session_token(new_token))
        )
        self.assertIsNotNone(old_session_after_rotate)
        assert old_session_after_rotate is not None
        self.assertIsNotNone(old_session_after_rotate.revoked_at)
        rotated_session_row = self.db.scalar(
            select(UserSession).where(UserSession.token_hash == hash_session_token(rotated_token))
        )
        self.assertIsNotNone(rotated_session_row)
        assert rotated_session_row is not None
        self.assertIsNone(rotated_session_row.revoked_at)

    def test_dev_mode_opt_in_and_password_login_isolation(self) -> None:
        # Unset environment variable must fail closed (404 Not Found).
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("TICKLAB_DEV_AUTH_MODE", None)
            status_code, _, body = self.request("GET", "/api/auth/config")
            self.assertEqual(status_code, 200)
            self.assertFalse(json.loads(body.decode("utf-8"))["dev_mode_enabled"])

            status_code, _, _ = self.request("POST", "/api/auth/dev-login")
            self.assertEqual(status_code, 404)

        with patch.dict(os.environ, {"TICKLAB_DEV_AUTH_MODE": "false"}):
            status_code, _, body = self.request("GET", "/api/auth/config")
            self.assertEqual(status_code, 200)
            self.assertFalse(json.loads(body.decode("utf-8"))["dev_mode_enabled"])

            status_code, _, _ = self.request("POST", "/api/auth/dev-login")
            self.assertEqual(status_code, 404)

        with patch.dict(os.environ, {"TICKLAB_DEV_AUTH_MODE": "true"}):
            status_code, _, body = self.request("GET", "/api/auth/config")
            self.assertEqual(status_code, 200)
            self.assertTrue(json.loads(body.decode("utf-8"))["dev_mode_enabled"])

            status_code, headers, body = self.request("POST", "/api/auth/dev-login")
            self.assertEqual(status_code, 200)
            dev_body = json.loads(body.decode("utf-8"))
            self.assertEqual(dev_body["auth_mode"], "dev")
            self.assertTrue(dev_body["user"]["is_dev_account"])
            dev_token = _extract_session_cookie(headers)
            self.assertIsNotNone(dev_token)
            assert dev_token is not None

            status_code, _, _ = self.request(
                "GET",
                "/api/auth/me",
                headers={"cookie": f"{SESSION_COOKIE_NAME}={dev_token}"},
            )
            self.assertEqual(status_code, 200)

            # Dev account cannot sign in via password endpoint
            status_code, _, _ = self.request(
                "POST",
                "/api/auth/login",
                json_body={"username": "dev", "password": "Pass1234"},
            )
            self.assertEqual(status_code, 401)

    def _register_user(self, username: str, password: str = "Pass1234") -> tuple[str, str]:
        status_code, headers, body = self.request(
            "POST",
            "/api/auth/register",
            json_body={"username": username, "password": password},
        )
        self.assertEqual(status_code, 201)
        token = _extract_session_cookie(headers)
        self.assertIsNotNone(token)
        assert token is not None
        user_id = json.loads(body.decode("utf-8"))["user"]["id"]
        return user_id, token

    def _insert_dummy_dataset(
        self,
        *,
        dataset_id: str,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        root_path: str,
    ) -> Dataset:
        ds = Dataset(
            id=dataset_id,
            name=dataset_id,
            team_id=team_id,
            created_by=created_by,
            root_path=root_path,
            codebase_version="v3.0",
            robot_type="so101",
            fps=30,
            total_episodes=1,
            total_frames=10,
            total_tasks=1,
            chunks_size=1000,
            data_path_template="data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
            video_path_template=None,
            cameras_json="[]",
            state_info_json=None,
            action_info_json=None,
            updated_at="2026-12-12T00:00:00Z",
        )
        self.db.add(ds)
        self.db.flush()
        return ds

    def test_delete_account_physical_deletion_cleanup_and_re_registration(self) -> None:
        owner_id_str, owner_token = self._register_user("SharedOwner01")
        alice_id_str, alice_token_1 = self._register_user("AliceDel01", "Pass1234")
        alice_uuid = uuid.UUID(alice_id_str)
        owner_uuid = uuid.UUID(owner_id_str)

        # Create a second active session for Alice
        status_code, login_headers, _ = self.request(
            "POST",
            "/api/auth/login",
            json_body={"username": "AliceDel01", "password": "Pass1234"},
        )
        self.assertEqual(status_code, 200)
        alice_token_2 = _extract_session_cookie(login_headers)
        self.assertIsNotNone(alice_token_2)
        assert alice_token_2 is not None

        # Create a shared team owned by SharedOwner01 and add Alice as editor
        status_code, _, team_body = self.request(
            "POST",
            "/api/teams",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={owner_token}"},
            json_body={"name": "SharedLab"},
        )
        self.assertEqual(status_code, 201)
        shared_team_id = uuid.UUID(json.loads(team_body.decode("utf-8"))["id"])
        status_code, _, _ = self.request(
            "POST",
            f"/api/teams/{shared_team_id}/members",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={owner_token}"},
            json_body={"username": "AliceDel01", "role": "editor"},
        )
        self.assertEqual(status_code, 201)

        personal_team = self.db.scalar(
            select(Team).where(Team.is_personal.is_(True), Team.created_by == alice_uuid)
        )
        self.assertIsNotNone(personal_team)
        assert personal_team is not None
        personal_team_id = personal_team.id

        with tempfile.TemporaryDirectory() as tmp_dir:
            tmp_root = Path(tmp_dir)
            datasets_dir = tmp_root / "datasets"
            cache_dir = tmp_root / "cache"
            external_target = tmp_root / "external_source_dataset"
            external_target.mkdir(parents=True, exist_ok=True)
            (external_target / "marker.txt").write_text("keep-me", encoding="utf-8")

            personal_dir = datasets_dir / str(personal_team_id)
            personal_dir.mkdir(parents=True, exist_ok=True)
            copied_ds_dir = personal_dir / "ds-copied"
            copied_ds_dir.mkdir(parents=True, exist_ok=True)
            (copied_ds_dir / "info.json").write_text("{}", encoding="utf-8")
            linked_ds_path = personal_dir / "ds-linked"
            linked_ds_path.symlink_to(external_target, target_is_directory=True)

            self._insert_dummy_dataset(
                dataset_id="ds-copied",
                team_id=personal_team_id,
                created_by=alice_uuid,
                root_path=f"{personal_team_id}/ds-copied",
            )
            self._insert_dummy_dataset(
                dataset_id="ds-linked",
                team_id=personal_team_id,
                created_by=alice_uuid,
                root_path=f"{personal_team_id}/ds-linked",
            )
            self._insert_dummy_dataset(
                dataset_id="ds-shared-by-alice",
                team_id=shared_team_id,
                created_by=alice_uuid,
                root_path=f"{shared_team_id}/ds-shared-by-alice",
            )

            with patch.dict(
                os.environ,
                {
                    "TICKLAB_DATASETS_DIR": str(datasets_dir),
                    "TICKLAB_CACHE_DIR": str(cache_dir),
                },
            ):
                status_code, headers, body = self.request(
                    "POST",
                    "/api/auth/delete-account",
                    headers={"cookie": f"{SESSION_COOKIE_NAME}={alice_token_2}"},
                    json_body={"password": "Pass1234"},
                )

            self.assertEqual(status_code, 200)
            resp_json = json.loads(body.decode("utf-8"))
            self.assertTrue(resp_json["ok"])
            self.assertEqual(resp_json["deleted_username"], "AliceDel01")
            self.assertEqual(resp_json["deleted_personal_datasets"], 2)
            self.assertEqual(_extract_session_cookie(headers), "")

            # Copied dataset & symlink removed, external target intact
            self.assertFalse(copied_ds_dir.exists())
            self.assertFalse(linked_ds_path.is_symlink())
            self.assertTrue((external_target / "marker.txt").exists())

        self.db.expire_all()
        # Physical deletion checks in PostgreSQL
        self.assertIsNone(self.db.get(User, alice_uuid))
        self.assertIsNone(self.db.get(Team, personal_team_id))
        self.assertEqual(
            self.db.scalars(select(UserSession).where(UserSession.user_id == alice_uuid)).all(),
            [],
        )
        self.assertEqual(
            self.db.scalars(select(TeamMember).where(TeamMember.user_id == alice_uuid)).all(),
            [],
        )
        self.assertIsNone(self.db.get(Dataset, "ds-copied"))
        self.assertIsNone(self.db.get(Dataset, "ds-linked"))

        # Shared dataset survives with created_by set to NULL
        shared_ds = self.db.get(Dataset, "ds-shared-by-alice")
        self.assertIsNotNone(shared_ds)
        assert shared_ds is not None
        self.assertIsNone(shared_ds.created_by)
        self.assertIsNotNone(self.db.get(User, owner_uuid))

        # Both old sessions are rejected and login fails
        for tok in (alice_token_1, alice_token_2):
            status_code, _, _ = self.request(
                "GET", "/api/auth/me", headers={"cookie": f"{SESSION_COOKIE_NAME}={tok}"}
            )
            self.assertEqual(status_code, 401)
        status_code, _, _ = self.request(
            "POST",
            "/api/auth/login",
            json_body={"username": "AliceDel01", "password": "Pass1234"},
        )
        self.assertEqual(status_code, 401)

        # Same username can be re-registered cleanly after physical deletion
        re_user_id, _ = self._register_user("AliceDel01", "NewPass99")
        self.assertNotEqual(re_user_id, alice_id_str)

    def test_delete_account_guards_wrong_password_csrf_owned_team_dev_and_rate_limit(self) -> None:
        # Unauthenticated request returns 401
        status_code, _, _ = self.request(
            "POST",
            "/api/auth/delete-account",
            json_body={"password": "Pass1234"},
        )
        self.assertEqual(status_code, 401)

        alice_id_str, alice_token = self._register_user("GuardUser01", "Pass1234")
        bob_id_str, _ = self._register_user("GuardPeer01", "Pass1234")
        alice_uuid = uuid.UUID(alice_id_str)

        # Cross-site CSRF check returns 403
        status_code, _, _ = self.request(
            "POST",
            "/api/auth/delete-account",
            headers={
                "cookie": f"{SESSION_COOKIE_NAME}={alice_token}",
                "origin": "https://evil.example",
                "sec-fetch-site": "cross-site",
            },
            json_body={"password": "Pass1234"},
        )
        self.assertEqual(status_code, 403)

        # Wrong password returns 403 and preserves user
        status_code, _, _ = self.request(
            "POST",
            "/api/auth/delete-account",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={alice_token}"},
            json_body={"password": "Wrong999"},
        )
        self.assertEqual(status_code, 403)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(User, alice_uuid))

        # Owned shared team blocks deletion with 409 until ownership is transferred
        status_code, _, team_body = self.request(
            "POST",
            "/api/teams",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={alice_token}"},
            json_body={"name": "OwnedTeam"},
        )
        self.assertEqual(status_code, 201)
        team_id = json.loads(team_body.decode("utf-8"))["id"]
        status_code, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={alice_token}"},
            json_body={"username": "GuardPeer01", "role": "admin"},
        )
        self.assertEqual(status_code, 201)

        status_code, _, _ = self.request(
            "POST",
            "/api/auth/delete-account",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={alice_token}"},
            json_body={"password": "Pass1234"},
        )
        self.assertEqual(status_code, 409)

        # Transfer ownership -> deletion now succeeds
        status_code, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/transfer-ownership",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={alice_token}"},
            json_body={"target_user_id": bob_id_str},
        )
        self.assertEqual(status_code, 200)

        status_code, _, _ = self.request(
            "POST",
            "/api/auth/delete-account",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={alice_token}"},
            json_body={"password": "Pass1234"},
        )
        self.assertEqual(status_code, 200)
        self.db.expire_all()
        self.assertIsNone(self.db.get(User, alice_uuid))

        # Dev account cannot be deleted
        with patch.dict(os.environ, {"TICKLAB_DEV_AUTH_MODE": "true"}):
            status_code, dev_headers, _ = self.request("POST", "/api/auth/dev-login")
            self.assertEqual(status_code, 200)
            dev_token = _extract_session_cookie(dev_headers)
            assert dev_token is not None
            status_code, _, _ = self.request(
                "POST",
                "/api/auth/delete-account",
                headers={"cookie": f"{SESSION_COOKIE_NAME}={dev_token}"},
                json_body={"password": "anything"},
            )
            self.assertEqual(status_code, 403)

        # Rate limit blocks repeated delete-account attempts
        _, rate_token = self._register_user("RateUser01", "Pass1234")
        for _ in range(DELETE_ACCOUNT_MAX_ATTEMPTS_PER_USER):
            status_code, _, _ = self.request(
                "POST",
                "/api/auth/delete-account",
                headers={"cookie": f"{SESSION_COOKIE_NAME}={rate_token}"},
                json_body={"password": "Wrong999"},
            )
            self.assertEqual(status_code, 403)
        status_code, rate_headers, _ = self.request(
            "POST",
            "/api/auth/delete-account",
            headers={"cookie": f"{SESSION_COOKIE_NAME}={rate_token}"},
            json_body={"password": "Pass1234"},
        )
        self.assertEqual(status_code, 429)
        self.assertIn("retry-after", {k.lower(): v for k, v in rate_headers.items()})


if __name__ == "__main__":
    unittest.main()
