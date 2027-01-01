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
    _acquire_actor_history_lock,
    _acquire_dataset_edit_lock,
    _normalize_clips,
    _normalize_serialized_row,
    _resolve_editor_user_id,
    _serialize_curated_row,
    compute_total_frames,
    normalize_actor_id,
    parse_curated_id,
)
from .models import EditHistoryState, EditMutationResult
from .realtime import emit_dataset_event_in_tx
from .subtasks import normalize_subtasks, normalize_subtasks_unchecked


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


_SINGLE_FIELD_OP_SCOPE: dict[str, str] = {
    "edit_task": "task",
    "edit_subtasks": "subtasks",
    "trim": "clips",
    "reset_trim": "clips",
    "reorder_clips": "clips",
}


def _apply_row_diff(
    db: Session,
    dataset_id: str,
    expected_rows: Sequence[dict[str, Any]],
    target_rows: Sequence[dict[str, Any]],
    action_verb: str,
    op_type: str = "",
    editor_user_id: uuid.UUID | None = None,
) -> tuple[list[str], bool, list[str], dict[str, int], list[str]]:
    """Verify preconditions on affected rows and apply an O(1) differential Undo/Redo transition."""
    expected_by_id: dict[uuid.UUID, dict[str, Any]] = {
        uuid.UUID(str(row["id"])): _normalize_serialized_row(row) for row in expected_rows
    }
    expected_struct_ver_by_id: dict[uuid.UUID, int] = {
        uuid.UUID(str(row["id"])): int(row.get("structure_updated_version", 0))
        for row in expected_rows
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

    single_field = _SINGLE_FIELD_OP_SCOPE.get(op_type)
    now_dt = datetime.now(UTC)

    if single_field and len(expected_by_id) == 1 and len(target_by_id) == 1:
        ep_id = next(iter(expected_by_id.keys()))
        expected = expected_by_id[ep_id]
        target = target_by_id.get(ep_id)
        current = current_by_id.get(ep_id)
        if current is None or target is None:
            raise EditConflictError(
                f"Cannot {action_verb}: episode was removed by another edit.",
                reason="deleted",
            )
        if bool(current.is_deleted) != bool(expected["is_deleted"]):
            raise EditConflictError(
                f"Cannot {action_verb}: episode was deleted or restored by another edit.",
                reason="deleted",
            )
        if str(current.sort_key) != str(expected["sort_key"]):
            raise EditConflictError(
                f"Cannot {action_verb}: episode order changed due to another edit.",
                reason="structure_changed",
            )

        current_serialized = _normalize_serialized_row(_serialize_curated_row(current))
        expected_struct_ver = expected_struct_ver_by_id.get(ep_id, 0)
        if current_serialized == expected:
            auto_merged = False
        elif int(current.structure_updated_version) > expected_struct_ver:
            raise EditConflictError(
                f"Cannot {action_verb}: episode structure was modified by another edit.",
                reason="structure_changed",
            )
        elif single_field == "task":
            if str(current_serialized["task_text"]) != str(expected["task_text"]):
                raise EditConflictError(
                    f"Cannot {action_verb}: task text was modified by another edit.",
                    reason="history_conflict",
                )
            auto_merged = True
        elif single_field == "subtasks":
            if (
                normalize_subtasks_unchecked(current_serialized.get("subtasks"))
                != normalize_subtasks_unchecked(expected.get("subtasks"))
                or _normalize_clips(current_serialized["clips"])
                != _normalize_clips(expected["clips"])
            ):
                raise EditConflictError(
                    f"Cannot {action_verb}: subtasks or clips were modified by another edit.",
                    reason="history_conflict",
                )
            auto_merged = True
        else:
            if (
                _normalize_clips(current_serialized["clips"])
                != _normalize_clips(expected["clips"])
                or normalize_subtasks_unchecked(current_serialized.get("subtasks"))
                != normalize_subtasks_unchecked(expected.get("subtasks"))
            ):
                raise EditConflictError(
                    f"Cannot {action_verb}: episode clips or subtasks were modified by another edit.",
                    reason="history_conflict",
                )
            auto_merged = True

        if single_field == "task":
            current.task_text = str(target["task_text"])
            current.version = int(current.version) + 1
            current.task_updated_version = int(current.version)
            changed_fields = ["task"]
        elif single_field == "subtasks":
            raw_target_subtasks = normalize_subtasks_unchecked(target.get("subtasks"))
            try:
                subtasks_copy = deepcopy(
                    normalize_subtasks(raw_target_subtasks, int(current.frame_count))
                )
            except ValueError as exc:
                raise EditConflictError(
                    f"Cannot {action_verb}: subtasks no longer fit episode frame bounds.",
                    reason="history_conflict",
                ) from exc
            current.subtasks = subtasks_copy
            current.version = int(current.version) + 1
            current.subtasks_updated_version = int(current.version)
            changed_fields = ["subtasks"]
        else:
            clips_copy = deepcopy(target["clips"])
            next_subtasks = deepcopy(normalize_subtasks_unchecked(target.get("subtasks")))
            subtasks_changed = next_subtasks != normalize_subtasks_unchecked(current.subtasks)
            current.clips = clips_copy
            current.frame_count = compute_total_frames(clips_copy)
            current.subtasks = next_subtasks
            current.version = int(current.version) + 1
            current.clips_updated_version = int(current.version)
            if subtasks_changed:
                current.subtasks_updated_version = int(current.version)
            changed_fields = ["clips"]

        current.updated_by = editor_user_id
        current.updated_at = now_dt
        db.flush()
        return (
            [str(current.id)],
            auto_merged,
            changed_fields if auto_merged else [],
            {str(current.id): int(current.version)},
            changed_fields,
        )

    for ep_id, expected in expected_by_id.items():
        current = current_by_id.get(ep_id)
        if current is None:
            raise EditConflictError(
                f"Cannot {action_verb}: an affected episode was removed by another edit.",
                reason="structure_changed",
            )
        if _normalize_serialized_row(_serialize_curated_row(current)) != expected:
            reason = (
                "deleted"
                if bool(current.is_deleted) != bool(expected["is_deleted"])
                else "history_conflict"
            )
            raise EditConflictError(
                f"Cannot {action_verb}: an affected episode was modified or removed by another edit.",
                reason=reason,
            )

    delete_ids = set(expected_by_id.keys()) - set(target_by_id.keys())
    update_ids = set(expected_by_id.keys()) & set(target_by_id.keys())
    insert_ids = set(target_by_id.keys()) - set(expected_by_id.keys())

    for ep_id in insert_ids:
        if ep_id in current_by_id:
            raise EditConflictError(
                f"Cannot {action_verb}: episode '{ep_id}' already exists due to another edit.",
                reason="structure_changed",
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
                f"Cannot {action_verb}: target order slot was claimed by another edit.",
                reason="structure_changed",
            )

    # Delete first and flush so any freed sort_key is available before inserting or updating rows.
    if delete_ids:
        db.execute(
            delete(CuratedEpisode).where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.id.in_(delete_ids),
            )
        )
        db.flush()

    updated_versions: dict[str, int] = {}
    is_deleted_op = op_type in ("delete", "restore", "bulk_delete", "bulk_restore")
    is_structure_op = op_type in ("split", "merge", "unmerge", "reset_episodes")
    is_reset_op = op_type == "reset_episodes"

    # Stage temporary sort_keys when multiple updated rows change sort_key so swaps cannot
    # violate uq_curated_episodes_dataset_sort_key during row-by-row updates.
    sort_key_changes = [
        ep_id
        for ep_id in update_ids
        if str(current_by_id[ep_id].sort_key) != str(target_by_id[ep_id]["sort_key"])
    ]
    if len(sort_key_changes) > 1:
        for ep_id in sort_key_changes:
            current_by_id[ep_id].sort_key = f"__tmp_{ep_id.hex}"
        db.flush()

    for ep_id in update_ids:
        current = current_by_id[ep_id]
        target = target_by_id[ep_id]
        clips_copy = deepcopy(target["clips"])
        next_ver = int(current.version) + 1
        if is_reset_op:
            if _normalize_clips(current.clips) != _normalize_clips(clips_copy):
                current.clips_updated_version = next_ver
            if str(current.task_text) != str(target["task_text"]):
                current.task_updated_version = next_ver
            if normalize_subtasks_unchecked(current.subtasks) != normalize_subtasks_unchecked(target.get("subtasks")):
                current.subtasks_updated_version = next_ver
            if bool(current.is_deleted) != bool(target["is_deleted"]):
                current.deleted_updated_version = next_ver
            if str(current.sort_key) != str(target["sort_key"]):
                current.structure_updated_version = next_ver
        else:
            if is_deleted_op:
                current.deleted_updated_version = next_ver
            if is_structure_op:
                current.structure_updated_version = next_ver
        current.sort_key = target["sort_key"]
        current.task_text = target["task_text"]
        current.clips = clips_copy
        current.subtasks = deepcopy(normalize_subtasks_unchecked(target.get("subtasks")))
        current.frame_count = compute_total_frames(clips_copy)
        current.version = next_ver
        current.is_deleted = bool(target["is_deleted"])
        current.updated_by = editor_user_id
        current.updated_at = now_dt
        updated_versions[str(current.id)] = int(current.version)

    for ep_id in insert_ids:
        target = target_by_id[ep_id]
        clips_copy = deepcopy(target["clips"])
        new_ep = CuratedEpisode(
            id=ep_id,
            dataset_id=dataset_id,
            sort_key=target["sort_key"],
            version=1,
            frame_count=compute_total_frames(clips_copy),
            task_text=target["task_text"],
            clips=clips_copy,
            subtasks=deepcopy(normalize_subtasks_unchecked(target.get("subtasks"))),
            is_deleted=bool(target["is_deleted"]),
            updated_by=editor_user_id,
            updated_at=now_dt,
        )
        db.add(new_ep)
        updated_versions[str(ep_id)] = 1

    db.flush()
    changed_fields = ["deleted"] if is_deleted_op else (["structure"] if is_structure_op else [])
    return (
        [str(row["id"]) for row in target_rows],
        False,
        [],
        updated_versions,
        changed_fields,
    )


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

        _acquire_dataset_edit_lock(db, dataset_id)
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
            restored_ids, auto_merged, merged_fields, updated_versions, changed_fields = _apply_row_diff(
                db,
                dataset_id,
                expected_rows=list(op.after_rows),
                target_rows=list(op.before_rows),
                action_verb="undo",
                op_type=op.op_type,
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
            restored_ids, auto_merged, merged_fields, updated_versions, changed_fields = _apply_row_diff(
                db,
                dataset_id,
                expected_rows=list(op.before_rows),
                target_rows=list(op.after_rows),
                action_verb="redo",
                op_type=op.op_type,
                editor_user_id=resolved_editor_id,
            )
            op.status = OP_STATUS_APPLIED
            verb = "Redo"

        db.flush()
        requires_window_sync = (
            op.op_type in ("split", "merge", "unmerge", "reset_episodes")
            or len(op.before_rows) != len(op.after_rows)
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="undo" if direction < 0 else "redo",
            action_label=f"{verb}: {op.action_label}",
            affected_episode_ids=list(op.affected_episode_ids),
            requires_window_sync=requires_window_sync,
            changed_fields=changed_fields,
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
            auto_merged=auto_merged,
            merged_fields=merged_fields,
            updated_versions=updated_versions,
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

        _acquire_dataset_edit_lock(db, dataset_id)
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
