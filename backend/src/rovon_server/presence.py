"""Real-time dataset presence tracking and optional lease-based episode locks."""

from __future__ import annotations

import os
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, EpisodePresence, Team, User
from .models import (
    DatasetActiveUsersSummary,
    DatasetPresenceResponse,
    PresenceMode,
    PresenceParticipant,
    PresenceUpdateResponse,
    TeamPresenceResponse,
)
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


def _as_utc_iso(dt: datetime) -> str:
    utc_dt = dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    return utc_dt.isoformat()


def _parse_episode_uuid(raw_id: str | uuid.UUID | None) -> uuid.UUID | None:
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


def _load_episode_indices(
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


def _to_participant(
    row: EpisodePresence,
    user: User,
    episode_index_map: dict[uuid.UUID, int],
) -> PresenceParticipant:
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
        acquired_at=_as_utc_iso(row.acquired_at),
        last_heartbeat_at=_as_utc_iso(row.last_heartbeat_at),
        expires_at=_as_utc_iso(row.expires_at),
    )


def _participant_sort_key(p: PresenceParticipant) -> tuple[int, int, str, str]:
    return (
        0 if p.has_lock else (1 if p.mode == PRESENCE_MODE_EDITING else 2),
        p.episode_index if p.episode_index is not None else 10**9,
        p.display_name.lower(),
        p.actor_id,
    )


def list_dataset_presence(
    db: Session,
    *,
    dataset_id: str,
    team: Team,
) -> DatasetPresenceResponse:
    """Return active presence participants and lock configuration for ``dataset_id``."""
    now = datetime.now(UTC)
    prune_expired_presence(db, dataset_id=dataset_id, now=now)

    rows = db.execute(
        select(EpisodePresence, User)
        .join(User, EpisodePresence.user_id == User.id)
        .where(
            EpisodePresence.dataset_id == dataset_id,
            EpisodePresence.expires_at > now,
        )
    ).all()
    ep_ids = [row.episode_id for row, _ in rows if row.episode_id is not None]
    ep_index_map = _load_episode_indices(db, [dataset_id], ep_ids)
    participants = [_to_participant(row, usr, ep_index_map) for row, usr in rows]
    participants.sort(key=_participant_sort_key)

    auto_lock = bool(team.episode_auto_lock and not team.is_personal)
    return DatasetPresenceResponse(
        dataset_id=dataset_id,
        episode_auto_lock=auto_lock,
        lease_ttl_s=PRESENCE_LEASE_TTL_S,
        participants=participants,
    )


def upsert_dataset_presence(
    db: Session,
    *,
    dataset_id: str,
    team: Team,
    user: User,
    actor_id: str,
    can_edit: bool,
    episode_id: str | None,
    request_lock: bool = True,
) -> PresenceUpdateResponse:
    """Register or renew an actor's presence in ``dataset_id`` and optionally acquire an episode lock."""
    now = datetime.now(UTC)
    expires_at = now + timedelta(seconds=PRESENCE_LEASE_TTL_S)
    prune_expired_presence(db, dataset_id=dataset_id, now=now)

    parsed_ep_uuid = _parse_episode_uuid(episode_id)
    if parsed_ep_uuid is not None:
        target_episode = db.scalar(
            select(CuratedEpisode)
            .where(
                CuratedEpisode.id == parsed_ep_uuid,
                CuratedEpisode.dataset_id == dataset_id,
            )
            .with_for_update()
        )
        if target_episode is None:
            parsed_ep_uuid = None

    existing = db.scalar(
        select(EpisodePresence)
        .where(
            EpisodePresence.dataset_id == dataset_id,
            EpisodePresence.actor_id == actor_id,
        )
        .with_for_update()
    )

    auto_lock = bool(team.episode_auto_lock and not team.is_personal)
    has_lock = False
    mode: PresenceMode = PRESENCE_MODE_VIEWING
    lock_denied_by: PresenceParticipant | None = None
    takeover_happened = False

    if auto_lock:
        if can_edit and parsed_ep_uuid is not None and request_lock:
            holder_row = db.execute(
                select(EpisodePresence, User)
                .join(User, EpisodePresence.user_id == User.id)
                .where(
                    EpisodePresence.episode_id == parsed_ep_uuid,
                    EpisodePresence.has_lock.is_(True),
                    EpisodePresence.expires_at > now,
                )
                .with_for_update()
            ).first()
            if holder_row is None:
                has_lock = True
                mode = PRESENCE_MODE_EDITING
            else:
                holder_presence, holder_user = holder_row
                if holder_presence.actor_id == actor_id:
                    has_lock = True
                    mode = PRESENCE_MODE_EDITING
                elif holder_presence.user_id == user.id:
                    # Same user opened the episode in a newer tab: automatically transfer lock.
                    holder_presence.has_lock = False
                    holder_presence.mode = PRESENCE_MODE_VIEWING
                    db.flush()
                    has_lock = True
                    mode = PRESENCE_MODE_EDITING
                    takeover_happened = True
                else:
                    has_lock = False
                    mode = PRESENCE_MODE_VIEWING
                    ep_idx_map = _load_episode_indices(db, [dataset_id], [parsed_ep_uuid])
                    lock_denied_by = _to_participant(holder_presence, holder_user, ep_idx_map)
        else:
            has_lock = False
            mode = PRESENCE_MODE_VIEWING
    else:
        has_lock = False
        mode = PRESENCE_MODE_EDITING if (can_edit and parsed_ep_uuid is not None) else PRESENCE_MODE_VIEWING

    changed = (
        existing is None
        or existing.episode_id != parsed_ep_uuid
        or existing.mode != mode
        or bool(existing.has_lock) != has_lock
        or bool(existing.can_edit) != bool(can_edit)
        or takeover_happened
    )

    if existing is None:
        row = EpisodePresence(
            dataset_id=dataset_id,
            actor_id=actor_id,
            user_id=user.id,
            episode_id=parsed_ep_uuid,
            can_edit=bool(can_edit),
            mode=mode,
            has_lock=has_lock,
            acquired_at=now,
            last_heartbeat_at=now,
            expires_at=expires_at,
        )
        db.add(row)
    else:
        if existing.episode_id != parsed_ep_uuid or bool(existing.has_lock) != has_lock:
            existing.acquired_at = now
        existing.user_id = user.id
        existing.episode_id = parsed_ep_uuid
        existing.can_edit = bool(can_edit)
        existing.mode = mode
        existing.has_lock = has_lock
        existing.last_heartbeat_at = now
        existing.expires_at = expires_at

    db.flush()
    if changed:
        emit_presence_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor_id,
            episode_id=str(parsed_ep_uuid) if parsed_ep_uuid is not None else None,
            reason="lock_takeover" if takeover_happened else "presence_updated",
        )

    snapshot = list_dataset_presence(db, dataset_id=dataset_id, team=team)
    self_presence = next((p for p in snapshot.participants if p.actor_id == actor_id), None)
    return PresenceUpdateResponse(
        dataset_id=snapshot.dataset_id,
        episode_auto_lock=snapshot.episode_auto_lock,
        lease_ttl_s=snapshot.lease_ttl_s,
        participants=snapshot.participants,
        self_presence=self_presence,
        lock_denied_by=lock_denied_by,
    )


def leave_dataset_presence(
    db: Session,
    *,
    dataset_id: str,
    actor_id: str,
) -> bool:
    """Remove an actor's presence row in ``dataset_id`` and broadcast if removed."""
    deleted = db.execute(
        delete(EpisodePresence).where(
            EpisodePresence.dataset_id == dataset_id,
            EpisodePresence.actor_id == actor_id,
        )
    )
    removed = int(deleted.rowcount or 0) > 0
    if removed:
        emit_presence_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor_id,
            reason="presence_left",
        )
    return removed


def force_release_episode_lock(
    db: Session,
    *,
    dataset_id: str,
    team: Team,
    episode_id: str,
    requester_actor_id: str,
    requester_user: User,
    requester_can_edit: bool,
    acquire_for_requester: bool = False,
) -> DatasetPresenceResponse | None:
    """Release an active lock on ``episode_id`` (Admin/Owner only) and optionally acquire it."""
    parsed_ep_uuid = _parse_episode_uuid(episode_id)
    if parsed_ep_uuid is None:
        return None
    target_episode = db.scalar(
        select(CuratedEpisode)
        .where(
            CuratedEpisode.id == parsed_ep_uuid,
            CuratedEpisode.dataset_id == dataset_id,
        )
        .with_for_update()
    )
    if target_episode is None:
        return None

    now = datetime.now(UTC)
    prune_expired_presence(db, dataset_id=dataset_id, episode_ids=[parsed_ep_uuid], now=now)

    active_holders = list(
        db.scalars(
            select(EpisodePresence)
            .where(
                EpisodePresence.episode_id == parsed_ep_uuid,
                EpisodePresence.has_lock.is_(True),
            )
            .with_for_update()
        ).all()
    )
    for holder in active_holders:
        holder.has_lock = False
        holder.mode = PRESENCE_MODE_VIEWING
    db.flush()

    if acquire_for_requester and team.episode_auto_lock and not team.is_personal and requester_can_edit:
        upsert_dataset_presence(
            db,
            dataset_id=dataset_id,
            team=team,
            user=requester_user,
            actor_id=requester_actor_id,
            can_edit=requester_can_edit,
            episode_id=str(parsed_ep_uuid),
            request_lock=True,
        )

    emit_presence_event_in_tx(
        db,
        dataset_id=dataset_id,
        actor_id=requester_actor_id,
        episode_id=str(parsed_ep_uuid),
        reason="lock_force_released",
    )
    return list_dataset_presence(db, dataset_id=dataset_id, team=team)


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

    parsed_ids = [uid for uid in (_parse_episode_uuid(ep_id) for ep_id in episode_ids) if uid is not None]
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
    ep_idx_map = _load_episode_indices(db, [dataset_id], parsed_ids)
    participant = _to_participant(holder_presence, holder_user, ep_idx_map)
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


def list_team_presence(db: Session, *, team_id: uuid.UUID) -> TeamPresenceResponse:
    """Return active presence participants grouped by dataset for a team."""
    now = datetime.now(UTC)
    dataset_ids = list(
        db.scalars(select(Dataset.id).where(Dataset.team_id == team_id)).all()
    )
    if not dataset_ids:
        return TeamPresenceResponse(team_id=str(team_id), datasets=[])

    db.execute(
        delete(EpisodePresence).where(
            EpisodePresence.dataset_id.in_(dataset_ids),
            EpisodePresence.expires_at <= now,
        )
    )

    rows = db.execute(
        select(EpisodePresence, User)
        .join(User, EpisodePresence.user_id == User.id)
        .where(
            EpisodePresence.dataset_id.in_(dataset_ids),
            EpisodePresence.expires_at > now,
        )
    ).all()
    ep_ids = [row.episode_id for row, _ in rows if row.episode_id is not None]
    ep_index_map = _load_episode_indices(db, dataset_ids, ep_ids)

    grouped: dict[str, list[PresenceParticipant]] = {}
    for row, usr in rows:
        participant = _to_participant(row, usr, ep_index_map)
        grouped.setdefault(row.dataset_id, []).append(participant)

    summaries: list[DatasetActiveUsersSummary] = []
    for ds_id in sorted(grouped.keys()):
        participants = grouped[ds_id]
        participants.sort(key=_participant_sort_key)
        summaries.append(DatasetActiveUsersSummary(dataset_id=ds_id, participants=participants))

    return TeamPresenceResponse(team_id=str(team_id), datasets=summaries)
