"""Regression tests for proxy-trust gating, ZIP/template validation, and SSE eviction."""

from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from fastapi import HTTPException
from starlette.requests import Request

from rovon_server.auth_security import (
    is_trusted_proxy,
    should_set_secure_cookie,
    verify_same_origin_request,
)
from rovon_server.import_validation import (
    MAX_ZIP_MEMBERS,
    ImportValidationError,
    _safe_format_template,
    _validate_path_template,
    validate_and_extract_zip,
)
from rovon_server.rate_limit import get_client_ip
from rovon_server.realtime import DatasetEventHub


def _make_request(
    *,
    method: str = "POST",
    client_host: str = "203.0.113.10",
    headers: dict[str, str] | None = None,
) -> Request:
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "method": method,
        "path": "/api/test",
        "headers": raw_headers,
        "client": (client_host, 12345),
        "scheme": "http",
    }
    return Request(scope)


class TestTrustedProxyGating(unittest.TestCase):
    def test_forwarded_headers_ignored_when_proxy_not_trusted(self) -> None:
        req = _make_request(
            client_host="198.51.100.7",
            headers={
                "host": "internal.example",
                "origin": "https://spoofed.example",
                "x-forwarded-for": "1.2.3.4",
                "x-forwarded-proto": "https",
                "x-forwarded-host": "spoofed.example",
            },
        )
        with mock.patch.dict(os.environ, {"ROVON_TRUSTED_PROXIES": ""}, clear=False):
            self.assertFalse(is_trusted_proxy(req))
            self.assertEqual(get_client_ip(req), "198.51.100.7")
            self.assertFalse(should_set_secure_cookie(req))
            with self.assertRaises(HTTPException) as ctx:
                verify_same_origin_request(req)
            self.assertEqual(ctx.exception.status_code, 403)

    def test_forwarded_headers_honored_when_proxy_is_trusted(self) -> None:
        req = _make_request(
            client_host="10.0.0.5",
            headers={
                "host": "internal.example",
                "origin": "https://app.example",
                "x-forwarded-for": "203.0.113.42, 10.0.0.5",
                "x-forwarded-proto": "https",
                "x-forwarded-host": "app.example",
            },
        )
        with mock.patch.dict(os.environ, {"ROVON_TRUSTED_PROXIES": "10.0.0.0/8"}, clear=False):
            self.assertTrue(is_trusted_proxy(req))
            self.assertEqual(get_client_ip(req), "203.0.113.42")
            self.assertTrue(should_set_secure_cookie(req))
            verify_same_origin_request(req)


class TestImportValidationHardening(unittest.TestCase):
    def test_validate_path_template_accepts_standard_templates(self) -> None:
        tpl = "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4"
        self.assertEqual(_validate_path_template(tpl, allow_video_key=True), tpl)
        formatted = _safe_format_template(
            tpl,
            allow_video_key=True,
            chunk_index=1,
            file_index=2,
            video_key="cam_0",
        )
        self.assertEqual(formatted, "videos/cam_0/chunk-001/file-002.mp4")

    def test_validate_path_template_rejects_unsafe_placeholders_and_traversal(self) -> None:
        bad_templates = [
            "data/{chunk_index.__class__}.parquet",
            "data/{unknown}.parquet",
            "data/{video_key}.parquet",
            "data/{chunk_index:9999999d}.parquet",
            "../escape/{chunk_index:03d}.parquet",
            "/abs/{chunk_index:03d}.parquet",
        ]
        for tpl in bad_templates:
            with self.assertRaises(ImportValidationError, msg=tpl):
                _validate_path_template(tpl, allow_video_key=False)

    def test_zip_member_limit_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            zip_path = Path(tmp) / "too_many.zip"
            extract_dir = Path(tmp) / "out"
            extract_dir.mkdir()
            with zipfile.ZipFile(zip_path, "w") as zf:
                zf.writestr("a.txt", b"ok")
            with mock.patch("rovon_server.import_validation.MAX_ZIP_MEMBERS", 0):
                self.assertGreater(MAX_ZIP_MEMBERS, 0)
                with self.assertRaises(ImportValidationError):
                    validate_and_extract_zip(zip_path, extract_dir)


class TestRealtimeAccessChangeEviction(unittest.TestCase):
    def test_access_changed_event_preserved_when_queue_full(self) -> None:
        hub = DatasetEventHub()
        queue: asyncio.Queue[dict[str, object]] = asyncio.Queue(maxsize=1)
        revoke_event = {"type": "access_changed", "reason": "member_banned"}
        mutation_event = {"type": "dataset_mutated", "requires_window_sync": False}

        hub._enqueue_on_loop(queue, revoke_event)
        hub._enqueue_on_loop(queue, mutation_event)

        self.assertEqual(queue.get_nowait(), revoke_event)

    def test_mutation_event_sets_window_sync_when_shedding_mutation(self) -> None:
        hub = DatasetEventHub()
        queue: asyncio.Queue[dict[str, object]] = asyncio.Queue(maxsize=1)
        hub._enqueue_on_loop(queue, {"type": "dataset_mutated", "id": 1})
        hub._enqueue_on_loop(queue, {"type": "dataset_mutated", "id": 2})

        kept = queue.get_nowait()
        self.assertEqual(kept["id"], 2)
        self.assertTrue(kept["requires_window_sync"])
