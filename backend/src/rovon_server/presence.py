"""Real-time dataset presence tracking and lease-based episode lock coordination."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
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
from .presence_locks import (
    ENV_DEFAULT_EPISODE_AUTO_LOCK,
    PRESENCE_LEASE_TTL_S,
    PRESENCE_MODE_EDITING,
    PRESENCE_MODE_VIEWING,
    EpisodeLockedError,
    assert_episodes_not_locked_by_other,
    clear_team_locks,
    is_default_episode_auto_lock_enabled,
    load_episode_indices,
    parse_episode_uuid,
    participant_sort_key,
    prune_expired_presence,
    to_participant,
    transfer_actor_lock_to_episode,
)
from .realtime import emit_presence_event_in_tx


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
    ep_index_map = load_episode_indices(db, [dataset_id], ep_ids)
    participants = [to_participant(row, usr, ep_index_map) for row, usr in rows]
    participants.sort(key=participant_sort_key)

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

    parsed_ep_uuid = parse_episode_uuid(episode_id)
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
                    ep_idx_map = load_episode_indices(db, [dataset_id], [parsed_ep_uuid])
                    lock_denied_by = to_participant(holder_presence, holder_user, ep_idx_map)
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
    parsed_ep_uuid = parse_episode_uuid(episode_id)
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
    ep_index_map = load_episode_indices(db, dataset_ids, ep_ids)

    grouped: dict[str, list[PresenceParticipant]] = {}
    for row, usr in rows:
        participant = to_participant(row, usr, ep_index_map)
        grouped.setdefault(row.dataset_id, []).append(participant)

    summaries: list[DatasetActiveUsersSummary] = []
    for ds_id in sorted(grouped.keys()):
        participants = grouped[ds_id]
        participants.sort(key=participant_sort_key)
        summaries.append(DatasetActiveUsersSummary(dataset_id=ds_id, participants=participants))

    return TeamPresenceResponse(team_id=str(team_id), datasets=summaries)


__all__ = [
    "ENV_DEFAULT_EPISODE_AUTO_LOCK",
    "PRESENCE_LEASE_TTL_S",
    "PRESENCE_MODE_EDITING",
    "PRESENCE_MODE_VIEWING",
    "EpisodeLockedError",
    "assert_episodes_not_locked_by_other",
    "clear_team_locks",
    "force_release_episode_lock",
    "is_default_episode_auto_lock_enabled",
    "leave_dataset_presence",
    "list_dataset_presence",
    "list_team_presence",
    "prune_expired_presence",
    "transfer_actor_lock_to_episode",
    "upsert_dataset_presence",
]
