"""Multi-clip curation operations: merge episodes, reorder clips, and unmerge clips."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from copy import deepcopy
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, session_scope
from .editor_common import (
    EditNotFoundError,
    EditValidationError,
    _assert_expected_version,
    _get_curated_episode_for_update,
    _insert_episode_after,
    _resolve_editor_user_id,
    _serialize_curated_row,
    compute_total_frames,
    normalize_actor_id,
    parse_curated_id,
)
from .history_manager import _record_operation
from .models import EditMutationResult
from .presence import assert_episodes_not_locked_by_other
from .realtime import emit_dataset_event_in_tx


def merge_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
    expected_versions: Mapping[str, int] | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Concatenate 2+ curated episodes into the first episode in the specified order."""
    if len(episode_ids) < 2:
        raise EditValidationError("Select at least 2 episodes to merge.")

    unique_check: list[uuid.UUID] = []
    seen_uuids: set[uuid.UUID] = set()
    for raw_id in episode_ids:
        parsed = parse_curated_id(raw_id)
        if parsed in seen_uuids:
            raise EditValidationError("Duplicate episode IDs cannot be merged.")
        seen_uuids.add(parsed)
        unique_check.append(parsed)

    normalized_expected: dict[str, int] | None = None
    if expected_versions is not None:
        normalized_expected = {}
        for raw_key, ver in expected_versions.items():
            if int(ver) < 1:
                raise EditValidationError("Expected version must be >= 1.")
            normalized_expected[str(parse_curated_id(raw_key))] = int(ver)

    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        # Lock only target rows in deterministic UUID order to prevent multi-actor deadlocks.
        rows = list(
            db.scalars(
                select(CuratedEpisode)
                .where(
                    CuratedEpisode.dataset_id == dataset_id,
                    CuratedEpisode.id.in_(unique_check),
                )
                .order_by(CuratedEpisode.id.asc())
                .with_for_update()
            ).all()
        )
        rows_by_id = {row.id: row for row in rows}
        if len(rows_by_id) != len(unique_check):
            raise EditNotFoundError("One or more episodes were not found in this dataset.")

        assert_episodes_not_locked_by_other(
            db,
            dataset_id=dataset_id,
            episode_ids=unique_check,
            actor_id=actor,
        )

        ordered_targets = [rows_by_id[ep_uuid] for ep_uuid in unique_check]
        if normalized_expected is not None:
            for target in ordered_targets:
                _assert_expected_version(target, normalized_expected.get(str(target.id)))

        before_rows = [_serialize_curated_row(target) for target in ordered_targets]

        primary = ordered_targets[0]
        merged_clips: list[dict[str, Any]] = []
        for target in ordered_targets:
            merged_clips.extend(deepcopy(list(target.clips)))

        primary.clips = merged_clips
        primary.frame_count = compute_total_frames(merged_clips)
        primary.version = int(primary.version) + 1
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
        )
        return EditMutationResult(
            dataset_id=dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(primary.id)],
            selected_episode_id=str(primary.id),
            history=history,
        )


def reorder_episode_clips(
    episode_id: str,
    clip_indices: Sequence[int],
    expected_version: int | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Reorder clips inside a multi-clip curated episode according to ``clip_indices``."""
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
        clip_count = len(ce.clips)
        if clip_count < 2:
            raise EditValidationError("Episode must contain at least 2 clips to reorder.")
        if sorted(clip_indices) != list(range(clip_count)):
            raise EditValidationError(
                f"clip_indices must be a permutation of [0..{clip_count - 1}]."
            )

        before_row = _serialize_curated_row(ce)
        reordered = [deepcopy(ce.clips[idx]) for idx in clip_indices]
        ce.clips = reordered
        ce.frame_count = compute_total_frames(reordered)
        ce.version = int(ce.version) + 1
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
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
        )


def unmerge_clip(
    episode_id: str,
    clip_index: int,
    expected_version: int | None = None,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Extract one clip from a merged episode into an independent curated episode in O(1)."""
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
        clip_count = len(ce.clips)
        if clip_count < 2:
            raise EditValidationError("Episode must contain at least 2 clips to unmerge.")
        if clip_index < 0 or clip_index >= clip_count:
            raise EditValidationError(f"clip_index {clip_index} is out of bounds.")

        before_row = _serialize_curated_row(ce)
        clips_copy = deepcopy(list(ce.clips))
        extracted_clip = clips_copy.pop(clip_index)
        now_dt = datetime.now(UTC)

        ce.clips = clips_copy
        ce.frame_count = compute_total_frames(clips_copy)
        ce.version = int(ce.version) + 1
        ce.updated_by = resolved_editor_id
        ce.updated_at = now_dt
        db.flush()

        new_ep = _insert_episode_after(
            db,
            dataset_id=ce.dataset_id,
            anchor_sort_key=ce.sort_key,
            task_text=ce.task_text,
            clips=[extracted_clip],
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
        )
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            selected_episode_id=str(ce.id),
            history=history,
        )
