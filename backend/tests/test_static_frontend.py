"""Tests for FastAPI static frontend delivery, SPA fallback, path safety, and docs toggle."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI

from rovon_server.main import create_app

try:
    from .pg_test_base import asgi_request
except ImportError:
    from pg_test_base import asgi_request


async def _asgi_call(
    target_app: FastAPI,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    raw_headers = [
        (key.lower().encode("latin-1"), val.encode("latin-1"))
        for key, val in (headers or {}).items()
    ]
    path_only, _, query_str = path.partition("?")
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path_only,
        "raw_path": path_only.encode("ascii"),
        "query_string": query_str.encode("ascii"),
        "root_path": "",
        "headers": raw_headers,
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
    }

    request_sent = False
    disconnect_event = asyncio.Event()
    status_code = 500
    response_headers: dict[str, str] = {}
    body_chunks: list[bytes] = []

    async def receive() -> dict[str, object]:
        nonlocal request_sent
        if not request_sent:
            request_sent = True
            return {"type": "http.request", "body": b"", "more_body": False}
        await disconnect_event.wait()
        return {"type": "http.disconnect"}

    async def send(message: dict[str, object]) -> None:
        nonlocal status_code, response_headers
        msg_type = message["type"]
        if msg_type == "http.response.start":
            status_code = int(message["status"])  # type: ignore[arg-type]
            raw_hdrs = message.get("headers") or []
            response_headers = {
                bytes(k).decode("latin-1").lower(): bytes(v).decode("latin-1")
                for k, v in raw_hdrs  # type: ignore[misc]
            }
        elif msg_type == "http.response.body":
            chunk = message.get("body", b"")
            if chunk:
                body_chunks.append(bytes(chunk))  # type: ignore[arg-type]
            if not message.get("more_body", False):
                disconnect_event.set()

    await target_app(scope, receive, send)
    return status_code, response_headers, b"".join(body_chunks)


class StaticFrontendServingTests(unittest.TestCase):
    """Verify static frontend delivery, SPA fallback, caching, and traversal defenses."""

    def test_spa_routes_static_assets_and_security_boundaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            dist_dir = root / "dist"
            (dist_dir / "assets").mkdir(parents=True)
            (dist_dir / "images").mkdir(parents=True)

            index_html = "<!doctype html><html><body><div id='root'>rovon-spa</div></body></html>"
            (dist_dir / "index.html").write_text(index_html, encoding="utf-8")
            (dist_dir / "assets" / "app-abc123.js").write_text("console.log('rovon');", encoding="utf-8")
            (dist_dir / "images" / "rovon-logo.png").write_bytes(b"\x89PNG\r\n\x1a\n")

            outside_secret = root / "secret.txt"
            outside_secret.write_text("do-not-leak", encoding="utf-8")
            symlink_escape = dist_dir / "escape.txt"
            symlink_escape.symlink_to(outside_secret)

            with patch.dict(os.environ, {"ROVON_FRONTEND_DIST_DIR": str(dist_dir)}):
                for spa_path in (
                    "/",
                    "/login",
                    "/home",
                    "/datasets/uuid-123",
                    "/datasets/so101.v1",
                    "/teams/team-abc",
                    "/settings",
                ):
                    status_code, headers, body = asyncio.run(asgi_request("GET", spa_path))
                    self.assertEqual(status_code, 200, f"Expected 200 for {spa_path}")
                    self.assertIn("text/html", headers.get("content-type", ""))
                    self.assertEqual(headers.get("cache-control"), "no-cache")
                    self.assertEqual(headers.get("x-content-type-options"), "nosniff")
                    self.assertEqual(headers.get("x-frame-options"), "DENY")
                    self.assertEqual(body.decode("utf-8"), index_html)

                    head_status, head_headers, head_body = asyncio.run(asgi_request("HEAD", spa_path))
                    self.assertEqual(head_status, 200)
                    self.assertEqual(head_headers.get("cache-control"), "no-cache")
                    self.assertEqual(head_body, b"")

                js_status, js_headers, js_body = asyncio.run(asgi_request("GET", "/assets/app-abc123.js"))
                self.assertEqual(js_status, 200)
                self.assertEqual(js_headers.get("cache-control"), "public, max-age=31536000, immutable")
                self.assertEqual(js_body, b"console.log('rovon');")

                img_status, img_headers, _ = asyncio.run(asgi_request("GET", "/images/rovon-logo.png"))
                self.assertEqual(img_status, 200)
                self.assertEqual(img_headers.get("cache-control"), "public, max-age=3600")

                for missing_asset in ("/assets/missing.js", "/images/missing.png"):
                    miss_status, _, _ = asyncio.run(asgi_request("GET", missing_asset))
                    self.assertEqual(miss_status, 404, f"Expected 404 for {missing_asset}")

                for traversal_path in (
                    "/%2e%2e/secret.txt",
                    "/assets/../../secret.txt",
                    "/escape.txt",
                ):
                    trav_status, _, trav_body = asyncio.run(asgi_request("GET", traversal_path))
                    self.assertEqual(trav_status, 404, f"Expected 404 for {traversal_path}")
                    self.assertNotIn(b"do-not-leak", trav_body)

                api_404_status, _, api_404_body = asyncio.run(asgi_request("GET", "/api/does-not-exist"))
                self.assertEqual(api_404_status, 404)
                self.assertIn("detail", json.loads(api_404_body))

    def test_unbuilt_frontend_returns_503_while_api_remains_healthy(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing_dist = Path(tmp) / "missing-dist"
            with patch.dict(os.environ, {"ROVON_FRONTEND_DIST_DIR": str(missing_dist)}):
                status_root, headers_root, body_root = asyncio.run(asgi_request("GET", "/"))
                self.assertEqual(status_root, 503)
                self.assertEqual(headers_root.get("cache-control"), "no-store")
                self.assertIn("build", body_root.decode("utf-8"))

                health_status, _, health_body = asyncio.run(asgi_request("GET", "/health"))
                self.assertEqual(health_status, 200)
                self.assertEqual(json.loads(health_body), {"status": "ok"})

                auth_status, _, _ = asyncio.run(asgi_request("GET", "/api/auth/config"))
                self.assertEqual(auth_status, 200)

    def test_docs_can_be_disabled_via_env_without_spa_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            dist_dir = Path(tmp) / "dist"
            dist_dir.mkdir(parents=True)
            (dist_dir / "index.html").write_text("<html>spa</html>", encoding="utf-8")

            with patch.dict(
                os.environ,
                {
                    "ROVON_ENABLE_DOCS": "false",
                    "ROVON_FRONTEND_DIST_DIR": str(dist_dir),
                },
            ):
                docs_disabled_app = create_app()
                for doc_path in ("/docs", "/redoc", "/openapi.json"):
                    doc_status, _, doc_body = asyncio.run(_asgi_call(docs_disabled_app, "GET", doc_path))
                    self.assertEqual(doc_status, 404, f"Expected 404 for {doc_path} when docs disabled")
                    self.assertNotIn(b"<html>spa</html>", doc_body)

                health_status, _, health_body = asyncio.run(_asgi_call(docs_disabled_app, "GET", "/health"))
                self.assertEqual(health_status, 200)
                self.assertEqual(json.loads(health_body), {"status": "ok"})

    def test_bundled_frontend_dist_and_cwd_fallback_for_installed_package(self) -> None:
        from rovon_server import database as db

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_cwd = tmp_path / "workspace"
            fake_cwd.mkdir()
            bundled = tmp_path / "site_pkg" / "rovon_server" / "_frontend_dist"
            bundled.mkdir(parents=True)
            (bundled / "index.html").write_text("<html>bundled</html>", encoding="utf-8")

            with (
                patch.dict(os.environ, {"ROVON_FRONTEND_DIST_DIR": ""}),
                patch.object(db, "_is_repo_checkout", return_value=False),
                patch.object(db, "BUNDLED_FRONTEND_DIST_DIR", bundled),
                patch.object(Path, "cwd", return_value=fake_cwd),
            ):
                self.assertEqual(db.get_project_root(), fake_cwd.resolve())
                self.assertEqual(db.get_frontend_dist_dir(), bundled.resolve())


if __name__ == "__main__":
    unittest.main()
