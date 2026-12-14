"""Shared PostgreSQL transaction-isolated test harness for Rovon backend tests."""

from __future__ import annotations

import asyncio
import threading
import unittest
import uuid
from collections.abc import Iterator
from http.cookies import SimpleCookie

from sqlalchemy.orm import Session

from rovon_server.auth import SESSION_COOKIE_NAME, reset_rate_limiters
from rovon_server.database import dispose_engine, get_db, get_engine, init_db
from rovon_server.main import app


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
        self._auth_cookie_header: dict[str, str] | None = None
        self._authenticated_user_id: str | None = None
        self._authenticated_username: str | None = None
        self.connection = get_engine().connect()
        self.outer_tx = self.connection.begin()
        self.db = Session(
            bind=self.connection,
            autoflush=False,
            autocommit=False,
            expire_on_commit=False,
            join_transaction_mode="create_savepoint",
        )

        self._db_lock = threading.Lock()

        def _override_get_db() -> Iterator[Session]:
            # Isolate each HTTP request inside a nested SAVEPOINT so 4xx HTTPExceptions
            # roll back only that request without discarding setUp() or earlier requests.
            # Why lock enter/exit only (not across yield): FastAPI keeps yield dependencies
            # open across StreamingResponse lifetimes, so holding a lock across yield deadlocks
            # SSE tests; locking begin_nested/commit/rollback still prevents after_commit
            # callbacks from waking an SSE coroutine mid-commit on the shared test Session.
            with self._db_lock:
                nested = self.db.begin_nested()
            try:
                yield self.db
            except BaseException:
                with self._db_lock:
                    if nested.is_active:
                        nested.rollback()
                raise
            else:
                with self._db_lock:
                    try:
                        self.db.flush()
                        if nested.is_active:
                            nested.commit()
                    except BaseException:
                        if nested.is_active:
                            nested.rollback()
                        raise

        app.dependency_overrides[get_db] = _override_get_db

    def tearDown(self) -> None:
        self._auth_cookie_header = None
        self._authenticated_user_id = None
        self._authenticated_username = None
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

    @property
    def auth_headers(self) -> dict[str, str]:
        """Return the active session cookie header for raw ``asgi_request`` calls."""
        return dict(self._auth_cookie_header or {})

    @property
    def authenticated_user_id(self) -> str:
        """Return the active authenticated user's UUID string."""
        assert self._authenticated_user_id is not None
        return self._authenticated_user_id

    @property
    def authenticated_username(self) -> str:
        """Return the active authenticated user's username."""
        assert self._authenticated_username is not None
        return self._authenticated_username

    def assign_default_team_owner(self, username: str | None = None) -> None:
        """Explicitly assign ``username`` (or active test user) as owner of the shared Default team."""
        from rovon_server.teams import assign_default_team_owner as _assign_default_owner

        target = username or self.authenticated_username
        _assign_default_owner(self.db, target)
        self.db.flush()

    def scoped_actor_id(self, raw_actor_id: str) -> str:
        """Return the server-scoped actor ID matching ``get_actor_id``."""
        return f"{self.authenticated_user_id}:{raw_actor_id}"[:128]

    def register_extra_user(
        self,
        username: str | None = None,
        password: str = "TestPass123",
    ) -> tuple[str, dict[str, str]]:
        """Register an additional isolated user and return ``(user_id, cookie_headers)`` without overwriting active session."""
        import json as json_mod

        reset_rate_limiters()
        chosen_username = username or f"TestUser{uuid.uuid4().hex[:8]}"
        status_code, hdrs, body = asyncio.run(
            asgi_request(
                "POST",
                "/api/auth/register",
                headers={"content-type": "application/json"},
                body=json_mod.dumps({"username": chosen_username, "password": password}).encode("utf-8"),
            )
        )
        self.assertEqual(status_code, 201)
        payload = json_mod.loads(body)
        user_id = str(payload["user"]["id"])
        jar = SimpleCookie()
        jar.load(hdrs.get("set-cookie", ""))
        morsel = jar.get(SESSION_COOKIE_NAME)
        self.assertIsNotNone(morsel)
        assert morsel is not None
        return user_id, {"cookie": f"{SESSION_COOKIE_NAME}={morsel.value}"}

    def authenticate_test_user(
        self,
        username: str | None = None,
        password: str = "TestPass123",
    ) -> dict[str, str]:
        """Register an isolated test user inside the transaction and attach its cookie to ``request()``."""
        import json as json_mod

        reset_rate_limiters()
        chosen_username = username or f"TestUser{uuid.uuid4().hex[:8]}"
        status_code, hdrs, body = self.request(
            "POST",
            "/api/auth/register",
            json_body={"username": chosen_username, "password": password},
        )
        self.assertEqual(status_code, 201)
        payload = json_mod.loads(body)
        self._authenticated_user_id = str(payload["user"]["id"])
        self._authenticated_username = str(payload["user"]["username"])
        jar = SimpleCookie()
        jar.load(hdrs.get("set-cookie", ""))
        morsel = jar.get(SESSION_COOKIE_NAME)
        self.assertIsNotNone(morsel)
        assert morsel is not None
        self._auth_cookie_header = {"cookie": f"{SESSION_COOKIE_NAME}={morsel.value}"}
        return self.auth_headers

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
        if self._auth_cookie_header and not any(
            k.lower() == "cookie" for k in merged_headers
        ):
            merged_headers.update(self._auth_cookie_header)
        raw_body = b""
        if json_body is not None:
            raw_body = json_mod.dumps(json_body).encode("utf-8")
            merged_headers.setdefault("content-type", "application/json")
        return asyncio.run(asgi_request(method, path, headers=merged_headers, body=raw_body))
