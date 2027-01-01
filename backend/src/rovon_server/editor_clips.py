"""Multi-clip curation operations: merge episodes, reorder clips, and unmerge clips."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from copy import deepcopy
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, session_scope
from .editor_common import (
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
    compute_total_frames,
    normalize_actor_id,
    parse_unique_curated_ids,
    require_expected_versions,
    resolve_optimistic_concurrency,
)
from .history_manager import _record_operation
from .models import EditMutationResult
from .realtime import emit_dataset_event_in_tx
from .subtasks import (
    merge_episode_subtasks,
    reorder_episode_subtasks,
    unmerge_episode_subtasks,
)


def merge_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
    expected_versions: Mapping[str, int],
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Concatenate 2+ curated episodes into the first episode in the specified order."""
    if len(episode_ids) < 2:
        raise EditValidationError("Select at least 2 episodes to merge.")

    unique_check = parse_unique_curated_ids(
        episode_ids, duplicate_message="Duplicate episode IDs cannot be merged."
    )
    expected_by_uuid = require_expected_versions(unique_check, expected_versions)

    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        _acquire_dataset_edit_lock(db, dataset_id)
        _acquire_actor_history_lock(db, dataset_id, actor)
        rows_by_id = _lock_dataset_episodes(db, dataset_id, unique_check)
        ordered_targets = [rows_by_id[ep_uuid] for ep_uuid in unique_check]
        for target in ordered_targets:
            resolve_optimistic_concurrency(target, expected_by_uuid[target.id], "structure")
        if any(target.is_deleted for target in ordered_targets):
            raise EditValidationError("Deleted episodes cannot be merged. Restore them first.")

        before_rows = [_serialize_curated_row(target) for target in ordered_targets]

        primary = ordered_targets[0]
        merged_clips: list[dict[str, Any]] = []
        subtask_inputs: list[tuple[int, Sequence[dict[str, Any]] | None]] = []
        for target in ordered_targets:
            target_clips = deepcopy(list(target.clips))
            merged_clips.extend(target_clips)
            subtask_inputs.append((compute_total_frames(target_clips), list(target.subtasks or [])))

        merged_subtasks = merge_episode_subtasks(subtask_inputs)
        primary.clips = merged_clips
        primary.frame_count = compute_total_frames(merged_clips)
        primary.subtasks = merged_subtasks
        primary.version = int(primary.version) + 1
        primary.structure_updated_version = int(primary.version)
        if merged_subtasks:
            primary.subtasks_updated_version = int(primary.version)
        primary.is_deleted = False
        primary.updated_by = resolved_editor_id
        primary.updated_at = datetime.now(UTC)

        remove_ids = [target.id for target in ordered_targets[1:]]
        db.execute(delete(CuratedEpisode).where(CuratedEpisode.id.in_(remove_ids)))
        db.flush()

        after_row = _serialize_curated_row(primary)
        affected_all_ids = [str(ep_uuid) for ep_uuid in unique_check]
        action_label = f"Merge {len(ordered_targets)} Episodes"
        history = _record_operation(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="merge",
            action_label=action_label,
            affected_episode_ids=affected_all_ids,
            before_rows=before_rows,
            after_rows=[after_row],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="merge",
            action_label=action_label,
            affected_episode_ids=affected_all_ids,
            requires_window_sync=True,
            changed_fields=["structure"],
        )
        return EditMutationResult(
            dataset_id=dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(primary.id)],
            selected_episode_id=str(primary.id),
            history=history,
            updated_versions={str(primary.id): int(primary.version)},
        )


def reorder_episode_clips(
    episode_id: str,
    clip_indices: Sequence[int],
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Reorder clips inside a multi-clip curated episode according to ``clip_indices``."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        auto_merged = resolve_optimistic_concurrency(ce, expected_version, "clips")
        clip_count = len(ce.clips)
        if clip_count < 2:
            if auto_merged:
                raise EditConflictError(
                    f"Episode '{ce.id}' clips changed concurrently and cannot be reordered.",
                    reason="field_conflict",
                )
            raise EditValidationError("Episode must contain at least 2 clips to reorder.")
        if sorted(clip_indices) != list(range(clip_count)):
            if auto_merged:
                raise EditConflictError(
                    f"Episode '{ce.id}' clips changed concurrently and clip_indices no longer match.",
                    reason="field_conflict",
                )
            raise EditValidationError(
                f"clip_indices must be a permutation of [0..{clip_count - 1}]."
            )

        before_row = _serialize_curated_row(ce)
        clip_lengths = [int(c["end_frame"]) - int(c["start_frame"]) + 1 for c in ce.clips]
        reordered = [deepcopy(ce.clips[idx]) for idx in clip_indices]
        remapped_subtasks = reorder_episode_subtasks(ce.subtasks, clip_lengths, clip_indices)
        subtasks_changed = remapped_subtasks != list(ce.subtasks or [])
        ce.clips = reordered
        ce.frame_count = compute_total_frames(reordered)
        ce.subtasks = remapped_subtasks
        ce.version = int(ce.version) + 1
        ce.clips_updated_version = int(ce.version)
        if subtasks_changed:
            ce.subtasks_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = datetime.now(UTC)
        db.flush()

        after_row = _serialize_curated_row(ce)
        action_label = "Reorder Clips"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="reorder_clips",
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            before_rows=[before_row],
            after_rows=[after_row],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="reorder_clips",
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


def unmerge_clip(
    episode_id: str,
    clip_index: int,
    expected_version: int,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Extract one clip from a merged episode into an independent curated episode in O(1)."""
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        ce = _get_curated_episode_for_update(db, episode_id, actor_id=actor)
        resolve_optimistic_concurrency(ce, expected_version, "structure")
        clip_count = len(ce.clips)
        if clip_count < 2:
            raise EditValidationError("Episode must contain at least 2 clips to unmerge.")
        if clip_index < 0 or clip_index >= clip_count:
            raise EditValidationError(f"clip_index {clip_index} is out of bounds.")

        before_row = _serialize_curated_row(ce)
        clips_copy = deepcopy(list(ce.clips))
        clip_lengths = [int(c["end_frame"]) - int(c["start_frame"]) + 1 for c in clips_copy]
        remaining_subtasks, extracted_subtasks = unmerge_episode_subtasks(
            ce.subtasks, clip_lengths, clip_index
        )
        extracted_clip = clips_copy.pop(clip_index)
        now_dt = datetime.now(UTC)

        subtasks_changed = remaining_subtasks != list(ce.subtasks or [])
        ce.clips = clips_copy
        ce.frame_count = compute_total_frames(clips_copy)
        ce.subtasks = remaining_subtasks
        ce.version = int(ce.version) + 1
        ce.structure_updated_version = int(ce.version)
        if subtasks_changed:
            ce.subtasks_updated_version = int(ce.version)
        ce.updated_by = resolved_editor_id
        ce.updated_at = now_dt
        db.flush()

        new_ep = _insert_episode_after(
            db,
            dataset_id=ce.dataset_id,
            anchor_sort_key=ce.sort_key,
            task_text=ce.task_text,
            clips=[extracted_clip],
            subtasks=extracted_subtasks,
            is_deleted=ce.is_deleted,
            updated_at=now_dt,
            updated_by=resolved_editor_id,
        )

        affected_ids = [str(ce.id), str(new_ep.id)]
        action_label = "Unmerge Clip"
        history = _record_operation(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="unmerge",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            before_rows=[before_row],
            after_rows=[_serialize_curated_row(ce), _serialize_curated_row(new_ep)],
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=ce.dataset_id,
            actor_id=actor,
            op_type="unmerge",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            requires_window_sync=True,
            changed_fields=["structure"],
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            selected_episode_id=str(ce.id),
            history=history,
            updated_versions={
                str(ce.id): int(ce.version),
                str(new_ep.id): int(new_ep.version),
            },
        )
