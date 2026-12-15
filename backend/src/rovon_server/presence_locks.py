"""Lease-based episode lock enforcement, pruning, and presence serialization helpers."""

from __future__ import annotations

import os
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, EpisodePresence, Team, User
from .models import PresenceMode, PresenceParticipant
from .profile import build_avatar_url
from .realtime import emit_presence_event_in_tx, emit_team_settings_event_in_tx

PRESENCE_LEASE_TTL_S = 45
ENV_DEFAULT_EPISODE_AUTO_LOCK = "ROVON_DEFAULT_EPISODE_AUTO_LOCK"
PRESENCE_MODE_EDITING: PresenceMode = "editing"
PRESENCE_MODE_VIEWING: PresenceMode = "viewing"


class EpisodeLockedError(RuntimeError):
    """Raised when an operation targets an episode currently locked by another editor."""

    def __init__(self, episode_id: str, locked_by: PresenceParticipant, message: str) -> None:
        super().__init__(message)
        self.episode_id = episode_id
        self.locked_by = locked_by
        self.message = message


def is_default_episode_auto_lock_enabled() -> bool:
    """Return True when ``ROVON_DEFAULT_EPISODE_AUTO_LOCK`` is explicitly enabled."""
    raw = os.getenv(ENV_DEFAULT_EPISODE_AUTO_LOCK)
    if raw is None or not raw.strip():
        return False
    return raw.strip().lower() in ("1", "true", "yes", "on")


def as_utc_iso(dt: datetime) -> str:
    """Format a datetime as an ISO-8601 UTC timestamp string."""
    utc_dt = dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    return utc_dt.isoformat()


def parse_episode_uuid(raw_id: str | uuid.UUID | None) -> uuid.UUID | None:
    """Parse an optional episode UUID string, returning ``None`` when blank or invalid."""
    if raw_id is None:
        return None
    if isinstance(raw_id, uuid.UUID):
        return raw_id
    cleaned = str(raw_id).strip()
    if not cleaned:
        return None
    try:
        return uuid.UUID(cleaned)
    except ValueError:
        return None


def prune_expired_presence(
    db: Session,
    *,
    dataset_id: str | None = None,
    episode_ids: Sequence[uuid.UUID] | None = None,
    now: datetime | None = None,
) -> int:
    """Delete expired presence lease rows and return the number removed."""
    cutoff = now or datetime.now(UTC)
    stmt = delete(EpisodePresence).where(EpisodePresence.expires_at <= cutoff)
    if dataset_id is not None:
        stmt = stmt.where(EpisodePresence.dataset_id == dataset_id)
    if episode_ids:
        stmt = stmt.where(EpisodePresence.episode_id.in_(list(episode_ids)))
    result = db.execute(stmt)
    return int(result.rowcount or 0)


def load_episode_indices(
    db: Session,
    dataset_ids: Sequence[str],
    episode_ids: Sequence[uuid.UUID],
) -> dict[uuid.UUID, int]:
    """Resolve 0-based ordinal indices for active curated episodes using window functions."""
    unique_ds = sorted({ds for ds in dataset_ids if ds})
    unique_eps = list({ep for ep in episode_ids if ep is not None})
    if not unique_ds or not unique_eps:
        return {}

    ranked = (
        select(
            CuratedEpisode.id.label("id"),
            (
                func.row_number().over(
                    partition_by=CuratedEpisode.dataset_id,
                    order_by=CuratedEpisode.sort_key.asc(),
                )
                - 1
            ).label("ordinal_index"),
        )
        .where(CuratedEpisode.dataset_id.in_(unique_ds))
        .subquery()
    )
    rows = db.execute(
        select(ranked.c.id, ranked.c.ordinal_index).where(ranked.c.id.in_(unique_eps))
    ).all()
    return {ep_id: int(idx) for ep_id, idx in rows}


def to_participant(
    row: EpisodePresence,
    user: User,
    episode_index_map: dict[uuid.UUID, int],
) -> PresenceParticipant:
    """Serialize an ``EpisodePresence`` + ``User`` pair into ``PresenceParticipant``."""
    mode_val: PresenceMode = (
        PRESENCE_MODE_EDITING if row.mode == PRESENCE_MODE_EDITING else PRESENCE_MODE_VIEWING
    )
    ep_id_str = str(row.episode_id) if row.episode_id is not None else None
    ep_idx = episode_index_map.get(row.episode_id) if row.episode_id is not None else None
    return PresenceParticipant(
        actor_id=row.actor_id,
        user_id=str(user.id),
        username=user.username,
        display_name=user.display_name,
        avatar_url=build_avatar_url(user.id, user.avatar_version),
        dataset_id=row.dataset_id,
        episode_id=ep_id_str,
        episode_index=ep_idx,
        can_edit=bool(row.can_edit),
        mode=mode_val,
        has_lock=bool(row.has_lock),
        acquired_at=as_utc_iso(row.acquired_at),
        last_heartbeat_at=as_utc_iso(row.last_heartbeat_at),
        expires_at=as_utc_iso(row.expires_at),
    )


def participant_sort_key(p: PresenceParticipant) -> tuple[int, int, str, str]:
    """Order presence participants: lock holder -> editors -> viewers, then episode index."""
    return (
        0 if p.has_lock else (1 if p.mode == PRESENCE_MODE_EDITING else 2),
        p.episode_index if p.episode_index is not None else 10**9,
        p.display_name.lower(),
        p.actor_id,
    )


def assert_episodes_not_locked_by_other(
    db: Session,
    *,
    dataset_id: str,
    episode_ids: Sequence[uuid.UUID | str],
    actor_id: str,
) -> None:
    """Enforce exclusive lock checks when the dataset's team enables ``episode_auto_lock``."""
    team = db.scalar(
        select(Team).join(Dataset, Dataset.team_id == Team.id).where(Dataset.id == dataset_id)
    )
    if team is None or team.is_personal or not team.episode_auto_lock:
        return

    parsed_ids = [uid for uid in (parse_episode_uuid(ep_id) for ep_id in episode_ids) if uid is not None]
    if not parsed_ids:
        return

    now = datetime.now(UTC)
    prune_expired_presence(db, dataset_id=dataset_id, episode_ids=parsed_ids, now=now)

    holder_row = db.execute(
        select(EpisodePresence, User)
        .join(User, EpisodePresence.user_id == User.id)
        .where(
            EpisodePresence.dataset_id == dataset_id,
            EpisodePresence.episode_id.in_(parsed_ids),
            EpisodePresence.has_lock.is_(True),
            EpisodePresence.expires_at > now,
            EpisodePresence.actor_id != actor_id,
        )
        .limit(1)
    ).first()
    if holder_row is None:
        return

    holder_presence, holder_user = holder_row
    ep_idx_map = load_episode_indices(db, [dataset_id], parsed_ids)
    participant = to_participant(holder_presence, holder_user, ep_idx_map)
    raise EpisodeLockedError(
        episode_id=str(holder_presence.episode_id),
        locked_by=participant,
        message=(
            f"Episode is currently locked for editing by "
            f"{holder_user.display_name} (@{holder_user.username})."
        ),
    )


def transfer_actor_lock_to_episode(
    db: Session,
    *,
    dataset_id: str,
    actor_id: str,
    from_episode_id: uuid.UUID,
    to_episode_id: uuid.UUID,
) -> None:
    """Move an actor's active lock from ``from_episode_id`` to ``to_episode_id`` (e.g. after split)."""
    row = db.scalar(
        select(EpisodePresence)
        .where(
            EpisodePresence.dataset_id == dataset_id,
            EpisodePresence.actor_id == actor_id,
            EpisodePresence.episode_id == from_episode_id,
            EpisodePresence.has_lock.is_(True),
        )
        .with_for_update()
    )
    if row is None:
        return
    now = datetime.now(UTC)
    row.episode_id = to_episode_id
    row.acquired_at = now
    row.last_heartbeat_at = now
    row.expires_at = now + timedelta(seconds=PRESENCE_LEASE_TTL_S)
    db.flush()
    emit_presence_event_in_tx(
        db,
        dataset_id=dataset_id,
        actor_id=actor_id,
        episode_id=str(to_episode_id),
        reason="lock_transferred",
    )


def clear_team_locks(db: Session, *, team_id: uuid.UUID, episode_auto_lock: bool) -> list[str]:
    """Release all active episode locks across datasets in ``team_id`` and broadcast settings change."""
    dataset_ids = list(
        db.scalars(select(Dataset.id).where(Dataset.team_id == team_id)).all()
    )
    if not dataset_ids:
        return []

    if not episode_auto_lock:
        locked_rows = list(
            db.scalars(
                select(EpisodePresence)
                .where(
                    EpisodePresence.dataset_id.in_(dataset_ids),
                    EpisodePresence.has_lock.is_(True),
                )
                .with_for_update()
            ).all()
        )
        for row in locked_rows:
            row.has_lock = False
            row.mode = PRESENCE_MODE_EDITING if row.can_edit and row.episode_id else PRESENCE_MODE_VIEWING
        db.flush()

    for ds_id in dataset_ids:
        emit_team_settings_event_in_tx(
            db,
            dataset_id=ds_id,
            team_id=team_id,
            episode_auto_lock=episode_auto_lock,
        )
        emit_presence_event_in_tx(
            db,
            dataset_id=ds_id,
            reason="team_settings_changed",
        )
    return dataset_ids
