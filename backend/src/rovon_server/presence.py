"""Real-time dataset soft presence tracking."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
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
from .presence_common import (
    PRESENCE_LEASE_TTL_S,
    PRESENCE_MODE_EDITING,
    PRESENCE_MODE_VIEWING,
    load_episode_indices,
    parse_episode_uuid,
    participant_sort_key,
    prune_expired_presence,
    to_participant,
)
from .realtime import emit_presence_event_in_tx


def list_dataset_presence(
    db: Session,
    *,
    dataset_id: str,
    team: Team,
) -> DatasetPresenceResponse:
    """Return active soft-presence participants for ``dataset_id``."""
    _ = team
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

    return DatasetPresenceResponse(
        dataset_id=dataset_id,
        episode_auto_lock=False,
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
) -> PresenceUpdateResponse:
    """Register or renew an actor's soft presence in ``dataset_id``."""
    now = datetime.now(UTC)
    expires_at = now + timedelta(seconds=PRESENCE_LEASE_TTL_S)
    prune_expired_presence(db, dataset_id=dataset_id, now=now)

    parsed_ep_uuid = parse_episode_uuid(episode_id)
    if parsed_ep_uuid is not None:
        exists_id = db.scalar(
            select(CuratedEpisode.id)
            .where(
                CuratedEpisode.id == parsed_ep_uuid,
                CuratedEpisode.dataset_id == dataset_id,
            )
            .limit(1)
        )
        if exists_id is None:
            parsed_ep_uuid = None

    existing = db.scalar(
        select(EpisodePresence)
        .where(
            EpisodePresence.dataset_id == dataset_id,
            EpisodePresence.actor_id == actor_id,
        )
    )

    has_lock = False
    mode: PresenceMode = (
        PRESENCE_MODE_EDITING if (can_edit and parsed_ep_uuid is not None) else PRESENCE_MODE_VIEWING
    )

    changed = (
        existing is None
        or existing.episode_id != parsed_ep_uuid
        or existing.mode != mode
        or bool(existing.has_lock)
        or bool(existing.can_edit) != bool(can_edit)
    )

    # Atomic UPSERT avoids UniqueViolation (HTTP 500) when two initial PUT /presence calls race.
    insert_stmt = pg_insert(EpisodePresence).values(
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
    update_set: dict[str, object] = {
        "user_id": user.id,
        "episode_id": parsed_ep_uuid,
        "can_edit": bool(can_edit),
        "mode": mode,
        "has_lock": has_lock,
        "last_heartbeat_at": now,
        "expires_at": expires_at,
    }
    if existing is None or existing.episode_id != parsed_ep_uuid:
        update_set["acquired_at"] = now

    db.execute(
        insert_stmt.on_conflict_do_update(
            index_elements=[EpisodePresence.dataset_id, EpisodePresence.actor_id],
            set_=update_set,
        )
    )
    db.flush()
    if changed:
        emit_presence_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor_id,
            episode_id=str(parsed_ep_uuid) if parsed_ep_uuid is not None else None,
            reason="presence_updated",
        )

    snapshot = list_dataset_presence(db, dataset_id=dataset_id, team=team)
    self_presence = next((p for p in snapshot.participants if p.actor_id == actor_id), None)
    return PresenceUpdateResponse(
        dataset_id=snapshot.dataset_id,
        episode_auto_lock=False,
        lease_ttl_s=snapshot.lease_ttl_s,
        participants=snapshot.participants,
        self_presence=self_presence,
    )


def leave_dataset_presence(
    db: Session,
    *,
    dataset_id: str,
    actor_id: str,
    min_idle_seconds: float | None = None,
) -> bool:
    """Remove an actor's presence row in ``dataset_id`` and broadcast if removed.

    When ``min_idle_seconds`` is set (e.g. from SSE stream teardown), only rows whose
    ``last_heartbeat_at`` is older than that grace window are deleted so an App Server A
    disconnect cannot wipe an active presence just renewed on App Server B.
    """
    conditions = [
        EpisodePresence.dataset_id == dataset_id,
        EpisodePresence.actor_id == actor_id,
    ]
    if min_idle_seconds is not None and min_idle_seconds > 0:
        cutoff = datetime.now(UTC) - timedelta(seconds=min_idle_seconds)
        conditions.append(EpisodePresence.last_heartbeat_at <= cutoff)
    deleted = db.execute(delete(EpisodePresence).where(*conditions))
    removed = int(deleted.rowcount or 0) > 0
    if removed:
        emit_presence_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor_id,
            reason="presence_left",
        )
    return removed


def sync_member_presence_permissions(
    db: Session,
    *,
    team_id: uuid.UUID,
    user_id: uuid.UUID,
    can_view: bool,
    can_edit: bool,
) -> list[str]:
    """Update or remove active presence rows when a team member's permissions or membership change."""
    dataset_ids = list(
        db.scalars(select(Dataset.id).where(Dataset.team_id == team_id)).all()
    )
    if not dataset_ids:
        return []

    affected: list[str] = []
    if not can_view:
        rows = list(
            db.scalars(
                select(EpisodePresence)
                .where(
                    EpisodePresence.dataset_id.in_(dataset_ids),
                    EpisodePresence.user_id == user_id,
                )
                .with_for_update()
            ).all()
        )
        if not rows:
            return []
        affected = sorted({row.dataset_id for row in rows})
        db.execute(
            delete(EpisodePresence).where(
                EpisodePresence.dataset_id.in_(affected),
                EpisodePresence.user_id == user_id,
            )
        )
        db.flush()
        for ds_id in affected:
            emit_presence_event_in_tx(db, dataset_id=ds_id, reason="presence_left")
        return affected

    rows = list(
        db.scalars(
            select(EpisodePresence)
            .where(
                EpisodePresence.dataset_id.in_(dataset_ids),
                EpisodePresence.user_id == user_id,
            )
            .with_for_update()
        ).all()
    )
    for row in rows:
        next_mode: PresenceMode = (
            PRESENCE_MODE_EDITING if (can_edit and row.episode_id is not None) else PRESENCE_MODE_VIEWING
        )
        if bool(row.can_edit) != bool(can_edit) or row.mode != next_mode or bool(row.has_lock):
            row.can_edit = bool(can_edit)
            row.mode = next_mode
            row.has_lock = False
            if row.dataset_id not in affected:
                affected.append(row.dataset_id)
    if affected:
        db.flush()
        for ds_id in sorted(affected):
            emit_presence_event_in_tx(db, dataset_id=ds_id, reason="presence_updated")
    return affected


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
    "PRESENCE_LEASE_TTL_S",
    "PRESENCE_MODE_EDITING",
    "PRESENCE_MODE_VIEWING",
    "leave_dataset_presence",
    "list_dataset_presence",
    "list_team_presence",
    "prune_expired_presence",
    "sync_member_presence_permissions",
    "upsert_dataset_presence",
]
