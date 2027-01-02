"""PostgreSQL LISTEN/NOTIFY and async SSE hub for real-time dataset delta sync."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import psycopg
from sqlalchemy import event, func, select
from sqlalchemy.orm import Session

from .database import get_psycopg_conninfo

logger = logging.getLogger(__name__)

DATASET_EVENTS_CHANNEL = "rovon_dataset_events"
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
    changed_fields: Sequence[str] = (),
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
        "changed_fields": list(changed_fields),
        "timestamp": datetime.now(UTC).isoformat(),
    }
    serialized = json.dumps(payload, separators=(",", ":"))
    if len(serialized.encode("utf-8")) > PG_NOTIFY_MAX_PAYLOAD_BYTES:
        payload["affected_episode_ids"] = []
        payload["requires_window_sync"] = True
        serialized = json.dumps(payload, separators=(",", ":"))

    db.execute(select(func.pg_notify(DATASET_EVENTS_CHANNEL, serialized)))
    return payload


def emit_presence_event_in_tx(
    db: Session,
    *,
    dataset_id: str,
    actor_id: str | None = None,
    episode_id: str | None = None,
    reason: str = "presence_updated",
) -> dict[str, Any]:
    """Emit a transactional PostgreSQL ``NOTIFY`` event when episode presence or locks change."""
    payload: dict[str, Any] = {
        "type": "presence_changed",
        "dataset_id": dataset_id,
        "actor_id": actor_id,
        "episode_id": episode_id,
        "reason": reason,
        "timestamp": datetime.now(UTC).isoformat(),
    }
    serialized = json.dumps(payload, separators=(",", ":"))
    db.execute(select(func.pg_notify(DATASET_EVENTS_CHANNEL, serialized)))
    return payload


def emit_access_change_in_tx(
    db: Session,
    *,
    team_id: uuid.UUID | None = None,
    user_id: uuid.UUID | None = None,
    dataset_id: str | None = None,
    session_id: uuid.UUID | None = None,
    reason: str = "access_changed",
) -> dict[str, Any]:
    """Emit a transactional access-change signal so active SSE streams re-verify immediately."""
    payload: dict[str, Any] = {
        "type": "access_changed",
        "team_id": str(team_id) if team_id is not None else None,
        "user_id": str(user_id) if user_id is not None else None,
        "dataset_id": dataset_id,
        "session_id": str(session_id) if session_id is not None else None,
        "reason": reason,
        "timestamp": datetime.now(UTC).isoformat(),
    }
    serialized = json.dumps(payload, separators=(",", ":"))
    db.execute(select(func.pg_notify(DATASET_EVENTS_CHANNEL, serialized)))
    pending = db.info.setdefault("_rovon_pending_access_events", [])
    if isinstance(pending, list):
        pending.append(payload)
    return payload


def emit_job_cancel_in_tx(
    db: Session,
    *,
    job_kind: str,
    job_id: str,
) -> dict[str, Any]:
    """Broadcast a cross-node job cancellation signal over PostgreSQL ``NOTIFY``."""
    payload: dict[str, Any] = {
        "type": "job_cancel_requested",
        "job_kind": job_kind,
        "job_id": job_id,
        "timestamp": datetime.now(UTC).isoformat(),
    }
    serialized = json.dumps(payload, separators=(",", ":"))
    db.execute(select(func.pg_notify(DATASET_EVENTS_CHANNEL, serialized)))
    return payload


@dataclass(frozen=True)
class _SubscriberMeta:
    """Metadata used to target access-change re-verification signals to SSE subscribers."""

    dataset_id: str
    user_id: str | None = None
    team_id: str | None = None
    session_id: str | None = None
    actor_id: str | None = None


class DatasetEventHub:
    """In-process fan-out hub fed by a background PostgreSQL ``LISTEN`` connection."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers: dict[
            str, set[tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]]
        ] = {}
        self._subscriber_meta: dict[
            tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]],
            _SubscriberMeta,
        ] = {}
        self._stop_event = threading.Event()
        self._listener_thread: threading.Thread | None = None
        self._database_url: str | None = None
        self._job_cancel_listeners: dict[str, list[Callable[[str], None]]] = {}

    def register_job_cancel_listener(
        self,
        job_kind: str,
        callback: Callable[[str], None],
    ) -> None:
        """Register an in-process listener invoked when PG ``NOTIFY`` cancels a job."""
        with self._lock:
            listeners = self._job_cancel_listeners.setdefault(job_kind, [])
            if callback not in listeners:
                listeners.append(callback)

    def register(
        self,
        dataset_id: str,
        *,
        user_id: str | None = None,
        team_id: str | None = None,
        session_id: str | None = None,
        actor_id: str | None = None,
    ) -> tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]]:
        """Register an asyncio subscriber queue for ``dataset_id``."""
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=SUBSCRIBER_QUEUE_MAXSIZE)
        entry = (loop, queue)
        with self._lock:
            self._subscribers.setdefault(dataset_id, set()).add(entry)
            self._subscriber_meta[entry] = _SubscriberMeta(
                dataset_id=dataset_id,
                user_id=user_id,
                team_id=team_id,
                session_id=session_id,
                actor_id=actor_id,
            )
        return entry

    def has_actor(self, dataset_id: str, actor_id: str) -> bool:
        """Return True when another SSE connection for ``actor_id`` is still registered on ``dataset_id``."""
        with self._lock:
            for entry in self._subscribers.get(dataset_id, ()):
                meta = self._subscriber_meta.get(entry)
                if meta is not None and meta.actor_id == actor_id:
                    return True
        return False

    def unregister(
        self,
        dataset_id: str,
        entry: tuple[asyncio.AbstractEventLoop, asyncio.Queue[dict[str, Any]]],
    ) -> None:
        """Unregister a previously registered subscriber queue."""
        with self._lock:
            subs = self._subscribers.get(dataset_id)
            if subs is not None:
                subs.discard(entry)
                if not subs:
                    self._subscribers.pop(dataset_id, None)
            self._subscriber_meta.pop(entry, None)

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
                dropped = queue.get_nowait()
            except asyncio.QueueEmpty:
                dropped = None
            # Never drop an access-revocation signal when shedding stale mutation events.
            if dropped is not None and dropped.get("type") == "access_changed":
                if event.get("type") != "access_changed":
                    event = dropped
            elif event.get("type") != "access_changed":
                event = {**event, "requires_window_sync": True}
        try:
            queue.put_nowait(event)
        except asyncio.QueueFull:
            pass

    @staticmethod
    def _matches_access_change(meta: _SubscriberMeta, event: dict[str, Any]) -> bool:
        target_dataset = event.get("dataset_id")
        target_user = event.get("user_id")
        target_team = event.get("team_id")
        target_session = event.get("session_id")

        if target_dataset is not None and meta.dataset_id == str(target_dataset):
            return True
        if target_session is not None and meta.session_id == str(target_session):
            return True
        if target_user is not None:
            if meta.user_id != str(target_user):
                return False
            if target_team is not None and meta.team_id is not None and meta.team_id != str(target_team):
                return False
            return True
        if target_team is not None and meta.team_id == str(target_team):
            return True
        return False

    def publish_local(self, event: dict[str, Any]) -> None:
        """Fan out a parsed mutation, access-change, or job-cancel event locally."""
        if event.get("type") == "job_cancel_requested":
            job_kind = str(event.get("job_kind") or "")
            job_id = str(event.get("job_id") or "")
            if not job_kind or not job_id:
                return
            with self._lock:
                listeners = list(self._job_cancel_listeners.get(job_kind, ()))
            for cb in listeners:
                try:
                    cb(job_id)
                except Exception:
                    logger.warning("Job cancel listener failed for %s/%s", job_kind, job_id, exc_info=True)
            return

        if event.get("type") == "access_changed":
            with self._lock:
                targets = [
                    entry
                    for entry, meta in self._subscriber_meta.items()
                    if self._matches_access_change(meta, event)
                ]
            for loop, queue in targets:
                if loop.is_closed():
                    continue
                try:
                    loop.call_soon_threadsafe(self._enqueue_on_loop, queue, event)
                except RuntimeError:
                    continue
            return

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
        needs_resync = False
        while not self._stop_event.is_set():
            try:
                conninfo = get_psycopg_conninfo(self._database_url)
                with psycopg.connect(conninfo, autocommit=True) as conn:
                    conn.execute(f"LISTEN {DATASET_EVENTS_CHANNEL}")
                    backoff_s = PG_LISTEN_RECONNECT_MIN_S
                    if needs_resync:
                        needs_resync = False
                        with self._lock:
                            active_datasets = list(self._subscribers.keys())
                        now_iso = datetime.now(UTC).isoformat()
                        for ds_id in active_datasets:
                            self.publish_local(
                                {
                                    "type": "dataset_mutated",
                                    "dataset_id": ds_id,
                                    "actor_id": "system",
                                    "op_type": "resync",
                                    "action_label": "Reconnect Resync",
                                    "affected_episode_ids": [],
                                    "requires_window_sync": True,
                                    "changed_fields": [],
                                    "timestamp": now_iso,
                                }
                            )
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
                needs_resync = True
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
                name="rovon-pg-listen",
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


@event.listens_for(Session, "after_commit")
def _flush_pending_access_events_after_commit(session: Session) -> None:
    pending = session.info.pop("_rovon_pending_access_events", None)
    if not pending:
        return
    for payload in pending:
        dataset_event_hub.publish_local(payload)


@event.listens_for(Session, "after_rollback")
def _discard_pending_access_events_after_rollback(session: Session) -> None:
    session.info.pop("_rovon_pending_access_events", None)
