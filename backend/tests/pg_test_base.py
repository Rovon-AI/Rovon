"""Shared PostgreSQL transaction-isolated test harness for TickLab backend tests."""

from __future__ import annotations

import asyncio
import unittest
from collections.abc import Iterator

from sqlalchemy.orm import Session

from ticklab_server.database import dispose_engine, get_db, get_engine, init_db
from ticklab_server.main import app


async def asgi_request(
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    body: bytes = b"",
) -> tuple[int, dict[str, str], bytes]:
    """Invoke the FastAPI ASGI app directly without requiring external HTTP client packages."""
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
            return {"type": "http.request", "body": body, "more_body": False}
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

    await app(scope, receive, send)
    return status_code, response_headers, b"".join(body_chunks)


class PostgreSQLTransactionTestCase(unittest.TestCase):
    """Base TestCase isolating each test inside a rolled-back PostgreSQL transaction.

    Why: running every test against real PostgreSQL guarantees native ``JSONB`` and
    ``UUID`` behavior matches production while rolling back ``outer_tx`` keeps the
    database spotless after each test case.
    """

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        init_db()

    @classmethod
    def tearDownClass(cls) -> None:
        try:
            dispose_engine()
        finally:
            super().tearDownClass()

    def setUp(self) -> None:
        super().setUp()
        self.connection = get_engine().connect()
        self.outer_tx = self.connection.begin()
        self.db = Session(
            bind=self.connection,
            autoflush=False,
            autocommit=False,
            expire_on_commit=False,
            join_transaction_mode="create_savepoint",
        )

        def _override_get_db() -> Iterator[Session]:
            # Isolate each HTTP request inside a nested SAVEPOINT so 4xx HTTPExceptions
            # roll back only that request without discarding setUp() or earlier requests.
            with self.db.begin_nested():
                yield self.db
                self.db.flush()

        app.dependency_overrides[get_db] = _override_get_db

    def tearDown(self) -> None:
        app.dependency_overrides.pop(get_db, None)
        try:
            try:
                self.db.close()
            finally:
                try:
                    self.outer_tx.rollback()
                finally:
                    self.connection.close()
        finally:
            super().tearDown()

    def request(
        self,
        method: str,
        path: str,
        headers: dict[str, str] | None = None,
        json_body: object | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        """Execute an ASGI request inside the active PostgreSQL test transaction."""
        import json as json_mod

        merged_headers = dict(headers or {})
        raw_body = b""
        if json_body is not None:
            raw_body = json_mod.dumps(json_body).encode("utf-8")
            merged_headers.setdefault("content-type", "application/json")
        return asyncio.run(asgi_request(method, path, headers=merged_headers, body=raw_body))
