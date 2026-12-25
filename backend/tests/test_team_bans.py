"""PostgreSQL integration and security tests for team bans, member audit logs, and username-only mode."""

from __future__ import annotations

import asyncio
import json
import os
import unittest
import uuid
from unittest.mock import patch

from rovon_server.auth import reset_rate_limiters
from rovon_server.database import Team, TeamMember
from rovon_server.rate_limit import TEAM_BAN_MAX_ATTEMPTS_PER_USER

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request


class TestTeamBansAndMemberAudit(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        reset_rate_limiters()

    def _req_as(
        self,
        cookie_headers: dict[str, str],
        method: str,
        path: str,
        *,
        json_body: object | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        merged = dict(cookie_headers)
        if extra_headers:
            merged.update(extra_headers)
        raw_body = b""
        if json_body is not None:
            raw_body = json.dumps(json_body).encode("utf-8")
            merged.setdefault("content-type", "application/json")
        return asyncio.run(asgi_request(method, path, headers=merged, body=raw_body))

    def _create_shared_team(self, name: str = "SecLab") -> dict[str, object]:
        st, _, body = self.request("POST", "/api/teams", json_body={"name": name})
        self.assertEqual(st, 201)
        return json.loads(body)

    def test_member_add_role_update_remove_and_self_leave_record_audit_logs(self) -> None:
        self.authenticate_test_user("AuditLead")
        team = self._create_shared_team("AuditTeam")
        team_id = str(team["id"])

        member_id, member_headers = self.register_extra_user("AuditMember")
        leave_id, leave_headers = self.register_extra_user("AuditLeaver")

        st_add1, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "AuditMember", "role": "viewer"},
        )
        self.assertEqual(st_add1, 201)

        st_upd, _, _ = self.request(
            "PATCH",
            f"/api/teams/{team_id}/members/{member_id}",
            json_body={"role": "editor", "custom_permissions": None},
        )
        self.assertEqual(st_upd, 200)

        st_rem, _, _ = self.request("DELETE", f"/api/teams/{team_id}/members/{member_id}")
        self.assertEqual(st_rem, 200)

        st_add2, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "AuditLeaver", "role": "viewer"},
        )
        self.assertEqual(st_add2, 201)

        st_leave, _, _ = self._req_as(
            leave_headers, "DELETE", f"/api/teams/{team_id}/members/{leave_id}"
        )
        self.assertEqual(st_leave, 200)
        self.assertIsNotNone(member_headers)

        st_act, _, body_act = self.request("GET", f"/api/teams/{team_id}/activity?category=member")
        self.assertEqual(st_act, 200)
        items = json.loads(body_act)["items"]
        actions = [item["action"] for item in items]
        self.assertEqual(
            actions,
            [
                "member.removed",
                "member.added",
                "member.removed",
                "member.role_updated",
                "member.added",
            ],
        )
        self.assertTrue(items[0]["details"]["self_leave"])
        self.assertFalse(items[2]["details"]["self_leave"])
        self.assertEqual(items[3]["details"]["previous_role"], "viewer")
        self.assertEqual(items[3]["details"]["new_role"], "editor")

    def test_ban_autokicks_member_blocks_direct_add_and_allows_readd_after_unban(self) -> None:
        self.authenticate_test_user("BanOwner")
        team = self._create_shared_team("BanLab")
        team_id = str(team["id"])

        target_id, target_headers = self.register_extra_user("BadActor")
        st_add, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "BadActor", "role": "editor"},
        )
        self.assertEqual(st_add, 201)

        # Banning an existing member auto-kicks them and logs member.banned
        st_ban, _, body_ban = self.request(
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"user_id": target_id, "reason": "Policy violation"},
        )
        self.assertEqual(st_ban, 201)
        ban_payload = json.loads(body_ban)
        self.assertEqual(ban_payload["user_id"], target_id)
        self.assertEqual(ban_payload["reason"], "Policy violation")
        self.assertEqual(ban_payload["banned_by_username"], "BanOwner")

        # Confirm removed from team_members and loses access immediately (404)
        self.assertIsNone(
            self.db.get(TeamMember, (uuid.UUID(team_id), uuid.UUID(target_id)))
        )
        st_get_kicked, _, _ = self._req_as(target_headers, "GET", f"/api/teams/{team_id}")
        self.assertEqual(st_get_kicked, 404)

        # Direct username re-add is blocked (409)
        st_readd, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "BadActor", "role": "viewer"},
        )
        self.assertEqual(st_readd, 409)

        # Duplicate ban is rejected (409)
        st_dup_ban, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"username": "BadActor"},
        )
        self.assertEqual(st_dup_ban, 409)

        # Unban restores ability to be added
        st_unban, _, _ = self.request("DELETE", f"/api/teams/{team_id}/bans/{target_id}")
        self.assertEqual(st_unban, 200)

        st_add_again, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "BadActor", "role": "viewer"},
        )
        self.assertEqual(st_add_again, 201)

        st_act, _, body_act = self.request("GET", f"/api/teams/{team_id}/activity?category=member")
        self.assertEqual(st_act, 200)
        actions = [item["action"] for item in json.loads(body_act)["items"]]
        self.assertIn("member.banned", actions)
        self.assertIn("member.unbanned", actions)

    def test_ban_authorization_boundaries_and_validation(self) -> None:
        self.authenticate_test_user("PermOwner")
        team = self._create_shared_team("PermBanTeam")
        team_id = str(team["id"])

        admin_id, admin_headers = self.register_extra_user("TeamAdmin")
        admin2_id, _ = self.register_extra_user("TeamAdminTwo")
        viewer_id, viewer_headers = self.register_extra_user("TeamViewer")
        _, outsider_headers = self.register_extra_user("Outsider")

        for uname, role in (
            ("TeamAdmin", "admin"),
            ("TeamAdminTwo", "admin"),
            ("TeamViewer", "viewer"),
        ):
            st, _, _ = self.request(
                "POST",
                f"/api/teams/{team_id}/members",
                json_body={"username": uname, "role": role},
            )
            self.assertEqual(st, 201)

        # Unauthenticated -> 401
        st_unauth, _, _ = asyncio.run(asgi_request("GET", f"/api/teams/{team_id}/bans"))
        self.assertEqual(st_unauth, 401)

        # Viewer -> 403; Outsider -> 404 (no existence enumeration)
        st_v, _, _ = self._req_as(viewer_headers, "GET", f"/api/teams/{team_id}/bans")
        self.assertEqual(st_v, 403)
        st_o, _, _ = self._req_as(outsider_headers, "GET", f"/api/teams/{team_id}/bans")
        self.assertEqual(st_o, 404)

        # Self ban -> 400
        st_self, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"user_id": self.authenticated_user_id},
        )
        self.assertEqual(st_self, 400)

        # Admin cannot ban owner or another admin -> 403
        st_ban_owner, _, _ = self._req_as(
            admin_headers,
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"user_id": self.authenticated_user_id},
        )
        self.assertEqual(st_ban_owner, 403)
        st_ban_admin, _, _ = self._req_as(
            admin_headers,
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"user_id": admin2_id},
        )
        self.assertEqual(st_ban_admin, 403)

        # Control characters in ban reason -> 422
        st_ctrl, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"user_id": viewer_id, "reason": "bad\x00reason"},
        )
        self.assertEqual(st_ctrl, 422)

        # Personal team ban -> 400
        personal_team = self.db.query(Team).filter(
            Team.is_personal.is_(True),
            Team.created_by == uuid.UUID(self.authenticated_user_id),
        ).one()
        st_personal, _, _ = self.request(
            "POST",
            f"/api/teams/{personal_team.id}/bans",
            json_body={"user_id": viewer_id},
        )
        self.assertEqual(st_personal, 400)

        # Cross-site CSRF blocked on both ban and existing member endpoints -> 403
        for method, path, payload in (
            ("POST", f"/api/teams/{team_id}/bans", {"user_id": viewer_id}),
            ("POST", f"/api/teams/{team_id}/members", {"username": "NoSuch", "role": "viewer"}),
        ):
            st_csrf, _, _ = self._req_as(
                self.auth_headers,
                method,
                path,
                json_body=payload,
                extra_headers={
                    "origin": "https://evil.example",
                    "sec-fetch-site": "cross-site",
                },
            )
            self.assertEqual(st_csrf, 403)

        # Owner can ban admin
        st_ok, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"user_id": admin_id},
        )
        self.assertEqual(st_ok, 201)

    def test_ban_rate_limit_and_username_only_mode_setting(self) -> None:
        self.authenticate_test_user("RateOwner")
        team = self._create_shared_team("ModeTeam")
        team_id = str(team["id"])
        self.assertTrue(team["allow_invite_links"])

        # Server-wide env flag reflected in /api/auth/config
        with patch.dict(os.environ, {"ROVON_ALLOW_INVITE_LINKS": "false"}):
            st_cfg, _, body_cfg = asyncio.run(asgi_request("GET", "/api/auth/config"))
            self.assertEqual(st_cfg, 200)
            self.assertFalse(json.loads(body_cfg)["invite_links_enabled"])

        # Team owner toggles allow_invite_links to false -> audit log recorded
        st_patch, _, body_patch = self.request(
            "PATCH",
            f"/api/teams/{team_id}",
            json_body={"allow_invite_links": False},
        )
        self.assertEqual(st_patch, 200)
        self.assertFalse(json.loads(body_patch)["allow_invite_links"])

        st_act, _, body_act = self.request("GET", f"/api/teams/{team_id}/activity?category=team")
        self.assertEqual(st_act, 200)
        self.assertEqual(json.loads(body_act)["items"][0]["action"], "team.settings_updated")

        # Empty PATCH rejected -> 422
        st_empty, _, _ = self.request("PATCH", f"/api/teams/{team_id}", json_body={})
        self.assertEqual(st_empty, 422)

        # Rate limit enforcement on ban mutations
        for _ in range(TEAM_BAN_MAX_ATTEMPTS_PER_USER):
            st_try, _, _ = self.request(
                "POST",
                f"/api/teams/{team_id}/bans",
                json_body={"username": "NoSuchUserXYZ"},
            )
            self.assertEqual(st_try, 404)

        st_limited, hdrs_limited, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"username": "NoSuchUserXYZ"},
        )
        self.assertEqual(st_limited, 429)
        self.assertIn("retry-after", hdrs_limited)


if __name__ == "__main__":
    unittest.main()
