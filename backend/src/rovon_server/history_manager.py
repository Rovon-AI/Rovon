"""Per-actor differential Undo/Redo history manager and shared curation primitives."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from copy import deepcopy
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, EditOperation, session_scope
from .editor_common import (
    MAX_HISTORY_GENERATIONS,
    OP_STATUS_APPLIED,
    OP_STATUS_UNDONE,
    EditConflictError,
    EditNotFoundError,
    EditValidationError,
    _normalize_serialized_row,
    _resolve_editor_user_id,
    _serialize_curated_row,
    compute_total_frames,
    normalize_actor_id,
    parse_curated_id,
)
from .models import EditHistoryState, EditMutationResult
from .presence import assert_episodes_not_locked_by_other
from .realtime import emit_dataset_event_in_tx


def _acquire_actor_history_lock(db: Session, dataset_id: str, actor_id: str) -> None:
    """Serialize history mutations for the same ``(dataset_id, actor_id)`` pair only."""
    db.execute(
        select(func.pg_advisory_xact_lock(func.hashtext(dataset_id), func.hashtext(actor_id)))
    )


def _build_actor_history_state(db: Session, dataset_id: str, actor_id: str) -> EditHistoryState:
    """Compute Undo/Redo state using lightweight metadata columns without reading JSONB diffs."""
    rows = db.execute(
        select(
            EditOperation.actor_seq,
            EditOperation.action_label,
            EditOperation.status,
        )
        .where(
            EditOperation.dataset_id == dataset_id,
            EditOperation.actor_id == actor_id,
        )
        .order_by(EditOperation.actor_seq.asc())
    ).all()

    if not rows:
        return EditHistoryState()

    applied = [(int(seq), str(label)) for seq, label, status in rows if status == OP_STATUS_APPLIED]
    undone = [(int(seq), str(label)) for seq, label, status in rows if status == OP_STATUS_UNDONE]

    latest_applied = applied[-1] if applied else None
    next_undone = undone[0] if undone else None

    return EditHistoryState(
        can_undo=latest_applied is not None,
        can_redo=next_undone is not None,
        current_step=len(applied),
        total_steps=len(applied) + len(undone),
        current_action_label=latest_applied[1] if latest_applied is not None else None,
        undo_label=latest_applied[1] if latest_applied is not None else None,
        redo_label=next_undone[1] if next_undone is not None else None,
    )


def get_history_state(
    dataset_id: str,
    actor_id: str | None = None,
    session: Session | None = None,
) -> EditHistoryState:
    """Return current Undo/Redo capability and step metadata for ``(dataset_id, actor_id)``."""
    actor = normalize_actor_id(actor_id)
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")
        return _build_actor_history_state(db, dataset_id, actor)


def _record_operation(
    db: Session,
    *,
    dataset_id: str,
    actor_id: str | None,
    op_type: str,
    action_label: str,
    affected_episode_ids: Sequence[str],
    before_rows: Sequence[dict[str, Any]],
    after_rows: Sequence[dict[str, Any]],
) -> EditHistoryState:
    """Append an O(1) differential operation for ``actor_id``, prune redo tail & history cap."""
    actor = normalize_actor_id(actor_id)
    _acquire_actor_history_lock(db, dataset_id, actor)

    db.execute(
        delete(EditOperation).where(
            EditOperation.dataset_id == dataset_id,
            EditOperation.actor_id == actor,
            EditOperation.status == OP_STATUS_UNDONE,
        )
    )

    max_seq = db.scalar(
        select(func.coalesce(func.max(EditOperation.actor_seq), 0)).where(
            EditOperation.dataset_id == dataset_id,
            EditOperation.actor_id == actor,
        )
    )
    next_seq = int(max_seq or 0) + 1

    db.add(
        EditOperation(
            id=uuid.uuid4(),
            dataset_id=dataset_id,
            actor_id=actor,
            actor_seq=next_seq,
            op_type=op_type,
            action_label=action_label,
            status=OP_STATUS_APPLIED,
            affected_episode_ids=list(affected_episode_ids),
            before_rows=list(before_rows),
            after_rows=list(after_rows),
            created_at=datetime.now(UTC),
        )
    )
    db.flush()

    overflow_ids = list(
        db.scalars(
            select(EditOperation.id)
            .where(
                EditOperation.dataset_id == dataset_id,
                EditOperation.actor_id == actor,
                EditOperation.status == OP_STATUS_APPLIED,
            )
            .order_by(EditOperation.actor_seq.desc())
            .offset(MAX_HISTORY_GENERATIONS)
        ).all()
    )
    if overflow_ids:
        db.execute(delete(EditOperation).where(EditOperation.id.in_(overflow_ids)))
        db.flush()

    return _build_actor_history_state(db, dataset_id, actor)


def _apply_row_diff(
    db: Session,
    dataset_id: str,
    expected_rows: Sequence[dict[str, Any]],
    target_rows: Sequence[dict[str, Any]],
    action_verb: str,
    editor_user_id: uuid.UUID | None = None,
) -> list[str]:
    """Verify preconditions on affected rows and apply an O(1) differential Undo/Redo transition."""
    expected_by_id: dict[uuid.UUID, dict[str, Any]] = {
        uuid.UUID(str(row["id"])): _normalize_serialized_row(row) for row in expected_rows
    }
    target_by_id: dict[uuid.UUID, dict[str, Any]] = {
        uuid.UUID(str(row["id"])): _normalize_serialized_row(row) for row in target_rows
    }

    all_ids = sorted(set(expected_by_id.keys()) | set(target_by_id.keys()))
    locked_rows = list(
        db.scalars(
            select(CuratedEpisode)
            .where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.id.in_(all_ids),
            )
            .order_by(CuratedEpisode.id.asc())
            .with_for_update()
        ).all()
    )
    current_by_id = {row.id: row for row in locked_rows}

    for ep_id, expected in expected_by_id.items():
        current = current_by_id.get(ep_id)
        if current is None or _serialize_curated_row(current) != expected:
            raise EditConflictError(
                f"Cannot {action_verb}: an affected episode was modified or removed by another edit."
            )

    delete_ids = set(expected_by_id.keys()) - set(target_by_id.keys())
    update_ids = set(expected_by_id.keys()) & set(target_by_id.keys())
    insert_ids = set(target_by_id.keys()) - set(expected_by_id.keys())

    for ep_id in insert_ids:
        if ep_id in current_by_id:
            raise EditConflictError(
                f"Cannot {action_verb}: episode '{ep_id}' already exists due to another edit."
            )
        target_sort_key = target_by_id[ep_id]["sort_key"]
        colliding_id = db.scalar(
            select(CuratedEpisode.id)
            .where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.sort_key == target_sort_key,
            )
            .limit(1)
        )
        if colliding_id is not None and colliding_id not in delete_ids:
            raise EditConflictError(
                f"Cannot {action_verb}: target order slot was claimed by another edit."
            )

    now_dt = datetime.now(UTC)

    # Delete first and flush so any freed sort_key is available before inserting or updating rows.
    if delete_ids:
        db.execute(
            delete(CuratedEpisode).where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.id.in_(delete_ids),
            )
        )
        db.flush()

    for ep_id in update_ids:
        current = current_by_id[ep_id]
        target = target_by_id[ep_id]
        clips_copy = deepcopy(target["clips"])
        current.sort_key = target["sort_key"]
        current.task_text = target["task_text"]
        current.clips = clips_copy
        current.frame_count = compute_total_frames(clips_copy)
        current.version = int(current.version) + 1
        current.is_deleted = bool(target["is_deleted"])
        current.updated_by = editor_user_id
        current.updated_at = now_dt

    for ep_id in insert_ids:
        target = target_by_id[ep_id]
        clips_copy = deepcopy(target["clips"])
        db.add(
            CuratedEpisode(
                id=ep_id,
                dataset_id=dataset_id,
                sort_key=target["sort_key"],
                version=1,
                frame_count=compute_total_frames(clips_copy),
                task_text=target["task_text"],
                clips=clips_copy,
                is_deleted=bool(target["is_deleted"]),
                updated_by=editor_user_id,
                updated_at=now_dt,
            )
        )

    db.flush()
    return [str(row["id"]) for row in target_rows]


def _step_history(
    dataset_id: str,
    direction: int,
    preferred_episode_id: str | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Undo (``direction < 0``) or Redo (``direction > 0``) the latest operation for ``actor_id``."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        _acquire_actor_history_lock(db, dataset_id, actor)

        if direction < 0:
            op = db.scalar(
                select(EditOperation)
                .where(
                    EditOperation.dataset_id == dataset_id,
                    EditOperation.actor_id == actor,
                    EditOperation.status == OP_STATUS_APPLIED,
                )
                .order_by(EditOperation.actor_seq.desc())
                .limit(1)
                .with_for_update()
            )
            if op is None:
                raise EditValidationError("Nothing to undo.")
            lock_targets = [
                str(row["id"]) for row in (*list(op.before_rows), *list(op.after_rows)) if row.get("id")
            ]
            assert_episodes_not_locked_by_other(
                db,
                dataset_id=dataset_id,
                episode_ids=lock_targets,
                actor_id=actor,
            )
            restored_ids = _apply_row_diff(
                db,
                dataset_id,
                expected_rows=list(op.after_rows),
                target_rows=list(op.before_rows),
                action_verb="undo",
                editor_user_id=resolved_editor_id,
            )
            op.status = OP_STATUS_UNDONE
            verb = "Undo"
        else:
            op = db.scalar(
                select(EditOperation)
                .where(
                    EditOperation.dataset_id == dataset_id,
                    EditOperation.actor_id == actor,
                    EditOperation.status == OP_STATUS_UNDONE,
                )
                .order_by(EditOperation.actor_seq.asc())
                .limit(1)
                .with_for_update()
            )
            if op is None:
                raise EditValidationError("Nothing to redo.")
            lock_targets = [
                str(row["id"]) for row in (*list(op.before_rows), *list(op.after_rows)) if row.get("id")
            ]
            assert_episodes_not_locked_by_other(
                db,
                dataset_id=dataset_id,
                episode_ids=lock_targets,
                actor_id=actor,
            )
            restored_ids = _apply_row_diff(
                db,
                dataset_id,
                expected_rows=list(op.before_rows),
                target_rows=list(op.after_rows),
                action_verb="redo",
                editor_user_id=resolved_editor_id,
            )
            op.status = OP_STATUS_APPLIED
            verb = "Redo"

        db.flush()
        emit_dataset_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="undo" if direction < 0 else "redo",
            action_label=f"{verb}: {op.action_label}",
            affected_episode_ids=list(op.affected_episode_ids),
            requires_window_sync=True,
        )

        selected_id: str | None = None
        if preferred_episode_id:
            try:
                pref_uuid = parse_curated_id(preferred_episode_id)
                exists_pref = db.scalar(
                    select(CuratedEpisode.id)
                    .where(
                        CuratedEpisode.dataset_id == dataset_id,
                        CuratedEpisode.id == pref_uuid,
                    )
                    .limit(1)
                )
                if exists_pref is not None:
                    selected_id = str(exists_pref)
            except EditNotFoundError:
                selected_id = None

        if selected_id is None and restored_ids:
            selected_id = restored_ids[0]
        if selected_id is None:
            first_id = db.scalar(
                select(CuratedEpisode.id)
                .where(CuratedEpisode.dataset_id == dataset_id)
                .order_by(CuratedEpisode.sort_key.asc())
                .limit(1)
            )
            selected_id = str(first_id) if first_id is not None else None

        history = _build_actor_history_state(db, dataset_id, actor)
        return EditMutationResult(
            dataset_id=dataset_id,
            action_label=f"{verb}: {op.action_label}",
            affected_episode_ids=restored_ids,
            selected_episode_id=selected_id,
            history=history,
        )


def undo_edit(
    dataset_id: str,
    preferred_episode_id: str | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Revert ``actor_id``'s most recent curation operation in ``dataset_id``."""
    return _step_history(
        dataset_id=dataset_id,
        direction=-1,
        preferred_episode_id=preferred_episode_id,
        actor_id=actor_id,
        editor_user_id=editor_user_id,
        session=session,
    )


def redo_edit(
    dataset_id: str,
    preferred_episode_id: str | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Re-apply ``actor_id``'s next undone curation operation in ``dataset_id``."""
    return _step_history(
        dataset_id=dataset_id,
        direction=1,
        preferred_episode_id=preferred_episode_id,
        actor_id=actor_id,
        editor_user_id=editor_user_id,
        session=session,
    )


def skip_history_conflict(
    dataset_id: str,
    direction: str,
    actor_id: str | None = None,
    session: Session | None = None,
) -> EditHistoryState:
    """Remove the top conflicting Undo or Redo operation for ``(dataset_id, actor_id)``."""
    actor = normalize_actor_id(actor_id)
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        _acquire_actor_history_lock(db, dataset_id, actor)
        if direction == "undo":
            op = db.scalar(
                select(EditOperation)
                .where(
                    EditOperation.dataset_id == dataset_id,
                    EditOperation.actor_id == actor,
                    EditOperation.status == OP_STATUS_APPLIED,
                )
                .order_by(EditOperation.actor_seq.desc())
                .limit(1)
                .with_for_update()
            )
            if op is None:
                raise EditValidationError("Nothing to undo.")
        elif direction == "redo":
            op = db.scalar(
                select(EditOperation)
                .where(
                    EditOperation.dataset_id == dataset_id,
                    EditOperation.actor_id == actor,
                    EditOperation.status == OP_STATUS_UNDONE,
                )
                .order_by(EditOperation.actor_seq.asc())
                .limit(1)
                .with_for_update()
            )
            if op is None:
                raise EditValidationError("Nothing to redo.")
        else:
            raise EditValidationError("direction must be 'undo' or 'redo'.")

        db.delete(op)
        db.flush()
        return _build_actor_history_state(db, dataset_id, actor)
