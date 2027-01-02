"""Non-destructive clip-array curation engine with O(1) fractional ordering and per-actor differential Undo/Redo."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import Dataset, Episode, session_scope
from .editor_clips import merge_episodes, reorder_episode_clips, unmerge_clip
from .editor_common import (
    MAX_ACTOR_ID_LENGTH,
    MAX_HISTORY_GENERATIONS,
    MIN_CLIP_FRAMES,
    EditConflictError,
    EditNotFoundError,
    EditValidationError,
    _acquire_actor_history_lock,
    _acquire_dataset_edit_lock,
    _get_curated_episode_for_update,
    _insert_episode_after,
    _lock_dataset_episodes,
    _resolve_editor_user_id,
    _serialize_curated_row,
    compute_episode_ordinal_index,
    compute_total_frames,
    normalize_actor_id,
    parse_curated_id,
    parse_unique_curated_ids,
    require_expected_versions,
    resolve_optimistic_concurrency,
    slice_clips,
)
from .history_manager import (
    _record_operation,
    get_history_state,
    redo_edit,
    skip_history_conflict,
    undo_edit,
)
from .models import EditMutationResult, EpisodeStatusResult
from .realtime import emit_dataset_event_in_tx
from .subtasks import normalize_subtasks, slice_subtasks, split_subtasks

__all__ = [
    "EditConflictError",
    "EditNotFoundError",
    "EditValidationError",
    "MAX_ACTOR_ID_LENGTH",
    "MAX_HISTORY_GENERATIONS",
    "MIN_CLIP_FRAMES",
    "bulk_delete_episodes",
    "bulk_restore_episodes",
    "compute_episode_ordinal_index",
    "compute_total_frames",
    "get_history_state",
    "merge_episodes",
    "normalize_actor_id",
    "parse_curated_id",
    "redo_edit",
    "reorder_episode_clips",
    "reset_episode_trim",
    "set_curated_episode_deleted",
    "skip_history_conflict",
    "slice_clips",
    "split_episode",
    "trim_episode",
    "undo_edit",
    "unmerge_clip",
    "update_episode_subtasks",
    "update_episode_task",
]


def trim_episode(
    episode_id: str,
    start_frame: int,
    end_frame: int,
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Trim a curated episode to inclusive logical frame bounds ``[start_frame, end_frame]``."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        auto_merged = resolve_optimistic_concurrency(ce, expected_version, "clips")
        before_row = _serialize_curated_row(ce)

        try:
            new_clips = slice_clips(ce.clips, start_frame, end_frame)
        except EditValidationError as exc:
            if auto_merged:
                raise EditConflictError(
                    f"Episode '{ce.id}' clips changed concurrently and cannot be trimmed with range [{start_frame}..{end_frame}].",
                    reason="field_conflict",
                ) from exc
            raise

        next_subtasks = slice_subtasks(ce.subtasks, start_frame, end_frame + 1)
        subtasks_changed = next_subtasks != list(ce.subtasks or [])
        ce.clips = new_clips
        ce.frame_count = compute_total_frames(new_clips)
        ce.subtasks = next_subtasks
        ce.version = int(ce.version) + 1
        ce.clips_updated_version = int(ce.version)
        if subtasks_changed:
            ce.subtasks_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = datetime.now(UTC)
        db.flush()

        after_row = _serialize_curated_row(ce)
        action_label = f"Trim [{start_frame}..{end_frame}]"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="trim",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            before_rows=[before_row],
            after_rows=[after_row],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="trim",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            requires_window_sync=False,
            changed_fields=["clips"],
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
            auto_merged=auto_merged,
            merged_fields=["clips"] if auto_merged else [],
            updated_versions={str(ce.id): int(ce.version)},
        )


def reset_episode_trim(
    episode_id: str,
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Restore every clip inside a curated episode to its full source episode length."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        auto_merged = resolve_optimistic_concurrency(ce, expected_version, "clips")
        before_row = _serialize_curated_row(ce)

        source_ids = [str(c["source_episode_id"]) for c in ce.clips]
        sources = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all()
        }
        reset_clips: list[dict[str, Any]] = []
        for clip in ce.clips:
            src_id = str(clip["source_episode_id"])
            src_ep = sources.get(src_id)
            if src_ep is None:
                raise EditNotFoundError(f"Source episode '{src_id}' not found")
            reset_clips.append(
                {
                    "source_episode_id": src_id,
                    "start_frame": 0,
                    "end_frame": max(0, int(src_ep.length) - 1),
                }
            )

        new_total = compute_total_frames(reset_clips)
        subtasks_cleared = int(ce.frame_count) != new_total and bool(ce.subtasks)
        if int(ce.frame_count) != new_total:
            ce.subtasks = []
        ce.clips = reset_clips
        ce.frame_count = new_total
        ce.version = int(ce.version) + 1
        ce.clips_updated_version = int(ce.version)
        if subtasks_cleared:
            ce.subtasks_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = datetime.now(UTC)
        db.flush()

        after_row = _serialize_curated_row(ce)
        action_label = "Reset Trim"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="reset_trim",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            before_rows=[before_row],
            after_rows=[after_row],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="reset_trim",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            requires_window_sync=False,
            changed_fields=["clips"],
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
            auto_merged=auto_merged,
            merged_fields=["clips"] if auto_merged else [],
            updated_versions={str(ce.id): int(ce.version)},
        )


def update_episode_task(
    episode_id: str,
    task_text: str,
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Update the editable task instruction text on a curated episode."""
    cleaned = task_text.strip()
    if not cleaned:
        raise EditValidationError("Task description cannot be empty.")

    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        auto_merged = resolve_optimistic_concurrency(ce, expected_version, "task")
        before_row = _serialize_curated_row(ce)

        ce.task_text = cleaned
        ce.version = int(ce.version) + 1
        ce.task_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = datetime.now(UTC)
        db.flush()

        after_row = _serialize_curated_row(ce)
        action_label = "Edit Task"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="edit_task",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            before_rows=[before_row],
            after_rows=[after_row],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="edit_task",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            requires_window_sync=False,
            changed_fields=["task"],
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
            auto_merged=auto_merged,
            merged_fields=["task"] if auto_merged else [],
            updated_versions={str(ce.id): int(ce.version)},
        )


def update_episode_subtasks(
    episode_id: str,
    raw_subtasks: Sequence[Any],
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Replace contiguous half-open subtask segments on a curated episode."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        auto_merged = resolve_optimistic_concurrency(ce, expected_version, "subtasks")
        before_row = _serialize_curated_row(ce)

        total_frames = compute_total_frames(ce.clips)
        try:
            normalized = normalize_subtasks(raw_subtasks, total_frames)
        except ValueError as exc:
            if auto_merged:
                raise EditConflictError(
                    f"Episode '{ce.id}' frame length changed concurrently and subtasks no longer fit.",
                    reason="field_conflict",
                ) from exc
            raise EditValidationError(str(exc)) from exc

        ce.subtasks = normalized
        ce.version = int(ce.version) + 1
        ce.subtasks_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = datetime.now(UTC)
        db.flush()

        after_row = _serialize_curated_row(ce)
        action_label = "Edit Subtasks"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="edit_subtasks",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            before_rows=[before_row],
            after_rows=[after_row],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="edit_subtasks",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            requires_window_sync=False,
            changed_fields=["subtasks"],
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
            auto_merged=auto_merged,
            merged_fields=["subtasks"] if auto_merged else [],
            updated_versions={str(ce.id): int(ce.version)},
        )


def split_episode(
    episode_id: str,
    split_at_frame: int,
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Split a curated episode into ``[0, split_at_frame - 1]`` and ``[split_at_frame, end]`` in O(1)."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        resolve_optimistic_concurrency(ce, expected_version, "structure")
        total_frames = compute_total_frames(ce.clips)
        if split_at_frame < 1 or split_at_frame >= total_frames:
            raise EditValidationError(
                f"split_at_frame must be within [1, {total_frames - 1}], got {split_at_frame}."
            )

        before_row = _serialize_curated_row(ce)
        first_clips = slice_clips(ce.clips, 0, split_at_frame - 1)
        second_clips = slice_clips(ce.clips, split_at_frame, total_frames - 1)
        first_subtasks, second_subtasks = split_subtasks(ce.subtasks, split_at_frame, total_frames)
        now_dt = datetime.now(UTC)

        ce.clips = first_clips
        ce.frame_count = compute_total_frames(first_clips)
        ce.subtasks = first_subtasks
        ce.version = int(ce.version) + 1
        ce.structure_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = now_dt
        db.flush()

        second_ep = _insert_episode_after(
            db,
            dataset_id=ce.dataset_id,
            anchor_sort_key=ce.sort_key,
            task_text=ce.task_text,
            clips=second_clips,
            subtasks=second_subtasks,
            is_deleted=ce.is_deleted,
            updated_at=now_dt,
            updated_by=resolved_editor_id,
        )

        affected_ids = [str(ce.id), str(second_ep.id)]
        action_label = f"Split at #{split_at_frame}"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="split",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            before_rows=[before_row],
            after_rows=[_serialize_curated_row(ce), _serialize_curated_row(second_ep)],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="split",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            requires_window_sync=True,
            changed_fields=["structure"],
        )
        # Focus the newly created second half so curators can immediately seek the next cut.
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            selected_episode_id=str(second_ep.id),
            history=history,
            updated_versions={
                str(ce.id): int(ce.version),
                str(second_ep.id): int(second_ep.version),
            },
        )


def set_curated_episode_deleted(
    episode_id: str,
    is_deleted: bool,
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EpisodeStatusResult:
    """Toggle logical ``is_deleted`` on a curated episode and record per-actor history."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        resolve_optimistic_concurrency(ce, expected_version, "deleted")
        before_row = _serialize_curated_row(ce)

        ce.is_deleted = is_deleted
        ce.version = int(ce.version) + 1
        ce.deleted_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = datetime.now(UTC)
        db.flush()

        after_row = _serialize_curated_row(ce)
        op_type = "delete" if is_deleted else "restore"
        action_label = "Delete" if is_deleted else "Restore"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type=op_type,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            before_rows=[before_row],
            after_rows=[after_row],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type=op_type,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            requires_window_sync=False,
            changed_fields=["deleted"],
        )
        ordinal_index = compute_episode_ordinal_index(db, ce.dataset_id, ce.sort_key)
        return EpisodeStatusResult(
            id=str(ce.id),
            dataset_id=ce.dataset_id,
            episode_index=ordinal_index,
            version=int(ce.version),
            is_deleted=bool(ce.is_deleted),
            history=history,
            updated_versions={str(ce.id): int(ce.version)},
        )


def _bulk_set_episodes_deleted(
    dataset_id: str,
    episode_ids: Sequence[str],
    expected_versions: Mapping[str, int],
    *,
    is_deleted: bool,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Toggle ``is_deleted`` for 1+ curated episodes in one Undo-able operation."""
    verb = "delete" if is_deleted else "restore"
    verb_title = "Delete" if is_deleted else "Restore"
    op_type = "bulk_delete" if is_deleted else "bulk_restore"
    if not episode_ids:
        raise EditValidationError(f"Select at least 1 episode to {verb}.")

    unique_uuids = parse_unique_curated_ids(
        episode_ids, duplicate_message=f"Duplicate episode IDs cannot be {verb}d."
    )
    expected_by_uuid = require_expected_versions(unique_uuids, expected_versions)

    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        _acquire_dataset_edit_lock(db, dataset_id)
        _acquire_actor_history_lock(db, dataset_id, actor)
        rows_by_id = _lock_dataset_episodes(db, dataset_id, unique_uuids)
        ordered_targets = [rows_by_id[ep_uuid] for ep_uuid in unique_uuids]
        for target in ordered_targets:
            resolve_optimistic_concurrency(target, expected_by_uuid[target.id], "deleted")

        before_rows = [_serialize_curated_row(target) for target in ordered_targets]
        now_dt = datetime.now(UTC)
        for target in ordered_targets:
            target.is_deleted = is_deleted
            target.version = int(target.version) + 1
            target.deleted_updated_version = int(target.version)
            target.updated_by = resolved_editor_id
            target.updated_at = now_dt
        db.flush()

        after_rows = [_serialize_curated_row(target) for target in ordered_targets]
        affected_ids = [str(ep_uuid) for ep_uuid in unique_uuids]
        count = len(ordered_targets)
        action_label = f"{verb_title} 1 Episode" if count == 1 else f"{verb_title} {count} Episodes"
        history = _record_operation(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type=op_type,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            before_rows=before_rows,
            after_rows=after_rows,
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type=op_type,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            requires_window_sync=False,
            changed_fields=["deleted"],
        )
        return EditMutationResult(
            dataset_id=dataset_id,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            selected_episode_id=None,
            history=history,
            updated_versions={str(t.id): int(t.version) for t in ordered_targets},
        )


def bulk_delete_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
    expected_versions: Mapping[str, int],
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Logically delete 1+ curated episodes in a single operation reversible by one Undo."""
    return _bulk_set_episodes_deleted(
        dataset_id,
        episode_ids,
        expected_versions,
        is_deleted=True,
        actor_id=actor_id,
        editor_user_id=editor_user_id,
        session=session,
    )


def bulk_restore_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
    expected_versions: Mapping[str, int],
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Restore 1+ logically deleted curated episodes in a single Undo-able operation."""
    return _bulk_set_episodes_deleted(
        dataset_id,
        episode_ids,
        expected_versions,
        is_deleted=False,
        actor_id=actor_id,
        editor_user_id=editor_user_id,
        session=session,
    )
