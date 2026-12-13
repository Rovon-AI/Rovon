"""Unit and PostgreSQL integration tests for public profile settings, email privacy, and secure avatar delivery."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import unittest
import uuid
from http.cookies import SimpleCookie
from io import BytesIO
from unittest.mock import patch

from PIL import Image
from pydantic import ValidationError
from sqlalchemy import select

from rovon_server.auth import SESSION_COOKIE_NAME, reset_rate_limiters
from rovon_server.database import User, UserAvatar, init_db
from rovon_server.models import UpdateProfileRequest
from rovon_server.profile import (
    AVATAR_MAX_UPLOAD_BYTES,
    AvatarPayloadTooLargeError,
    ProfileValidationError,
    sanitize_and_encode_avatar,
)

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request


def _make_jpeg_with_exif_and_gps() -> bytes:
    """Create a valid JPEG containing EXIF orientation and GPS IFD tags."""
    img = Image.new("RGB", (400, 240), color=(34, 112, 184))
    exif = Image.Exif()
    # Tag 274 = Orientation (6 = Rotate 90 CW), Tag 271 = Make, Tag 34853 = GPSInfo IFD pointer
    exif[274] = 6
    exif[271] = "TestCamera"
    exif[34853] = {
        1: "N",
        2: (35.0, 41.0, 22.0),
        3: "E",
        4: (139.0, 41.0, 30.0),
    }
    buf = BytesIO()
    img.save(buf, format="JPEG", exif=exif.tobytes())
    return buf.getvalue()


def _make_png_bytes(width: int = 128, height: int = 128) -> bytes:
    img = Image.new("RGBA", (width, height), color=(20, 90, 160, 220))
    buf = BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _extract_cookie_header(headers: dict[str, str]) -> dict[str, str]:
    set_cookie = headers.get("set-cookie", "")
    jar = SimpleCookie()
    jar.load(set_cookie)
    morsel = jar.get(SESSION_COOKIE_NAME)
    assert morsel is not None, f"Missing session cookie in headers: {headers}"
    return {"cookie": f"{SESSION_COOKIE_NAME}={morsel.value}"}


def _build_multipart_file(
    field_name: str,
    filename: str,
    content_type: str,
    content: bytes,
) -> tuple[str, bytes]:
    boundary = f"----RovonTestBoundary{uuid.uuid4().hex}"
    part_header = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
        f"Content-Type: {content_type}\r\n\r\n"
    ).encode()
    part_footer = f"\r\n--{boundary}--\r\n".encode()
    return f"multipart/form-data; boundary={boundary}", part_header + content + part_footer


class ProfileSanitizationUnitTests(unittest.TestCase):
    """Pure unit tests for profile schema validation and EXIF-stripping avatar encoding."""

    def test_update_profile_request_normalizes_and_validates(self) -> None:
        req = UpdateProfileRequest(
            display_name="  Alice Robotics  ",
            email="Alice.Lab@Example.COM ",
            show_email_to_team=True,
        )
        self.assertEqual(req.display_name, "Alice Robotics")
        self.assertEqual(req.email, "alice.lab@example.com")
        self.assertTrue(req.show_email_to_team)

        cleared = UpdateProfileRequest(display_name="Alice", email="   ", show_email_to_team=False)
        self.assertIsNone(cleared.email)

        for bad in [
            {"display_name": "   ", "email": None, "show_email_to_team": False},
            {"display_name": "Bad\nName", "email": None, "show_email_to_team": False},
            {"display_name": "Ok", "email": "not-an-email", "show_email_to_team": False},
            {"display_name": "Ok", "email": "a..b@example.com", "show_email_to_team": False},
            {"display_name": "Ok", "email": "a b@example.com", "show_email_to_team": False},
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(ValidationError):
                    UpdateProfileRequest(**bad)

    def test_sanitize_and_encode_avatar_strips_exif_and_rejects_svg_or_oversize(self) -> None:
        jpeg_with_gps = _make_jpeg_with_exif_and_gps()
        webp_bytes, etag = sanitize_and_encode_avatar(jpeg_with_gps)
        self.assertEqual(len(etag), 64)

        with Image.open(BytesIO(webp_bytes)) as out_img:
            self.assertEqual(out_img.format, "WEBP")
            self.assertEqual(out_img.size, (256, 256))
            self.assertEqual(len(out_img.getexif()), 0)
            self.assertNotIn("exif", out_img.info)

        with self.assertRaises(ProfileValidationError):
            sanitize_and_encode_avatar(b'<svg xmlns="http://www.w3.org/2000/svg"></svg>')

        with self.assertRaises(ProfileValidationError):
            sanitize_and_encode_avatar(b"not-a-valid-image")

        with self.assertRaises(AvatarPayloadTooLargeError):
            sanitize_and_encode_avatar(b"x" * (AVATAR_MAX_UPLOAD_BYTES + 1))


class ProfileIntegrationTests(PostgreSQLTransactionTestCase):
    """Real PostgreSQL SAVEPOINT tests for public profile, email privacy, and avatar security."""

    def setUp(self) -> None:
        reset_rate_limiters()
        super().setUp()
        self.origin_headers = {"origin": "http://localhost:3000"}

    def tearDown(self) -> None:
        super().tearDown()
        reset_rate_limiters()

    def _register(
        self,
        username: str,
        password: str = "TestPass123",
        display_name: str | None = None,
    ) -> tuple[dict, dict[str, str]]:
        payload: dict[str, object] = {"username": username, "password": password}
        if display_name is not None:
            payload["display_name"] = display_name
        status_code, headers, body = self.request(
            "POST",
            "/api/auth/register",
            headers=self.origin_headers,
            json_body=payload,
        )
        self.assertEqual(status_code, 201, body.decode("utf-8"))
        return json.loads(body.decode("utf-8")), _extract_cookie_header(headers)

    def _upload_avatar(
        self,
        cookie_headers: dict[str, str],
        filename: str,
        content: bytes,
        content_type: str,
    ) -> tuple[int, dict[str, str], bytes]:
        multipart_ct, multipart_body = _build_multipart_file(
            "file",
            filename,
            content_type,
            content,
        )
        return asyncio.run(
            asgi_request(
                "PUT",
                "/api/auth/profile/avatar",
                headers={
                    **cookie_headers,
                    **self.origin_headers,
                    "content-type": multipart_ct,
                },
                body=multipart_body,
            )
        )

    def test_update_profile_display_name_email_privacy_and_duplicates(self) -> None:
        alice, alice_cookie = self._register("alice01", display_name="Alice")
        alice_id = alice["user"]["id"]

        # Initially email is None and show_email_to_team is False
        self.assertIsNone(alice["user"]["email"])
        self.assertFalse(alice["user"]["show_email_to_team"])
        self.assertIsNone(alice["user"]["avatar_url"])

        # Update display name + email while keeping show_email_to_team=False
        patch_status, _, patch_body = self.request(
            "PATCH",
            "/api/auth/profile",
            headers={**alice_cookie, **self.origin_headers},
            json_body={
                "display_name": "  Alice Updated  ",
                "email": "Alice.Team@Example.COM ",
                "show_email_to_team": False,
            },
        )
        self.assertEqual(patch_status, 200, patch_body.decode("utf-8"))
        updated = json.loads(patch_body.decode("utf-8"))["user"]
        self.assertEqual(updated["display_name"], "Alice Updated")
        self.assertEqual(updated["email"], "alice.team@example.com")
        self.assertFalse(updated["show_email_to_team"])

        # Create a shared team with Bob and verify Alice's email is NOT leaked while toggle is False
        _, bob_cookie = self._register("bob01", display_name="Bob")
        team_status, _, team_body = self.request(
            "POST",
            "/api/teams",
            headers={**alice_cookie, **self.origin_headers},
            json_body={"name": "Shared Lab"},
        )
        self.assertEqual(team_status, 201, team_body.decode("utf-8"))
        team_id = json.loads(team_body.decode("utf-8"))["id"]

        add_status, _, add_body = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            headers={**alice_cookie, **self.origin_headers},
            json_body={"username": "bob01", "role": "viewer"},
        )
        self.assertEqual(add_status, 201, add_body.decode("utf-8"))

        detail_status, _, detail_body = self.request(
            "GET",
            f"/api/teams/{team_id}",
            headers=bob_cookie,
        )
        self.assertEqual(detail_status, 200, detail_body.decode("utf-8"))
        alice_member_hidden = next(
            m for m in json.loads(detail_body.decode("utf-8"))["members"] if m["user_id"] == alice_id
        )
        self.assertEqual(alice_member_hidden["display_name"], "Alice Updated")
        self.assertIsNone(alice_member_hidden["email"])

        # Bob can also set the exact same email without 409 conflict (anti-enumeration)
        bob_dup_status, _, bob_dup_body = self.request(
            "PATCH",
            "/api/auth/profile",
            headers={**bob_cookie, **self.origin_headers},
            json_body={
                "display_name": "Bob",
                "email": "alice.team@example.com",
                "show_email_to_team": True,
            },
        )
        self.assertEqual(bob_dup_status, 200, bob_dup_body.decode("utf-8"))

        # Alice enables show_email_to_team=True -> Bob sees it in team detail
        enable_status, _, enable_body = self.request(
            "PATCH",
            "/api/auth/profile",
            headers={**alice_cookie, **self.origin_headers},
            json_body={
                "display_name": "Alice Updated",
                "email": "alice.team@example.com",
                "show_email_to_team": True,
            },
        )
        self.assertEqual(enable_status, 200, enable_body.decode("utf-8"))
        self.assertTrue(json.loads(enable_body.decode("utf-8"))["user"]["show_email_to_team"])

        vis_status, _, vis_body = self.request(
            "GET",
            f"/api/teams/{team_id}",
            headers=bob_cookie,
        )
        self.assertEqual(vis_status, 200, vis_body.decode("utf-8"))
        alice_member_visible = next(
            m for m in json.loads(vis_body.decode("utf-8"))["members"] if m["user_id"] == alice_id
        )
        self.assertEqual(alice_member_visible["email"], "alice.team@example.com")

        # Clearing email forces show_email_to_team back to False
        clear_status, _, clear_body = self.request(
            "PATCH",
            "/api/auth/profile",
            headers={**alice_cookie, **self.origin_headers},
            json_body={
                "display_name": "Alice Updated",
                "email": "   ",
                "show_email_to_team": True,
            },
        )
        self.assertEqual(clear_status, 200, clear_body.decode("utf-8"))
        clear_user = json.loads(clear_body.decode("utf-8"))["user"]
        self.assertIsNone(clear_user["email"])
        self.assertFalse(clear_user["show_email_to_team"])

    def test_profile_validation_and_dev_account_editable(self) -> None:
        _, user_cookie = self._register("valuser01")

        for bad_payload in [
            {"display_name": "   ", "email": None, "show_email_to_team": False},
            {"display_name": "Bad\x00Name", "email": None, "show_email_to_team": False},
            {"display_name": "Ok", "email": "not-an-email", "show_email_to_team": False},
            {"display_name": "Ok", "email": "a..b@example.com", "show_email_to_team": False},
        ]:
            status_code, _, body = self.request(
                "PATCH",
                "/api/auth/profile",
                headers={**user_cookie, **self.origin_headers},
                json_body=bad_payload,
            )
            self.assertEqual(
                status_code,
                422,
                f"Expected 422 for {bad_payload}: {body.decode('utf-8')}",
            )

        # Dev account can also edit public profile when ROVON_DEV_AUTH_MODE=true
        with patch.dict(os.environ, {"ROVON_DEV_AUTH_MODE": "true"}):
            dev_status, dev_headers, dev_body = self.request(
                "POST",
                "/api/auth/dev-login",
                headers=self.origin_headers,
            )
            self.assertEqual(dev_status, 200, dev_body.decode("utf-8"))
            dev_cookie = _extract_cookie_header(dev_headers)

            dev_patch_status, _, dev_patch_body = self.request(
                "PATCH",
                "/api/auth/profile",
                headers={**dev_cookie, **self.origin_headers},
                json_body={
                    "display_name": "Local Dev",
                    "email": "dev@example.com",
                    "show_email_to_team": False,
                },
            )
            self.assertEqual(dev_patch_status, 200, dev_patch_body.decode("utf-8"))
            dev_user = json.loads(dev_patch_body.decode("utf-8"))["user"]
            self.assertEqual(dev_user["display_name"], "Local Dev")
            self.assertEqual(dev_user["email"], "dev@example.com")

    def test_avatar_upload_strips_exif_and_enforces_team_scoped_access(self) -> None:
        with patch.dict(os.environ, {"ROVON_DEFAULT_TEAM_AUTO_JOIN": "false"}):
            self._run_avatar_upload_and_team_scope_assertions()

    def _run_avatar_upload_and_team_scope_assertions(self) -> None:
        alice, alice_cookie = self._register("alice02", display_name="Alice")
        alice_id = alice["user"]["id"]

        # Upload JPEG with EXIF orientation & GPS tags
        jpeg_with_gps = _make_jpeg_with_exif_and_gps()
        up_status, _, up_body = self._upload_avatar(
            alice_cookie,
            "photo.jpg",
            jpeg_with_gps,
            "image/jpeg",
        )
        self.assertEqual(up_status, 200, up_body.decode("utf-8"))
        avatar_url = json.loads(up_body.decode("utf-8"))["user"]["avatar_url"]
        self.assertIsNotNone(avatar_url)
        assert isinstance(avatar_url, str)
        self.assertTrue(avatar_url.startswith(f"/api/users/{alice_id}/avatar?v="))

        # Owner can fetch sanitized 256x256 WebP with security headers & zero EXIF
        self_status, self_headers, self_body = self.request(
            "GET",
            avatar_url,
            headers=alice_cookie,
        )
        self.assertEqual(self_status, 200)
        self.assertEqual(self_headers["content-type"], "image/webp")
        self.assertEqual(self_headers["cache-control"], "private, no-cache")
        vary_tokens = {token.strip() for token in self_headers["vary"].split(",")}
        self.assertIn("Cookie", vary_tokens)
        self.assertEqual(self_headers["x-content-type-options"], "nosniff")
        self.assertIn("default-src 'none'", self_headers["content-security-policy"])
        etag = self_headers["etag"]

        # Conditional ETag revalidation returns 304
        not_mod_status, _, _ = self.request(
            "GET",
            avatar_url,
            headers={**alice_cookie, "if-none-match": etag},
        )
        self.assertEqual(not_mod_status, 304)

        with Image.open(BytesIO(self_body)) as served_img:
            self.assertEqual(served_img.format, "WEBP")
            self.assertEqual(served_img.size, (256, 256))
            self.assertEqual(len(served_img.getexif()), 0)
            self.assertNotIn("exif", served_img.info)

        # Create shared team with Bob, plus an outsider Charlie
        team_status, _, team_body = self.request(
            "POST",
            "/api/teams",
            headers={**alice_cookie, **self.origin_headers},
            json_body={"name": "Avatar Lab"},
        )
        self.assertEqual(team_status, 201, team_body.decode("utf-8"))
        team_id = json.loads(team_body.decode("utf-8"))["id"]

        _, bob_cookie = self._register("bob02")
        _, charlie_cookie = self._register("charlie02")

        add_status, _, add_body = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            headers={**alice_cookie, **self.origin_headers},
            json_body={"username": "bob02", "role": "viewer"},
        )
        self.assertEqual(add_status, 201, add_body.decode("utf-8"))

        # Shared teammate Bob can fetch Alice's avatar
        bob_status, _, _ = self.request("GET", avatar_url, headers=bob_cookie)
        self.assertEqual(bob_status, 200)

        # Non-teammate Charlie gets 404 (not 403, preventing user existence enumeration)
        charlie_status, _, _ = self.request("GET", avatar_url, headers=charlie_cookie)
        self.assertEqual(charlie_status, 404)

        # Invalid UUID also returns 404
        invalid_status, _, _ = self.request(
            "GET",
            "/api/users/not-a-uuid/avatar",
            headers=alice_cookie,
        )
        self.assertEqual(invalid_status, 404)

        # Removing Bob from the shared team immediately revokes avatar access
        bob_uuid = self.db.scalar(select(User.id).where(User.username == "bob02"))
        rm_status, _, _ = self.request(
            "DELETE",
            f"/api/teams/{team_id}/members/{bob_uuid}",
            headers={**alice_cookie, **self.origin_headers},
        )
        self.assertEqual(rm_status, 200)
        bob_revoked_status, _, _ = self.request("GET", avatar_url, headers=bob_cookie)
        self.assertEqual(bob_revoked_status, 404)

        # Unauthenticated request receives 401
        unauth_status, _, _ = self.request("GET", avatar_url)
        self.assertEqual(unauth_status, 401)

        # Delete avatar removes UserAvatar row and returns 404 even for owner
        del_status, _, del_body = self.request(
            "DELETE",
            "/api/auth/profile/avatar",
            headers={**alice_cookie, **self.origin_headers},
        )
        self.assertEqual(del_status, 200, del_body.decode("utf-8"))
        self.assertIsNone(json.loads(del_body.decode("utf-8"))["user"]["avatar_url"])
        after_del_status, _, _ = self.request(
            "GET",
            f"/api/users/{alice_id}/avatar",
            headers=alice_cookie,
        )
        self.assertEqual(after_del_status, 404)

    def test_avatar_upload_rejects_svg_corrupted_and_oversized_files(self) -> None:
        _, user_cookie = self._register("secuser01")

        svg_payload = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
        svg_status, _, _ = self._upload_avatar(user_cookie, "evil.svg", svg_payload, "image/svg+xml")
        self.assertEqual(svg_status, 400)

        corrupt_status, _, _ = self._upload_avatar(
            user_cookie,
            "fake.png",
            b"not-a-real-png",
            "image/png",
        )
        self.assertEqual(corrupt_status, 400)

        oversize_payload = b"x" * (AVATAR_MAX_UPLOAD_BYTES + 1)
        big_status, _, _ = self._upload_avatar(
            user_cookie,
            "big.png",
            oversize_payload,
            "image/png",
        )
        self.assertEqual(big_status, 413)

    def test_delete_account_cascades_user_avatar(self) -> None:
        reg, user_cookie = self._register("delavatar01")
        user_uuid = uuid.UUID(reg["user"]["id"])

        png_bytes = _make_png_bytes()
        up_status, _, up_body = self._upload_avatar(user_cookie, "avatar.png", png_bytes, "image/png")
        self.assertEqual(up_status, 200, up_body.decode("utf-8"))
        self.assertIsNotNone(
            self.db.scalar(select(UserAvatar.user_id).where(UserAvatar.user_id == user_uuid))
        )

        del_status, _, del_body = self.request(
            "POST",
            "/api/auth/delete-account",
            headers={**user_cookie, **self.origin_headers},
            json_body={"password": "TestPass123"},
        )
        self.assertEqual(del_status, 200, del_body.decode("utf-8"))
        self.assertIsNone(
            self.db.scalar(select(UserAvatar.user_id).where(UserAvatar.user_id == user_uuid))
        )

    def test_init_db_does_not_deadlock_while_transaction_holds_users_access_share(self) -> None:
        # Hold ACCESS SHARE on `users` inside the open test transaction.
        self.db.scalar(select(User.id).limit(1))

        thread_error: list[BaseException] = []

        def _run_init() -> None:
            try:
                init_db()
            except BaseException as exc:  # pragma: no cover - captured for assertion
                thread_error.append(exc)

        worker = threading.Thread(target=_run_init, daemon=True)
        worker.start()
        worker.join(timeout=5.0)

        self.assertFalse(
            worker.is_alive(),
            "init_db() deadlocked while another transaction held ACCESS SHARE on users",
        )
        self.assertEqual(thread_error, [])


if __name__ == "__main__":
    unittest.main()
