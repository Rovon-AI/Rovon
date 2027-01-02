"""Regression tests for import-local allowlist, symlink/git exclusion, CSRF scheme, rate limits, and cache ACL."""

from __future__ import annotations

import os
import shutil
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from starlette.requests import Request

from rovon_server.auth_security import verify_same_origin_request
from rovon_server.importer import ImportValidationError, prepare_local_dataset_import
from rovon_server.rate_limit import (
    LOGIN_MAX_ATTEMPTS_PER_ACCOUNT_GLOBAL,
    AuthRateLimitError,
    check_login_rate_limit,
    reset_rate_limiters,
)
from rovon_server.storage import (
    DatasetStorageSnapshot,
    StoragePermissionError,
    TeamStorageSnapshot,
    clear_preview_cache,
)

try:
    from .test_live_s3_providers import _create_minimal_lerobot_v3_dir
except ImportError:
    from test_live_s3_providers import _create_minimal_lerobot_v3_dir


def _build_request(
    *,
    method: str = "POST",
    scheme: str = "https",
    host: str = "rovon.example.com",
    headers: dict[str, str] | None = None,
    client_host: str = "10.0.0.5",
) -> Request:
    raw_headers = [(b"host", host.encode("latin-1"))]
    for k, v in (headers or {}).items():
        raw_headers.append((k.lower().encode("latin-1"), v.encode("latin-1")))
    scope = {
        "type": "http",
        "method": method,
        "scheme": scheme,
        "path": "/api/test",
        "raw_path": b"/api/test",
        "query_string": b"",
        "headers": raw_headers,
        "client": (client_host, 54321),
    }
    return Request(scope)


class SecurityAndImportLocalTests(unittest.TestCase):
    """Unit tests covering import-local guards, CSRF scheme/Referer, rate limits, and object cache ACL."""

    def tearDown(self) -> None:
        reset_rate_limiters()
        super().tearDown()

    def test_import_local_allowlist_s3_default_deny_git_exclude_and_symlink_escape(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="rovon_sec_imp_"))
        self.addCleanup(lambda: shutil.rmtree(tmp, ignore_errors=True))
        allowed_root = tmp / "allowed"
        ds_dir = allowed_root / "mini_ds"
        datasets_out = tmp / "out"
        outside_secret = tmp / "secret.txt"
        outside_secret.write_text("do-not-read", encoding="utf-8")
        _create_minimal_lerobot_v3_dir(ds_dir, num_frames=4, fps=30)
        (ds_dir / ".git").mkdir()
        (ds_dir / ".git" / "config").write_text("[core]\n", encoding="utf-8")

        # 1. S3 mode without ROVON_LOCAL_IMPORT_ALLOWED_ROOTS rejects local import.
        class _FakeS3:
            backend_name = "s3"
            supports_local_link = False

            def upload_directory(self, local_dir: Path, prefix: str, **_kw: object) -> int:
                # Verify .git/ was stripped before upload.
                assert not (local_dir / ".git").exists()
                assert prefix
                return 100

        with (
            patch("rovon_server.importer.get_storage_backend", return_value=_FakeS3()),
            patch.dict(os.environ, {"ROVON_LOCAL_IMPORT_ALLOWED_ROOTS": ""}, clear=False),
        ):
            with self.assertRaises(ImportValidationError):
                prepare_local_dataset_import(str(ds_dir), mode="copy", datasets_dir=datasets_out)

        # 2. Outside allowlist yields uniform error (no existence oracle).
        with patch.dict(os.environ, {"ROVON_LOCAL_IMPORT_ALLOWED_ROOTS": str(allowed_root)}, clear=False):
            with self.assertRaises(ImportValidationError) as ctx_a:
                prepare_local_dataset_import(str(tmp / "nonexistent_dir"), mode="copy", datasets_dir=datasets_out)
            with self.assertRaises(ImportValidationError) as ctx_b:
                prepare_local_dataset_import(str(outside_secret), mode="copy", datasets_dir=datasets_out)
            self.assertEqual(str(ctx_a.exception), str(ctx_b.exception))

            # 3. Allowed copy excludes .git/.
            staged = prepare_local_dataset_import(
                str(ds_dir),
                mode="copy",
                dataset_name="clean_ds",
                datasets_dir=datasets_out,
            )
            self.assertFalse((staged.destination / ".git").exists())
            self.assertTrue((staged.destination / "meta" / "info.json").is_file())

            # 4. Escaping symlink inside dataset root is rejected.
            os.symlink(outside_secret, ds_dir / "leak.txt")
            with self.assertRaises(ImportValidationError):
                prepare_local_dataset_import(
                    str(ds_dir),
                    mode="copy",
                    dataset_name="symlink_ds",
                    datasets_dir=datasets_out,
                )

    def test_csrf_checks_scheme_and_referer_fallback(self) -> None:
        # Wrong scheme on Origin must be blocked (http vs https).
        req_wrong_scheme = _build_request(
            scheme="https",
            host="rovon.example.com",
            headers={"origin": "http://rovon.example.com"},
        )
        with self.assertRaises(HTTPException) as ctx:
            verify_same_origin_request(req_wrong_scheme)
        self.assertEqual(ctx.exception.status_code, 403)

        # Referer fallback blocks cross-origin when Origin & Sec-Fetch-Site are omitted.
        req_bad_ref = _build_request(
            scheme="https",
            host="rovon.example.com",
            headers={"referer": "https://evil.example.com/attack"},
        )
        with self.assertRaises(HTTPException) as ctx2:
            verify_same_origin_request(req_bad_ref)
        self.assertEqual(ctx2.exception.status_code, 403)

        # Matching scheme + host passes.
        req_ok = _build_request(
            scheme="https",
            host="rovon.example.com",
            headers={"origin": "https://rovon.example.com"},
        )
        verify_same_origin_request(req_ok)

    def test_global_per_account_login_rate_limit_across_ips(self) -> None:
        reset_rate_limiters()
        for i in range(LOGIN_MAX_ATTEMPTS_PER_ACCOUNT_GLOBAL):
            check_login_rate_limit(f"203.0.113.{i + 1}", "victim")
        with self.assertRaises(AuthRateLimitError):
            check_login_rate_limit("198.51.100.99", "victim")

    def test_shared_object_cache_clear_requires_default_team_and_all_does_not_wipe_objects(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_acl_obj_") as tmp:
            root = Path(tmp)
            cache_dir = root / "cache"
            obj_dir = cache_dir / "objects"
            obj_dir.mkdir(parents=True)
            cached = obj_dir / "keep.mp4"
            cached.write_bytes(b"shared")

            personal_snap = [
                TeamStorageSnapshot(
                    team_id=uuid.uuid4(),
                    team_name="Personal",
                    is_personal=True,
                    is_default=False,
                    my_role="owner",
                    can_clear_cache=True,
                    datasets=(
                        DatasetStorageSnapshot(
                            dataset_id="ds-p",
                            team_id=uuid.uuid4(),
                            root_path="p/ds-p",
                            camera_keys=(),
                            storage_bytes=10,
                        ),
                    ),
                )
            ]

            with self.assertRaises(StoragePermissionError):
                clear_preview_cache(personal_snap, target="objects", cache_dir=cache_dir)

            # target="all" (even without team_id) must NOT wipe shared objects/.
            clear_preview_cache(personal_snap, target="all", cache_dir=cache_dir)
            self.assertTrue(cached.is_file())

