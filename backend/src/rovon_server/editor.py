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
    _assert_expected_version,
    _get_curated_episode_for_update,
    _insert_episode_after,
    _lock_dataset_episodes,
    _resolve_editor_user_id,
    _serialize_curated_row,
    compute_episode_ordinal_index,
    compute_total_frames,
    normalize_actor_id,
    normalize_expected_versions,
    parse_curated_id,
    parse_unique_curated_ids,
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
from .presence import assert_episodes_not_locked_by_other, transfer_actor_lock_to_episode
from .realtime import emit_dataset_event_in_tx

__all__ = [
    "EditConflictError",
    "EditNotFoundError",
    "EditValidationError",
    "MAX_ACTOR_ID_LENGTH",
    "MAX_HISTORY_GENERATIONS",
    "MIN_CLIP_FRAMES",
    "bulk_delete_episodes",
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
    "update_episode_task",
]


def trim_episode(
    episode_id: str,
    start_frame: int,
    end_frame: int,
    expected_version: int | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Trim a curated episode to inclusive logical frame bounds ``[start_frame, end_frame]``."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id)
        assert_episodes_not_locked_by_other(
            db,
            dataset_id=ce.dataset_id,
            episode_ids=[ce.id],
            actor_id=actor,
        )
        _assert_expected_version(ce, expected_version)
        before_row = _serialize_curated_row(ce)

        new_clips = slice_clips(ce.clips, start_frame, end_frame)
        ce.clips = new_clips
        ce.frame_count = compute_total_frames(new_clips)
        ce.version = int(ce.version) + 1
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
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
        )


def reset_episode_trim(
    episode_id: str,
    expected_version: int | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Restore every clip inside a curated episode to its full source episode length."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id)
        assert_episodes_not_locked_by_other(
            db,
            dataset_id=ce.dataset_id,
            episode_ids=[ce.id],
            actor_id=actor,
        )
        _assert_expected_version(ce, expected_version)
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

        ce.clips = reset_clips
        ce.frame_count = compute_total_frames(reset_clips)
        ce.version = int(ce.version) + 1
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
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
        )


def update_episode_task(
    episode_id: str,
    task_text: str,
    expected_version: int | None = None,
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
        ce = _get_curated_episode_for_update(db, episode_id)
        assert_episodes_not_locked_by_other(
            db,
            dataset_id=ce.dataset_id,
            episode_ids=[ce.id],
            actor_id=actor,
        )
        _assert_expected_version(ce, expected_version)
        before_row = _serialize_curated_row(ce)

        ce.task_text = cleaned
        ce.version = int(ce.version) + 1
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
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
        )


def split_episode(
    episode_id: str,
    split_at_frame: int,
    expected_version: int | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Split a curated episode into ``[0, split_at_frame - 1]`` and ``[split_at_frame, end]`` in O(1)."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id)
        assert_episodes_not_locked_by_other(
            db,
            dataset_id=ce.dataset_id,
            episode_ids=[ce.id],
            actor_id=actor,
        )
        _assert_expected_version(ce, expected_version)
        total_frames = compute_total_frames(ce.clips)
        if split_at_frame < 1 or split_at_frame >= total_frames:
            raise EditValidationError(
                f"split_at_frame must be within [1, {total_frames - 1}], got {split_at_frame}."
            )

        before_row = _serialize_curated_row(ce)
        first_clips = slice_clips(ce.clips, 0, split_at_frame - 1)
        second_clips = slice_clips(ce.clips, split_at_frame, total_frames - 1)
        now_dt = datetime.now(UTC)

        ce.clips = first_clips
        ce.frame_count = compute_total_frames(first_clips)
        ce.version = int(ce.version) + 1
        ce.updated_by = resolved_editor_id
        ce.updated_at = now_dt
        db.flush()

        second_ep = _insert_episode_after(
            db,
            dataset_id=ce.dataset_id,
            anchor_sort_key=ce.sort_key,
            task_text=ce.task_text,
            clips=second_clips,
            is_deleted=ce.is_deleted,
            updated_at=now_dt,
            updated_by=resolved_editor_id,
        )
        transfer_actor_lock_to_episode(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            from_episode_id=ce.id,
            to_episode_id=second_ep.id,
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
        )
        # Focus the newly created second half so curators can immediately seek the next cut.
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            selected_episode_id=str(second_ep.id),
            history=history,
        )


def set_curated_episode_deleted(
    episode_id: str,
    is_deleted: bool,
    expected_version: int | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EpisodeStatusResult:
    """Toggle logical ``is_deleted`` on a curated episode and record per-actor history."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id)
        assert_episodes_not_locked_by_other(
            db,
            dataset_id=ce.dataset_id,
            episode_ids=[ce.id],
            actor_id=actor,
        )
        _assert_expected_version(ce, expected_version)
        before_row = _serialize_curated_row(ce)

        ce.is_deleted = is_deleted
        ce.version = int(ce.version) + 1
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
        )
        ordinal_index = compute_episode_ordinal_index(db, ce.dataset_id, ce.sort_key)
        return EpisodeStatusResult(
            id=str(ce.id),
            dataset_id=ce.dataset_id,
            episode_index=ordinal_index,
            version=int(ce.version),
            is_deleted=bool(ce.is_deleted),
            history=history,
        )


def bulk_delete_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
    expected_versions: Mapping[str, int] | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Logically delete 1+ curated episodes in a single operation reversible by one Undo."""
    if not episode_ids:
        raise EditValidationError("Select at least 1 episode to delete.")

    unique_uuids = parse_unique_curated_ids(
        episode_ids, duplicate_message="Duplicate episode IDs cannot be deleted."
    )
    normalized_expected = normalize_expected_versions(expected_versions)

    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        rows_by_id = _lock_dataset_episodes(db, dataset_id, unique_uuids)
        assert_episodes_not_locked_by_other(
            db,
            dataset_id=dataset_id,
            episode_ids=unique_uuids,
            actor_id=actor,
        )

        ordered_targets = [rows_by_id[ep_uuid] for ep_uuid in unique_uuids]
        if normalized_expected is not None:
            for target in ordered_targets:
                _assert_expected_version(target, normalized_expected.get(str(target.id)))

        before_rows = [_serialize_curated_row(target) for target in ordered_targets]
        now_dt = datetime.now(UTC)
        for target in ordered_targets:
            target.is_deleted = True
            target.version = int(target.version) + 1
            target.updated_by = resolved_editor_id
            target.updated_at = now_dt
        db.flush()

        after_rows = [_serialize_curated_row(target) for target in ordered_targets]
        affected_ids = [str(ep_uuid) for ep_uuid in unique_uuids]
        count = len(ordered_targets)
        action_label = "Delete 1 Episode" if count == 1 else f"Delete {count} Episodes"
        history = _record_operation(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="bulk_delete",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            before_rows=before_rows,
            after_rows=after_rows,
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="bulk_delete",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            requires_window_sync=False,
        )
        return EditMutationResult(
            dataset_id=dataset_id,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            selected_episode_id=None,
            history=history,
        )
