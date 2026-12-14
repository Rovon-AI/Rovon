"""Unit and PostgreSQL integration tests for changing username and password."""

from __future__ import annotations

import asyncio
import json
import os
import unittest
from http.cookies import SimpleCookie
from unittest.mock import patch

from pydantic import ValidationError

from rovon_server.auth import (
    ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_USER,
    SESSION_COOKIE_NAME,
    reset_rate_limiters,
)
from rovon_server.models import ChangePasswordRequest, ChangeUsernameRequest

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request


def _extract_session_cookie(headers: dict[str, str]) -> tuple[str, dict[str, str]]:
    jar = SimpleCookie()
    jar.load(headers.get("set-cookie", ""))
    morsel = jar.get(SESSION_COOKIE_NAME)
    assert morsel is not None, f"Missing session cookie in headers: {headers}"
    return morsel.value, {"cookie": f"{SESSION_COOKIE_NAME}={morsel.value}"}


class AccountCredentialsUnitTests(unittest.TestCase):
    """Pure unit tests for ChangeUsernameRequest and ChangePasswordRequest validation."""

    def test_change_username_request_validation(self) -> None:
        valid = ChangeUsernameRequest(username="AliceNew01", current_password="any-raw-password!")
        self.assertEqual(valid.username, "AliceNew01")

        for bad_username in ["ab", "a" * 33, "alice_01", "alice-01", "alice 01", "太郎01"]:
            with self.subTest(bad_username=bad_username):
                with self.assertRaises(ValidationError):
                    ChangeUsernameRequest(username=bad_username, current_password="TestPass123")

        with self.assertRaises(ValidationError):
            ChangeUsernameRequest(username="Alice02", current_password="")

    def test_change_password_request_validation(self) -> None:
        valid = ChangePasswordRequest(current_password="OldPass1", new_password="NewPass123")
        self.assertEqual(valid.new_password, "NewPass123")

        for bad_password in ["abc1", "a" * 21, "NewPass!", "new_pass", "new pass", "ａｂｃ１２"]:
            with self.subTest(bad_password=bad_password):
                with self.assertRaises(ValidationError):
                    ChangePasswordRequest(current_password="OldPass1", new_password=bad_password)

        with self.assertRaises(ValidationError):
            ChangePasswordRequest(current_password="", new_password="NewPass123")


class AccountCredentialsIntegrationTests(PostgreSQLTransactionTestCase):
    """PostgreSQL integration tests for PATCH /api/auth/username and PUT /api/auth/password."""

    def setUp(self) -> None:
        super().setUp()
        reset_rate_limiters()
        self.env_patch = patch.dict(
            os.environ,
            {
                "ROVON_DEFAULT_TEAM_AUTO_JOIN": "false",
                "ROVON_DEV_AUTH_MODE": "true",
            },
        )
        self.env_patch.start()

    def tearDown(self) -> None:
        reset_rate_limiters()
        self.env_patch.stop()
        super().tearDown()

    def _req(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        json_body: object | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        merged = dict(headers or {})
        raw_body = b""
        if json_body is not None:
            raw_body = json.dumps(json_body).encode("utf-8")
            merged.setdefault("content-type", "application/json")
        return asyncio.run(asgi_request(method, path, headers=merged, body=raw_body))

    def test_requires_authentication_and_same_origin_csrf(self) -> None:
        st_user_401, _, _ = self._req(
            "PATCH",
            "/api/auth/username",
            json_body={"username": "NewName01", "current_password": "TestPass123"},
        )
        self.assertEqual(st_user_401, 401)

        st_pw_401, _, _ = self._req(
            "PUT",
            "/api/auth/password",
            json_body={"current_password": "TestPass123", "new_password": "NewPass123"},
        )
        self.assertEqual(st_pw_401, 401)

        alice_headers = self.authenticate_test_user("AliceCsrf")
        st_csrf_u, _, _ = self._req(
            "PATCH",
            "/api/auth/username",
            headers={**alice_headers, "sec-fetch-site": "cross-site", "origin": "https://evil.example"},
            json_body={"username": "AliceCsrf2", "current_password": "TestPass123"},
        )
        self.assertEqual(st_csrf_u, 403)

        st_csrf_p, _, _ = self._req(
            "PUT",
            "/api/auth/password",
            headers={**alice_headers, "sec-fetch-site": "cross-site", "origin": "https://evil.example"},
            json_body={"current_password": "TestPass123", "new_password": "NewPass123"},
        )
        self.assertEqual(st_csrf_p, 403)

    def test_change_username_guards_case_only_team_reflection_and_rate_limit(self) -> None:
        alice_headers = self.authenticate_test_user("AliceOne01", password="OldPass123")
        _, bob_headers = self.register_extra_user("BobTaken01", password="BobPass123")

        # Update display_name to confirm username change preserves independent display_name
        st_prof, _, _ = self._req(
            "PATCH",
            "/api/auth/profile",
            headers=alice_headers,
            json_body={"display_name": "Alice Robotics", "email": None, "show_email_to_team": False},
        )
        self.assertEqual(st_prof, 200)

        # Create a shared team and fetch its ID to verify roster reflects updated username
        st_team, _, body_team = self._req(
            "POST",
            "/api/teams",
            headers=alice_headers,
            json_body={"name": "Username Lab"},
        )
        self.assertEqual(st_team, 201)
        team_id = json.loads(body_team)["id"]

        # Exact unchanged username -> 400
        st_same, _, _ = self._req(
            "PATCH",
            "/api/auth/username",
            headers=alice_headers,
            json_body={"username": "AliceOne01", "current_password": "OldPass123"},
        )
        self.assertEqual(st_same, 400)

        # Reserved username -> 400
        st_res, _, _ = self._req(
            "PATCH",
            "/api/auth/username",
            headers=alice_headers,
            json_body={"username": "root", "current_password": "OldPass123"},
        )
        self.assertEqual(st_res, 400)

        # Case-insensitive collision with another user -> 409
        st_dup, _, _ = self._req(
            "PATCH",
            "/api/auth/username",
            headers=alice_headers,
            json_body={"username": "bobtaken01", "current_password": "OldPass123"},
        )
        self.assertEqual(st_dup, 409)

        # Wrong current password -> 403
        st_wrong_pw, _, _ = self._req(
            "PATCH",
            "/api/auth/username",
            headers=alice_headers,
            json_body={"username": "AliceNew02", "current_password": "WrongPassword1"},
        )
        self.assertEqual(st_wrong_pw, 403)

        # Success: rename to AliceNew02
        st_ok, hdrs_ok, body_ok = self._req(
            "PATCH",
            "/api/auth/username",
            headers=alice_headers,
            json_body={"username": "AliceNew02", "current_password": "OldPass123"},
        )
        self.assertEqual(st_ok, 200)
        self.assertEqual(hdrs_ok.get("cache-control"), "no-store")
        ok_session = json.loads(body_ok)
        self.assertEqual(ok_session["user"]["username"], "AliceNew02")
        self.assertEqual(ok_session["user"]["display_name"], "Alice Robotics")

        # Existing session stays valid and team roster reflects new username
        st_me, _, body_me = self._req("GET", "/api/auth/me", headers=alice_headers)
        self.assertEqual(st_me, 200)
        self.assertEqual(json.loads(body_me)["user"]["username"], "AliceNew02")

        st_detail, _, body_detail = self._req(
            "GET", f"/api/teams/{team_id}", headers=alice_headers
        )
        self.assertEqual(st_detail, 200)
        self.assertEqual(json.loads(body_detail)["members"][0]["username"], "AliceNew02")

        # Case-only change on own username succeeds (AliceNew02 -> alicenew02)
        reset_rate_limiters()
        st_case, _, body_case = self._req(
            "PATCH",
            "/api/auth/username",
            headers=alice_headers,
            json_body={"username": "alicenew02", "current_password": "OldPass123"},
        )
        self.assertEqual(st_case, 200)
        self.assertEqual(json.loads(body_case)["user"]["username"], "alicenew02")

        # Login succeeds with new username and fails with old username
        st_old_login, _, _ = self._req(
            "POST",
            "/api/auth/login",
            json_body={"username": "AliceOne01", "password": "OldPass123"},
        )
        self.assertEqual(st_old_login, 401)
        st_new_login, _, _ = self._req(
            "POST",
            "/api/auth/login",
            json_body={"username": "alicenew02", "password": "OldPass123"},
        )
        self.assertEqual(st_new_login, 200)

        # Dev account cannot change username -> 403
        st_dev, hdrs_dev, _ = self._req("POST", "/api/auth/dev-login")
        self.assertEqual(st_dev, 200)
        _, dev_headers = _extract_session_cookie(hdrs_dev)
        st_dev_403, _, _ = self._req(
            "PATCH",
            "/api/auth/username",
            headers=dev_headers,
            json_body={"username": "NotDev01", "current_password": "OldPass123"},
        )
        self.assertEqual(st_dev_403, 403)

        # Rate limit check on Bob after exhausting ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_USER
        reset_rate_limiters()
        for idx in range(ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_USER):
            st_try, _, _ = self._req(
                "PATCH",
                "/api/auth/username",
                headers=bob_headers,
                json_body={"username": f"BobRate{idx}", "current_password": "WrongPassword1"},
            )
            self.assertEqual(st_try, 403)
        st_429, hdrs_429, _ = self._req(
            "PATCH",
            "/api/auth/username",
            headers=bob_headers,
            json_body={"username": "BobRateOver", "current_password": "BobPass123"},
        )
        self.assertEqual(st_429, 429)
        self.assertIn("retry-after", hdrs_429)

    def test_change_password_rotates_session_revokes_siblings_and_guards_errors(self) -> None:
        self.authenticate_test_user("CarolPw01", password="OldPass123")

        # Create two independent browser sessions for Carol
        st_a, hdrs_a, _ = self._req(
            "POST",
            "/api/auth/login",
            json_body={"username": "CarolPw01", "password": "OldPass123"},
        )
        self.assertEqual(st_a, 200)
        token_a, cookie_a = _extract_session_cookie(hdrs_a)

        st_b, hdrs_b, _ = self._req(
            "POST",
            "/api/auth/login",
            json_body={"username": "CarolPw01", "password": "OldPass123"},
        )
        self.assertEqual(st_b, 200)
        _, cookie_b = _extract_session_cookie(hdrs_b)

        # Wrong current password -> 403, both sessions remain intact
        st_wrong, _, _ = self._req(
            "PUT",
            "/api/auth/password",
            headers=cookie_a,
            json_body={"current_password": "WrongPass1", "new_password": "NewPass123"},
        )
        self.assertEqual(st_wrong, 403)
        self.assertEqual(self._req("GET", "/api/auth/me", headers=cookie_b)[0], 200)

        # Same password -> 400
        st_same, _, _ = self._req(
            "PUT",
            "/api/auth/password",
            headers=cookie_a,
            json_body={"current_password": "OldPass123", "new_password": "OldPass123"},
        )
        self.assertEqual(st_same, 400)

        # Invalid new_password format -> 422
        st_invalid, _, _ = self._req(
            "PUT",
            "/api/auth/password",
            headers=cookie_a,
            json_body={"current_password": "OldPass123", "new_password": "bad!"},
        )
        self.assertEqual(st_invalid, 422)

        # Success on Browser A: rotates Browser A cookie and revokes Browser B + initial test session
        st_ok, hdrs_ok, body_ok = self._req(
            "PUT",
            "/api/auth/password",
            headers=cookie_a,
            json_body={"current_password": "OldPass123", "new_password": "NewPass456"},
        )
        self.assertEqual(st_ok, 200)
        self.assertEqual(hdrs_ok.get("cache-control"), "no-store")
        payload_ok = json.loads(body_ok)
        self.assertGreaterEqual(payload_ok["revoked_other_sessions"], 1)
        self.assertEqual(payload_ok["session"]["user"]["username"], "CarolPw01")

        rotated_token, rotated_cookie = _extract_session_cookie(hdrs_ok)
        self.assertNotEqual(rotated_token, token_a)

        # Rotated cookie works; old Browser A cookie and Browser B cookie are revoked (401)
        self.assertEqual(self._req("GET", "/api/auth/me", headers=rotated_cookie)[0], 200)
        self.assertEqual(self._req("GET", "/api/auth/me", headers=cookie_a)[0], 401)
        self.assertEqual(self._req("GET", "/api/auth/me", headers=cookie_b)[0], 401)

        # Old password fails login, new password succeeds
        self.assertEqual(
            self._req(
                "POST",
                "/api/auth/login",
                json_body={"username": "CarolPw01", "password": "OldPass123"},
            )[0],
            401,
        )
        self.assertEqual(
            self._req(
                "POST",
                "/api/auth/login",
                json_body={"username": "CarolPw01", "password": "NewPass456"},
            )[0],
            200,
        )

        # Dev account cannot change password -> 403
        st_dev, hdrs_dev, _ = self._req("POST", "/api/auth/dev-login")
        self.assertEqual(st_dev, 200)
        _, dev_headers = _extract_session_cookie(hdrs_dev)
        self.assertEqual(
            self._req(
                "PUT",
                "/api/auth/password",
                headers=dev_headers,
                json_body={"current_password": "OldPass123", "new_password": "NewPass456"},
            )[0],
            403,
        )

        # Rate limit check on rotated session
        reset_rate_limiters()
        for _ in range(ACCOUNT_CREDENTIAL_MAX_ATTEMPTS_PER_USER):
            st_try, _, _ = self._req(
                "PUT",
                "/api/auth/password",
                headers=rotated_cookie,
                json_body={"current_password": "WrongPass1", "new_password": "NewPass789"},
            )
            self.assertEqual(st_try, 403)
        st_429, hdrs_429, _ = self._req(
            "PUT",
            "/api/auth/password",
            headers=rotated_cookie,
            json_body={"current_password": "NewPass456", "new_password": "NewPass789"},
        )
        self.assertEqual(st_429, 429)
        self.assertIn("retry-after", hdrs_429)
