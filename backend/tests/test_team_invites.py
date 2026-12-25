"""PostgreSQL integration and security tests for team invite links, encryption, sweep, and policies."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import unittest
import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

from rovon_server.auth import reset_rate_limiters
from rovon_server.database import Team, TeamAuditLog, TeamInvitation, TeamMember, User, session_scope
from rovon_server.invite_crypto import InviteTokenDecryptError, decrypt_invite_token
from rovon_server.rate_limit import (
    INVITE_ACCEPT_MAX_ATTEMPTS_PER_USER,
    INVITE_CREATE_MAX_ATTEMPTS_PER_USER,
    INVITE_LINK_MAX_ATTEMPTS_PER_USER,
    INVITE_PREVIEW_MAX_ATTEMPTS_PER_IP,
)
from rovon_server.team_invitations import (
    INVITE_GENERIC_INVALID_MESSAGE,
    MAX_ACTIVE_INVITES_PER_TEAM,
    accept_team_invitation,
    hash_invite_token,
    sweep_expired_team_invitations,
)

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request


class TestTeamInviteLinksSecurity(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        reset_rate_limiters()
        self.env_patch = patch.dict(
            os.environ,
            {
                "ROVON_SECRET_KEY": "test-invite-master-secret-key-0123456789",
                "ROVON_ALLOW_INVITE_LINKS": "true",
                "ROVON_DEV_AUTH_MODE": "true",
            },
        )
        self.env_patch.start()

    def tearDown(self) -> None:
        self.env_patch.stop()
        super().tearDown()

    def _req_as(
        self,
        cookie_headers: dict[str, str] | None,
        method: str,
        path: str,
        *,
        json_body: object | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        merged = dict(cookie_headers or {})
        if extra_headers:
            merged.update(extra_headers)
        raw_body = b""
        if json_body is not None:
            raw_body = json.dumps(json_body).encode("utf-8")
            merged.setdefault("content-type", "application/json")
        return asyncio.run(asgi_request(method, path, headers=merged, body=raw_body))

    def _create_team(self, name: str = "InviteLab") -> dict[str, object]:
        st, _, body = self.request("POST", "/api/teams", json_body={"name": name})
        self.assertEqual(st, 201)
        return json.loads(body)

    def _create_invite(
        self,
        team_id: str,
        *,
        role: str = "viewer",
        expires_in: str = "7d",
        max_uses: int | None = 1,
        label: str | None = None,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict[str, str], dict[str, object]]:
        st, hdrs, body = self._req_as(
            headers if headers is not None else self.auth_headers,
            "POST",
            f"/api/teams/{team_id}/invites",
            json_body={
                "role": role,
                "expires_in": expires_in,
                "max_uses": max_uses,
                "label": label,
            },
        )
        return st, hdrs, json.loads(body)

    def test_invite_lifecycle_encrypted_recopy_and_audit_redaction(self) -> None:
        self.authenticate_test_user("InvOwner")
        team = self._create_team("Alpha Robotics")
        team_id = str(team["id"])

        st, hdrs, created = self._create_invite(
            team_id, role="editor", expires_in="7d", max_uses=2, label="Onboarding"
        )
        self.assertEqual(st, 201)
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(hdrs.get("referrer-policy"), "no-referrer")

        raw_token = str(created["token"])
        invite_meta = created["invite"]
        assert isinstance(invite_meta, dict)
        invite_id = str(invite_meta["id"])
        self.assertTrue(str(created["invite_path"]).startswith("/invites#"))
        self.assertTrue(invite_meta["can_copy"])
        self.assertEqual(invite_meta["token_hint"], raw_token[-4:])

        # DB stores only SHA-256 hash and AES-256-GCM envelope (never plaintext)
        row = self.db.get(TeamInvitation, uuid.UUID(invite_id))
        assert row is not None
        self.assertEqual(row.token_hash, hash_invite_token(raw_token))
        self.assertNotEqual(row.token_encrypted, raw_token)
        assert row.token_encrypted is not None
        self.assertNotIn(raw_token, row.token_encrypted)

        # List API never leaks plaintext token, hash, or ciphertext
        st_list, hdrs_list, body_list = self.request("GET", f"/api/teams/{team_id}/invites")
        self.assertEqual(st_list, 200)
        self.assertEqual(hdrs_list.get("cache-control"), "no-store")
        self.assertNotIn(raw_token, body_list.decode("utf-8"))
        self.assertNotIn(row.token_hash, body_list.decode("utf-8"))
        self.assertNotIn(row.token_encrypted, body_list.decode("utf-8"))

        # On-demand re-copy API decrypts and returns the exact token
        st_copy, hdrs_copy, body_copy = self.request(
            "POST", f"/api/teams/{team_id}/invites/{invite_id}/link"
        )
        self.assertEqual(st_copy, 200)
        self.assertEqual(hdrs_copy.get("referrer-policy"), "no-referrer")
        self.assertEqual(hdrs_copy.get("cache-control"), "no-store")
        self.assertEqual(json.loads(body_copy)["token"], raw_token)

        # Unauthenticated preview returns minimal info only (no team_id, slug, creator)
        st_prev, hdrs_prev, body_prev = self._req_as(
            None, "POST", "/api/invites/preview", json_body={"token": raw_token}
        )
        self.assertEqual(st_prev, 200)
        self.assertEqual(hdrs_prev.get("referrer-policy"), "no-referrer")
        self.assertEqual(hdrs_prev.get("cache-control"), "no-store")
        prev_data = json.loads(body_prev)
        self.assertEqual(prev_data["team_name"], "Alpha Robotics")
        self.assertEqual(prev_data["role"], "editor")
        self.assertFalse(prev_data["authenticated"])
        self.assertIsNone(prev_data.get("team_id"))
        self.assertNotIn("slug", prev_data)
        self.assertNotIn("created_by_username", prev_data)

        # Owner preview exposes team_id (already a member) and accept preserves owner role
        st_owner_prev, _, body_owner_prev = self._req_as(
            self.auth_headers, "POST", "/api/invites/preview", json_body={"token": raw_token}
        )
        self.assertEqual(st_owner_prev, 200)
        owner_prev = json.loads(body_owner_prev)
        self.assertTrue(owner_prev["already_member"])
        self.assertEqual(owner_prev["team_id"], team_id)

        st_owner_acc, _, body_owner_acc = self._req_as(
            self.auth_headers, "POST", "/api/invites/accept", json_body={"token": raw_token}
        )
        self.assertEqual(st_owner_acc, 200)
        owner_acc = json.loads(body_owner_acc)
        self.assertTrue(owner_acc["already_member"])
        self.assertEqual(owner_acc["role"], "owner")
        self.db.refresh(row)
        self.assertEqual(row.use_count, 0)

        # Authenticated user accepts invite
        joiner_id, joiner_headers = self.register_extra_user("InvJoiner")
        st_acc, _, body_acc = self._req_as(
            joiner_headers, "POST", "/api/invites/accept", json_body={"token": raw_token}
        )
        self.assertEqual(st_acc, 200)
        acc_data = json.loads(body_acc)
        self.assertEqual(acc_data["team_id"], team_id)
        self.assertEqual(acc_data["role"], "editor")
        self.assertFalse(acc_data["already_member"])

        # Already-member accept does NOT consume an extra use
        st_acc2, _, body_acc2 = self._req_as(
            joiner_headers, "POST", "/api/invites/accept", json_body={"token": raw_token}
        )
        self.assertEqual(st_acc2, 200)
        self.assertTrue(json.loads(body_acc2)["already_member"])
        self.db.refresh(row)
        self.assertEqual(row.use_count, 1)
        self.assertIsNotNone(row.last_used_at)

        # Invite remains valid even after creator account deletion
        creator_row = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert creator_row is not None
        self.db.delete(creator_row)
        self.db.flush()

        _, joiner2_headers = self.register_extra_user("InvJoinerTwo")
        st_acc3, _, body_acc3 = self._req_as(
            joiner2_headers, "POST", "/api/invites/accept", json_body={"token": raw_token}
        )
        self.assertEqual(st_acc3, 200)
        self.assertFalse(json.loads(body_acc3)["already_member"])

        # Audit logs record invite.created and invite.accepted without leaking secrets
        logs = self.db.query(TeamAuditLog).filter(
            TeamAuditLog.team_id == uuid.UUID(team_id)
        ).all()
        actions = {log.action for log in logs}
        self.assertIn("invite.created", actions)
        self.assertIn("invite.accepted", actions)
        serialized_logs = json.dumps([log.details for log in logs])
        self.assertNotIn(raw_token, serialized_logs)
        self.assertNotIn(row.token_hash, serialized_logs)
        self.assertNotIn(row.token_encrypted, serialized_logs)
        self.assertIsNotNone(joiner_id)

    def test_encryption_aad_binding_and_key_rotation_graceful_fallback(self) -> None:
        self.authenticate_test_user("CryptoOwner")
        team = self._create_team("CryptoTeam")
        team_id = str(team["id"])

        st, _, created = self._create_invite(team_id, role="viewer", max_uses=5)
        self.assertEqual(st, 201)
        raw_token = str(created["token"])
        invite_id = str(created["invite"]["id"])  # type: ignore[index]

        row = self.db.get(TeamInvitation, uuid.UUID(invite_id))
        assert row is not None and row.token_encrypted is not None

        # Swapping AAD (wrong invite_id or team_id) must fail authentication
        with self.assertRaises(InviteTokenDecryptError):
            decrypt_invite_token(
                row.token_encrypted,
                team_id=uuid.UUID(team_id),
                invite_id=uuid.uuid4(),
            )
        with self.assertRaises(InviteTokenDecryptError):
            decrypt_invite_token(
                row.token_encrypted,
                team_id=uuid.uuid4(),
                invite_id=uuid.UUID(invite_id),
            )

        # Rotating master key breaks re-copy (409) without breaking hash-based invite redemption
        with patch.dict(os.environ, {"ROVON_SECRET_KEY": "rotated-brand-new-secret-key-xyz"}):
            st_copy, _, _ = self.request(
                "POST", f"/api/teams/{team_id}/invites/{invite_id}/link"
            )
            self.assertEqual(st_copy, 409)

            _, joiner_headers = self.register_extra_user("RotateJoiner")
            st_acc, _, _ = self._req_as(
                joiner_headers, "POST", "/api/invites/accept", json_body={"token": raw_token}
            )
            self.assertEqual(st_acc, 200)

    def test_uniform_404_oracle_defense_and_ban_blocking(self) -> None:
        self.authenticate_test_user("OracleOwner")
        team = self._create_team("OracleTeam")
        team_id = str(team["id"])

        # Active invite
        _, _, active_res = self._create_invite(team_id, role="viewer", max_uses=5)
        active_token = str(active_res["token"])

        # Revoked invite
        _, _, rev_res = self._create_invite(team_id, role="viewer", max_uses=5)
        rev_token = str(rev_res["token"])
        rev_id = str(rev_res["invite"]["id"])  # type: ignore[index]
        st_rev, _, _ = self.request("DELETE", f"/api/teams/{team_id}/invites/{rev_id}")
        self.assertEqual(st_rev, 200)
        rev_row = self.db.get(TeamInvitation, uuid.UUID(rev_id))
        assert rev_row is not None
        self.assertIsNone(rev_row.token_encrypted)

        # Expired invite
        _, _, exp_res = self._create_invite(team_id, role="viewer", max_uses=5)
        exp_token = str(exp_res["token"])
        exp_id = str(exp_res["invite"]["id"])  # type: ignore[index]
        exp_row = self.db.get(TeamInvitation, uuid.UUID(exp_id))
        assert exp_row is not None
        exp_row.expires_at = datetime.now(UTC) - timedelta(seconds=10)
        self.db.flush()

        # Exhausted invite
        _, _, exh_res = self._create_invite(team_id, role="viewer", max_uses=1)
        exh_token = str(exh_res["token"])
        _, first_headers = self.register_extra_user("FirstExhaust")
        st_first, _, _ = self._req_as(
            first_headers, "POST", "/api/invites/accept", json_body={"token": exh_token}
        )
        self.assertEqual(st_first, 200)

        # Every invalid state returns exact same 404 detail
        for probe in ("short!", "A" * 43, rev_token, exp_token, exh_token):
            st_p, _, body_p = self._req_as(
                None, "POST", "/api/invites/preview", json_body={"token": probe}
            )
            self.assertEqual(st_p, 404)
            self.assertEqual(json.loads(body_p)["detail"], INVITE_GENERIC_INVALID_MESSAGE)

        # Banned user receives identical 404 on BOTH preview & accept without consuming uses
        banned_id, banned_headers = self.register_extra_user("BannedInviteUser")
        st_ban, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/bans",
            json_body={"user_id": banned_id, "reason": "Abuse"},
        )
        self.assertEqual(st_ban, 201)

        st_bp, _, body_bp = self._req_as(
            banned_headers, "POST", "/api/invites/preview", json_body={"token": active_token}
        )
        self.assertEqual(st_bp, 404)
        self.assertEqual(json.loads(body_bp)["detail"], INVITE_GENERIC_INVALID_MESSAGE)

        st_ba, _, body_ba = self._req_as(
            banned_headers, "POST", "/api/invites/accept", json_body={"token": active_token}
        )
        self.assertEqual(st_ba, 404)
        self.assertEqual(json.loads(body_ba)["detail"], INVITE_GENERIC_INVALID_MESSAGE)

        active_row = self.db.get(
            TeamInvitation, uuid.UUID(str(active_res["invite"]["id"]))  # type: ignore[index]
        )
        assert active_row is not None
        self.assertEqual(active_row.use_count, 0)

    def test_privilege_escalation_dev_account_csrf_host_injection_and_cap(self) -> None:
        self.authenticate_test_user("SecOwner")
        team = self._create_team("SecTeam")
        team_id = str(team["id"])

        # Reject admin/owner/custom roles via Pydantic (422)
        for bad_role in ("admin", "owner", "custom"):
            st_bad, _, _ = self._create_invite(team_id, role=bad_role)
            self.assertEqual(st_bad, 422)

        # Custom member with can_manage_members cannot create or copy invite links (owner/admin only)
        _, custom_headers = self.register_extra_user("LimitedMgr")
        st_add, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={
                "username": "LimitedMgr",
                "role": "custom",
                "custom_permissions": {"can_manage_members": True},
            },
        )
        self.assertEqual(st_add, 201)
        st_esc_editor, _, _ = self._create_invite(team_id, role="editor", headers=custom_headers)
        self.assertEqual(st_esc_editor, 403)
        st_esc_viewer, _, _ = self._create_invite(team_id, role="viewer", headers=custom_headers)
        self.assertEqual(st_esc_viewer, 403)

        # Admin can create and copy both viewer and editor invite links
        _, admin_headers = self.register_extra_user("InviteAdmin")
        st_add_admin, _, _ = self.request(
            "POST",
            f"/api/teams/{team_id}/members",
            json_body={"username": "InviteAdmin", "role": "admin"},
        )
        self.assertEqual(st_add_admin, 201)
        st_low, _, ok_low = self._create_invite(team_id, role="viewer", headers=admin_headers)
        self.assertEqual(st_low, 201)
        valid_token = str(ok_low["token"])
        admin_invite_id = str(ok_low["invite"]["id"])  # type: ignore[index]

        # LimitedMgr sees can_copy=False in list and gets 403 from reveal/copy endpoint
        st_mgr_list, _, mgr_list_body = self._req_as(
            custom_headers, "GET", f"/api/teams/{team_id}/invites"
        )
        self.assertEqual(st_mgr_list, 200)
        self.assertFalse(json.loads(mgr_list_body)[0]["can_copy"])
        st_mgr_copy, _, _ = self._req_as(
            custom_headers, "POST", f"/api/teams/{team_id}/invites/{admin_invite_id}/link"
        )
        self.assertEqual(st_mgr_copy, 403)

        # Dev guest account cannot redeem invites (403)
        st_dev, hdrs_dev, _ = asyncio.run(asgi_request("POST", "/api/auth/dev-login"))
        self.assertEqual(st_dev, 200)
        dev_cookie = hdrs_dev["set-cookie"].split(";", 1)[0]
        st_dev_acc, _, _ = self._req_as(
            {"cookie": dev_cookie}, "POST", "/api/invites/accept", json_body={"token": valid_token}
        )
        self.assertEqual(st_dev_acc, 403)

        # CSRF cross-site blocked on create, reveal, preview, accept
        for method, path, body in (
            ("POST", f"/api/teams/{team_id}/invites", {"role": "viewer", "expires_in": "7d", "max_uses": 1}),
            ("POST", "/api/invites/preview", {"token": valid_token}),
            ("POST", "/api/invites/accept", {"token": valid_token}),
        ):
            st_csrf, _, _ = self._req_as(
                self.auth_headers,
                method,
                path,
                json_body=body,
                extra_headers={"origin": "https://evil.example", "sec-fetch-site": "cross-site"},
            )
            self.assertEqual(st_csrf, 403)

        # Host / X-Forwarded-Host header never leaks into invite_url
        with patch.dict(os.environ, {"ROVON_PUBLIC_BASE_URL": "https://app.rovon.example"}):
            st_h, _, host_res = self._req_as(
                self.auth_headers,
                "POST",
                f"/api/teams/{team_id}/invites",
                json_body={"role": "viewer", "expires_in": "7d", "max_uses": 1},
                extra_headers={"host": "evil.example", "x-forwarded-host": "evil.example"},
            )
            self.assertEqual(st_h, 201)
            self.assertTrue(str(json.loads(host_res)["invite_url"]).startswith("https://app.rovon.example/invites#"))

        # Malformed ROVON_PUBLIC_BASE_URL values are ignored safely (invite_url is None)
        for bad_base in (
            "javascript:alert(1)",
            "https://user:pass@app.rovon.example",
            "https://app.rovon.example?x=1",
            "https://app.rovon.example/subpath",
        ):
            with patch.dict(os.environ, {"ROVON_PUBLIC_BASE_URL": bad_base}):
                st_b, _, b_res = self._create_invite(team_id, role="viewer")
                self.assertEqual(st_b, 201)
                self.assertIsNone(b_res["invite_url"])

        # Personal team invite rejected (400)
        personal_team = self.db.query(Team).filter(
            Team.is_personal.is_(True),
            Team.created_by == uuid.UUID(self.authenticated_user_id),
        ).one()
        st_p, _, _ = self._create_invite(str(personal_team.id), role="viewer")
        self.assertEqual(st_p, 400)

        # Active invite cap (25 per team) enforced with 409, freed by revoking one
        created_ids: list[str] = []
        hit_cap = False
        for _ in range(MAX_ACTIVE_INVITES_PER_TEAM + 2):
            reset_rate_limiters()
            st_cap, _, cap_body = self._create_invite(team_id, role="viewer", max_uses=1)
            if st_cap == 409:
                hit_cap = True
                break
            self.assertEqual(st_cap, 201)
            created_ids.append(str(cap_body["invite"]["id"]))  # type: ignore[index]
        self.assertTrue(hit_cap)
        self.assertLessEqual(len(created_ids), MAX_ACTIVE_INVITES_PER_TEAM)
        reset_rate_limiters()
        st_rev, _, _ = self.request("DELETE", f"/api/teams/{team_id}/invites/{created_ids[0]}")
        self.assertEqual(st_rev, 200)
        st_after_rev, _, _ = self._create_invite(team_id, role="viewer", max_uses=1)
        self.assertEqual(st_after_rev, 201)

    def test_username_only_mode_server_and_team_toggles(self) -> None:
        self.authenticate_test_user("ModeOwner")
        team = self._create_team("ModeLab")
        team_id = str(team["id"])

        st, _, created = self._create_invite(team_id, role="viewer", max_uses=3)
        self.assertEqual(st, 201)
        raw_token = str(created["token"])
        invite_id = str(created["invite"]["id"])  # type: ignore[index]

        # Server-wide disable blocks create/copy (403) and preview/accept (404), allows list/revoke
        with patch.dict(os.environ, {"ROVON_ALLOW_INVITE_LINKS": "false"}):
            st_c, _, _ = self._create_invite(team_id, role="viewer")
            self.assertEqual(st_c, 403)
            st_l, _, _ = self.request("POST", f"/api/teams/{team_id}/invites/{invite_id}/link")
            self.assertEqual(st_l, 403)
            st_p, _, _ = self._req_as(None, "POST", "/api/invites/preview", json_body={"token": raw_token})
            self.assertEqual(st_p, 404)
            _, j_hdrs = self.register_extra_user("BlockedJoiner")
            st_a, _, _ = self._req_as(j_hdrs, "POST", "/api/invites/accept", json_body={"token": raw_token})
            self.assertEqual(st_a, 404)
            st_list, _, list_body = self.request("GET", f"/api/teams/{team_id}/invites")
            self.assertEqual(st_list, 200)
            self.assertFalse(json.loads(list_body)[0]["can_copy"])

        # Per-team disable enforces same restrictions
        st_patch, _, _ = self.request(
            "PATCH", f"/api/teams/{team_id}", json_body={"allow_invite_links": False}
        )
        self.assertEqual(st_patch, 200)
        st_tc, _, _ = self._create_invite(team_id, role="viewer")
        self.assertEqual(st_tc, 403)
        st_tp, _, _ = self._req_as(None, "POST", "/api/invites/preview", json_body={"token": raw_token})
        self.assertEqual(st_tp, 404)

    def test_rate_limits_and_spa_invite_headers(self) -> None:
        self.authenticate_test_user("RlOwner")
        team = self._create_team("RlTeam")
        team_id = str(team["id"])

        # Preview rate limit
        reset_rate_limiters()
        for _ in range(INVITE_PREVIEW_MAX_ATTEMPTS_PER_IP):
            st, _, _ = self._req_as(None, "POST", "/api/invites/preview", json_body={"token": "Z" * 43})
            self.assertEqual(st, 404)
        st_rl, hdrs_rl, _ = self._req_as(None, "POST", "/api/invites/preview", json_body={"token": "Z" * 43})
        self.assertEqual(st_rl, 429)
        self.assertIn("retry-after", hdrs_rl)

        # Create rate limit
        reset_rate_limiters()
        last_invite_id = ""
        for _ in range(INVITE_CREATE_MAX_ATTEMPTS_PER_USER):
            st, _, body = self._create_invite(team_id, role="viewer")
            self.assertEqual(st, 201)
            last_invite_id = str(body["invite"]["id"])  # type: ignore[index]
        st_crl, _, _ = self._create_invite(team_id, role="viewer")
        self.assertEqual(st_crl, 429)

        # Reveal/copy link rate limit
        reset_rate_limiters()
        for _ in range(INVITE_LINK_MAX_ATTEMPTS_PER_USER):
            st, _, _ = self.request("POST", f"/api/teams/{team_id}/invites/{last_invite_id}/link")
            self.assertEqual(st, 200)
        st_lrl, _, _ = self.request("POST", f"/api/teams/{team_id}/invites/{last_invite_id}/link")
        self.assertEqual(st_lrl, 429)

        # Accept rate limit
        reset_rate_limiters()
        _, j_hdrs = self.register_extra_user("RlJoiner")
        for _ in range(INVITE_ACCEPT_MAX_ATTEMPTS_PER_USER):
            st, _, _ = self._req_as(j_hdrs, "POST", "/api/invites/accept", json_body={"token": "Q" * 43})
            self.assertEqual(st, 404)
        st_arl, _, _ = self._req_as(j_hdrs, "POST", "/api/invites/accept", json_body={"token": "Q" * 43})
        self.assertEqual(st_arl, 429)

        # SPA /invites route enforces no-store and no-referrer
        st_spa, hdrs_spa, _ = asyncio.run(asgi_request("GET", "/invites"))
        self.assertIn(st_spa, (200, 503))
        self.assertEqual(hdrs_spa.get("referrer-policy"), "no-referrer")
        self.assertEqual(hdrs_spa.get("cache-control"), "no-store")

    def test_sweep_deletes_only_old_inactive_invites_and_keeps_audit_logs(self) -> None:
        self.authenticate_test_user("SweepOwner")
        team = self._create_team("SweepTeam")
        team_id = str(team["id"])
        now = datetime.now(UTC)
        old = now - timedelta(days=45)

        _, _, keep_active = self._create_invite(team_id, expires_in="never", max_uses=None)
        _, _, drop_rev = self._create_invite(team_id, expires_in="never", max_uses=None)
        _, _, drop_exp = self._create_invite(team_id, expires_in="7d", max_uses=1)
        _, _, drop_exh = self._create_invite(team_id, expires_in="never", max_uses=1)
        _, _, keep_recent_exp = self._create_invite(team_id, expires_in="7d", max_uses=1)

        keep_active_id = uuid.UUID(str(keep_active["invite"]["id"]))  # type: ignore[index]
        drop_rev_id = uuid.UUID(str(drop_rev["invite"]["id"]))  # type: ignore[index]
        drop_exp_id = uuid.UUID(str(drop_exp["invite"]["id"]))  # type: ignore[index]
        drop_exh_id = uuid.UUID(str(drop_exh["invite"]["id"]))  # type: ignore[index]
        keep_recent_id = uuid.UUID(str(keep_recent_exp["invite"]["id"]))  # type: ignore[index]

        r_rev = self.db.get(TeamInvitation, drop_rev_id)
        r_exp = self.db.get(TeamInvitation, drop_exp_id)
        r_exh = self.db.get(TeamInvitation, drop_exh_id)
        r_rec = self.db.get(TeamInvitation, keep_recent_id)
        assert r_rev and r_exp and r_exh and r_rec
        r_rev.revoked_at = old
        r_exp.expires_at = old
        r_exh.use_count = 1
        r_exh.last_used_at = old
        r_rec.expires_at = now - timedelta(days=5)
        self.db.flush()

        deleted = sweep_expired_team_invitations(self.db, now=now, retention_days=30)
        self.assertEqual(deleted, 3)

        self.assertIsNotNone(self.db.get(TeamInvitation, keep_active_id))
        self.assertIsNotNone(self.db.get(TeamInvitation, keep_recent_id))
        self.assertIsNone(self.db.get(TeamInvitation, drop_rev_id))
        self.assertIsNone(self.db.get(TeamInvitation, drop_exp_id))
        self.assertIsNone(self.db.get(TeamInvitation, drop_exh_id))

        # Audit logs remain intact
        log_count = self.db.query(TeamAuditLog).filter(
            TeamAuditLog.team_id == uuid.UUID(team_id),
            TeamAuditLog.action == "invite.created",
        ).count()
        self.assertEqual(log_count, 5)

    def test_concurrent_single_use_accept_allows_exactly_one_winner(self) -> None:
        # Use committed independent sessions to validate PostgreSQL FOR UPDATE row locking.
        owner_id = uuid.uuid4()
        u1_id = uuid.uuid4()
        u2_id = uuid.uuid4()
        team_id = uuid.uuid4()
        raw_token = "C" * 43
        invite_id = uuid.uuid4()
        now = datetime.now(UTC)

        with session_scope() as s:
            for uid, uname in (
                (owner_id, f"ConcOwner{owner_id.hex[:6]}"),
                (u1_id, f"ConcU1{u1_id.hex[:6]}"),
                (u2_id, f"ConcU2{u2_id.hex[:6]}"),
            ):
                s.add(
                    User(
                        id=uid,
                        username=uname,
                        username_normalized=uname.lower(),
                        display_name=uname,
                        password_hash="!test!",
                        role="user",
                        is_active=True,
                        is_dev_account=False,
                        created_at=now,
                    )
                )
            s.flush()
            s.add(
                Team(
                    id=team_id,
                    slug=f"conc-{team_id.hex[:8]}",
                    name="ConcTeam",
                    is_personal=False,
                    is_default=False,
                    allow_invite_links=True,
                    created_by=owner_id,
                    created_at=now,
                    updated_at=now,
                )
            )
            s.flush()
            s.add(TeamMember(team_id=team_id, user_id=owner_id, role="owner", joined_at=now))
            s.add(
                TeamInvitation(
                    id=invite_id,
                    team_id=team_id,
                    token_hash=hash_invite_token(raw_token),
                    token_encrypted=None,
                    token_hint=raw_token[-4:],
                    role="viewer",
                    max_uses=1,
                    use_count=0,
                    created_by=owner_id,
                    created_at=now,
                )
            )

        barrier = threading.Barrier(2)
        outcomes: list[str] = []
        outcomes_lock = threading.Lock()

        def _worker(uid: uuid.UUID) -> None:
            barrier.wait()
            try:
                with session_scope() as s:
                    usr = s.get(User, uid)
                    assert usr is not None
                    accept_team_invitation(s, raw_token, usr, "password")
                with outcomes_lock:
                    outcomes.append("ok")
            except LookupError:
                with outcomes_lock:
                    outcomes.append("invalid")

        try:
            t1 = threading.Thread(target=_worker, args=(u1_id,))
            t2 = threading.Thread(target=_worker, args=(u2_id,))
            t1.start()
            t2.start()
            t1.join(timeout=10)
            t2.join(timeout=10)

            self.assertEqual(sorted(outcomes), ["invalid", "ok"])
            with session_scope() as s:
                inv = s.get(TeamInvitation, invite_id)
                assert inv is not None
                self.assertEqual(inv.use_count, 1)
                member_count = s.query(TeamMember).filter(TeamMember.team_id == team_id).count()
                self.assertEqual(member_count, 2)
        finally:
            with session_scope() as s:
                t_row = s.get(Team, team_id)
                if t_row is not None:
                    s.delete(t_row)
                for uid in (owner_id, u1_id, u2_id):
                    u_row = s.get(User, uid)
                    if u_row is not None:
                        s.delete(u_row)


if __name__ == "__main__":
    unittest.main()
