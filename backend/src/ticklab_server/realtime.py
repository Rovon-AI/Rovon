"""PostgreSQL LISTEN/NOTIFY and async SSE hub for real-time dataset delta sync."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any

import psycopg
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .database import get_psycopg_conninfo

logger = logging.getLogger(__name__)

DATASET_EVENTS_CHANNEL = "ticklab_dataset_events"
SUBSCRIBER_QUEUE_MAXSIZE = 128
SSE_HEARTBEAT_INTERVAL_S = 15.0
PG_LISTEN_TIMEOUT_S = 1.0
PG_LISTEN_RECONNECT_MIN_S = 1.0
PG_LISTEN_RECONNECT_MAX_S = 5.0
PG_NOTIFY_MAX_PAYLOAD_BYTES = 7500


def emit_dataset_event_in_tx(
    db: Session,
    *,
    dataset_id: str,
    actor_id: str,
    op_type: str,
    action_label: str,
    affected_episode_ids: Sequence[str],
    requires_window_sync: bool,
) -> dict[str, Any]:
    """Emit a transactional PostgreSQL ``NOTIFY`` event delivered only after commit."""
    payload: dict[str, Any] = {
        "type": "dataset_mutated",
        "dataset_id": dataset_id,
        "actor_id": actor_id,
        "op_type": op_type,
        "action_label": action_label,
        "affected_episode_ids": list(affected_episode_ids),
        "requires_window_sync": bool(requires_window_sync),
        "timestamp": datetime.now(UTC).isoformat(),
    }
    serialized = json.dumps(payload, separators=(",", ":"))
    if len(serialized.encode("utf-8")) > PG_NOTIFY_MAX_PAYLOAD_BYTES:
        payload["affected_episode_ids"] = []
        payload["requires_window_sync"] = True
        serialized = json.dumps(payload, separators=(",", ":"))

    db.execute(select(func.pg_notify(DATASET_EVENTS_CHANNEL, serialized)))
    return payload


class DatasetEventHub:
    """In-process fan-out hub fed by a background PostgreSQL ``LISTEN`` connection."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: dict[
            str, set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]]
        ] = {}
        self._stop_event = threading.Event()
        self._listener_thread: threading.Thread | None = None
        self._database_url: str | None = None

    def register(
        self, dataset_id: str
    ) -> tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]:
        """Register an asyncio subscriber queue for ``dataset_id``."""
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=SUBSCRIBER_QUEUE_MAXSIZE)
        entry = (loop, queue)
        with self._lock:
            self._subscribers.setdefault(dataset_id, set()).add(entry)
        return entry

    def unregister(
        self,
        dataset_id: str,
        entry: tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]],
    ) -> None:
        """Unregister a previously registered subscriber queue."""
        with self._lock:
            subs = self._subscribers.get(dataset_id)
            if subs is None:
                return
            subs.discard(entry)
            if not subs:
                self._subscribers.pop(dataset_id, None)

    def subscriber_count(self, dataset_id: str | None = None) -> int:
        """Return active subscriber count (for monitoring and tests)."""
        with self._lock:
            if dataset_id is not None:
                return len(self._subscribers.get(dataset_id, ()))
            return sum(len(subs) for subs in self._subscribers.values())

    def _enqueue_on_loop(
        self, queue: asyncio.Queue[dict[str, Any]], event: dict[str, Any]
    ) -> None:
        if queue.full():
            try:
                queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
            event = {**event, "requires_window_sync": True}
        try:
            queue.put_nowait(event)
        except asyncio.QueueFull:
            pass

    def publish_local(self, event: dict[str, Any]) -> None:
        """Fan out a parsed mutation event to all active SSE subscribers for that dataset."""
        dataset_id = str(event.get("dataset_id") or "")
        if not dataset_id:
            return
        with self._lock:
            targets = list(self._subscribers.get(dataset_id, ()))
        for loop, queue in targets:
            if loop.is_closed():
                continue
            try:
                loop.call_soon_threadsafe(self._enqueue_on_loop, queue, event)
            except RuntimeError:
                continue

    def _listen_loop(self) -> None:
        backoff_s = PG_LISTEN_RECONNECT_MIN_S
        while not self._stop_event.is_set():
            try:
                conninfo = get_psycopg_conninfo(self._database_url)
                with psycopg.connect(conninfo, autocommit=True) as conn:
                    conn.execute(f"LISTEN {DATASET_EVENTS_CHANNEL}")
                    backoff_s = PG_LISTEN_RECONNECT_MIN_S
                    while not self._stop_event.is_set():
                        for notify in conn.notifies(timeout=PG_LISTEN_TIMEOUT_S):
                            if self._stop_event.is_set():
                                break
                            try:
                                payload = json.loads(notify.payload)
                            except json.JSONDecodeError:
                                logger.warning(
                                    "Ignoring malformed PG notify payload: %r", notify.payload
                                )
                                continue
                            if isinstance(payload, dict):
                                self.publish_local(payload)
            except Exception as exc:
                if self._stop_event.is_set():
                    break
                logger.warning("PostgreSQL LISTEN loop error (%s); retrying in %.1fs", exc, backoff_s)
                if self._stop_event.wait(backoff_s):
                    break
                backoff_s = min(PG_LISTEN_RECONNECT_MAX_S, backoff_s * 2.0)

    def start(self, database_url: str | None = None) -> None:
        """Start the background PostgreSQL LISTEN thread if not already running."""
        with self._lock:
            if self._listener_thread is not None and self._listener_thread.is_alive():
                return
            self._database_url = database_url
            self._stop_event.clear()
            self._listener_thread = threading.Thread(
                target=self._listen_loop,
                name="ticklab-pg-listen",
                daemon=True,
            )
            self._listener_thread.start()

    def stop(self) -> None:
        """Signal the background LISTEN thread to stop and wait briefly for exit."""
        self._stop_event.set()
        thread = self._listener_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=PG_LISTEN_TIMEOUT_S + 1.0)
        self._listener_thread = None


dataset_event_hub = DatasetEventHub()
