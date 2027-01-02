"""Selective reset engine for episodes (1-step Undo/Redo) and full datasets (hard reset)."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, EditOperation, Episode, session_scope
from .editor_common import (
    EditConflictError,
    EditNotFoundError,
    EditValidationError,
    _acquire_actor_history_lock,
    _acquire_dataset_edit_lock,
    _acquire_dataset_reset_lock,
    _lock_dataset_episodes,
    _normalize_clips,
    _resolve_editor_user_id,
    _serialize_curated_row,
    compute_total_frames,
    normalize_actor_id,
    parse_unique_curated_ids,
    require_expected_versions,
)
from .history_manager import _build_actor_history_state, _record_operation
from .models import (
    EditHistoryState,
    EditMutationResult,
    ResetDatasetPreviewResponse,
    ResetDatasetResult,
    ResetEpisodesPreviewResponse,
)
from .order_key import generate_initial_keys, key_after, key_between
from .realtime import emit_dataset_event_in_tx
from .subtasks import normalize_subtasks_unchecked


@dataclass(frozen=True)
class ResetOptions:
    """Normalized selection of which fields to revert back to import state."""

    reset_structure: bool = True
    reset_trim: bool = True
    reset_task: bool = True
    reset_subtasks: bool = True
    reset_deleted: bool = True

    def validate(self) -> None:
        if not any(
            (
                self.reset_structure,
                self.reset_trim,
                self.reset_task,
                self.reset_subtasks,
                self.reset_deleted,
            )
        ):
            raise EditValidationError("At least one reset option must be selected.")

    @property
    def is_full_reset(self) -> bool:
        return (
            self.reset_structure
            and self.reset_trim
            and self.reset_task
            and self.reset_subtasks
            and self.reset_deleted
        )


def _build_unique_source_task_summary(
    clips: Sequence[dict[str, Any]],
    sources_by_id: Mapping[str, Episode],
) -> str:
    """Join unique source ``task_summary`` strings in clip order with ``' / '``."""
    seen: set[str] = set()
    parts: list[str] = []
    for clip in clips:
        src_id = str(clip["source_episode_id"])
        src_ep = sources_by_id.get(src_id)
        if src_ep is None:
            raise EditNotFoundError(f"Source episode '{src_id}' not found")
        summary = str(src_ep.task_summary)
        if summary and summary not in seen:
            seen.add(summary)
            parts.append(summary)
    return " / ".join(parts)


def _full_clips_for_existing(
    clips: Sequence[dict[str, Any]],
    sources_by_id: Mapping[str, Episode],
) -> list[dict[str, Any]]:
    """Expand each clip in place to its full source episode frame range."""
    expanded: list[dict[str, Any]] = []
    for clip in clips:
        src_id = str(clip["source_episode_id"])
        src_ep = sources_by_id.get(src_id)
        if src_ep is None:
            raise EditNotFoundError(f"Source episode '{src_id}' not found")
        expanded.append(
            {
                "source_episode_id": src_id,
                "start_frame": 0,
                "end_frame": max(0, int(src_ep.length) - 1),
            }
        )
    return expanded


def _expand_structure_component(
    all_rows: Sequence[CuratedEpisode],
    requested_ids: set[uuid.UUID],
) -> tuple[list[CuratedEpisode], set[str]]:
    """Expand requested rows to the connected component sharing any ``source_episode_id``."""
    rows_by_id = {row.id: row for row in all_rows}
    selected_ids: set[uuid.UUID] = set(requested_ids)
    seen_sources: set[str] = set()
    for ep_id in selected_ids:
        row = rows_by_id.get(ep_id)
        if row is not None:
            for clip in row.clips:
                seen_sources.add(str(clip["source_episode_id"]))

    changed = True
    while changed:
        changed = False
        for row in all_rows:
            if row.id in selected_ids:
                continue
            clip_sources = {str(clip["source_episode_id"]) for clip in row.clips}
            if clip_sources & seen_sources:
                selected_ids.add(row.id)
                if clip_sources - seen_sources:
                    seen_sources |= clip_sources
                changed = True

    component_rows = [row for row in all_rows if row.id in selected_ids]
    return component_rows, seen_sources


def _compute_source_preserved_state(
    src_ep: Episode,
    referencing_rows: Sequence[CuratedEpisode],
    options: ResetOptions,
) -> tuple[list[dict[str, Any]], str, list[dict[str, Any]], bool, bool]:
    """Compute restored ``(clips, task_text, subtasks, is_deleted, subtasks_auto_cleared)``.

    Preserves envelope trim ``[min(start), max(end)]`` when ``reset_structure=True`` and
    ``reset_trim=False``, inherits task/deleted state when unchecked, and auto-clears
    subtasks when frame count changes.
    """
    src_id = str(src_ep.id)
    max_frame = max(0, int(src_ep.length) - 1)

    if options.reset_trim:
        new_clips = [{"source_episode_id": src_id, "start_frame": 0, "end_frame": max_frame}]
    else:
        matching_clips = [
            clip
            for row in referencing_rows
            for clip in row.clips
            if str(clip["source_episode_id"]) == src_id
        ]
        if matching_clips:
            start_frame = max(0, min(int(c["start_frame"]) for c in matching_clips))
            end_frame = min(max_frame, max(int(c["end_frame"]) for c in matching_clips))
            if end_frame < start_frame:
                start_frame, end_frame = 0, max_frame
            new_clips = [
                {
                    "source_episode_id": src_id,
                    "start_frame": start_frame,
                    "end_frame": end_frame,
                }
            ]
        else:
            new_clips = [{"source_episode_id": src_id, "start_frame": 0, "end_frame": max_frame}]

    new_frame_count = compute_total_frames(new_clips)

    if options.reset_task or not referencing_rows:
        new_task = str(src_ep.task_summary)
    else:
        new_task = str(referencing_rows[0].task_text)

    if options.reset_deleted or not referencing_rows:
        new_deleted = False
    else:
        new_deleted = all(bool(row.is_deleted) for row in referencing_rows)

    subtasks_auto_cleared = False
    if options.reset_subtasks or not referencing_rows:
        new_subtasks: list[dict[str, Any]] = []
    else:
        single_exact_row = next(
            (
                row
                for row in referencing_rows
                if len(row.clips) == 1
                and str(row.clips[0]["source_episode_id"]) == src_id
                and int(row.frame_count) == new_frame_count
            ),
            None,
        )
        if single_exact_row is not None:
            new_subtasks = normalize_subtasks_unchecked(single_exact_row.subtasks)
        else:
            had_any_subtasks = any(bool(normalize_subtasks_unchecked(r.subtasks)) for r in referencing_rows)
            new_subtasks = []
            subtasks_auto_cleared = had_any_subtasks

    return new_clips, new_task, new_subtasks, new_deleted, subtasks_auto_cleared


def _compute_in_place_row_state(
    row: CuratedEpisode,
    sources_by_id: Mapping[str, Episode],
    options: ResetOptions,
) -> tuple[list[dict[str, Any]], str, list[dict[str, Any]], bool, bool, bool]:
    """Compute updated fields for a row when ``reset_structure=False``.

    Returns ``(clips, task_text, subtasks, is_deleted, subtasks_auto_cleared, changed)``.
    """
    old_clips = _normalize_clips(row.clips)
    old_task = str(row.task_text)
    old_subtasks = normalize_subtasks_unchecked(row.subtasks)
    old_deleted = bool(row.is_deleted)
    old_frames = int(row.frame_count)

    new_clips = _full_clips_for_existing(old_clips, sources_by_id) if options.reset_trim else old_clips
    new_frames = compute_total_frames(new_clips)
    new_task = _build_unique_source_task_summary(old_clips, sources_by_id) if options.reset_task else old_task
    new_deleted = False if options.reset_deleted else old_deleted

    subtasks_auto_cleared = False
    if options.reset_subtasks:
        new_subtasks: list[dict[str, Any]] = []
    elif new_frames != old_frames:
        subtasks_auto_cleared = bool(old_subtasks)
        new_subtasks = []
    else:
        new_subtasks = old_subtasks

    changed = (
        new_clips != old_clips
        or new_task != old_task
        or new_subtasks != old_subtasks
        or new_deleted != old_deleted
    )
    return new_clips, new_task, new_subtasks, new_deleted, subtasks_auto_cleared, changed


def _allocate_keys_in_slot(
    count: int,
    left_key: str | None,
    right_key: str | None,
) -> list[str]:
    """Allocate ``count`` strictly increasing base-62 order keys between ``left_key`` and ``right_key``."""
    if count <= 0:
        return []
    keys: list[str] = []
    cursor = left_key
    for _ in range(count):
        if right_key is None:
            next_key = key_after(cursor)
        else:
            next_key = key_between(cursor, right_key)
        keys.append(next_key)
        cursor = next_key
    return keys


def _load_dataset_sources(db: Session, dataset_id: str) -> list[Episode]:
    return list(
        db.scalars(
            select(Episode)
            .where(Episode.dataset_id == dataset_id)
            .order_by(Episode.episode_index.asc())
        ).all()
    )


def _load_curated_rows(db: Session, dataset_id: str, *, for_update: bool = False) -> list[CuratedEpisode]:
    stmt = select(CuratedEpisode).where(CuratedEpisode.dataset_id == dataset_id)
    if for_update:
        stmt = stmt.order_by(CuratedEpisode.id.asc()).with_for_update()
    else:
        stmt = stmt.order_by(CuratedEpisode.sort_key.asc())
    rows = list(db.scalars(stmt).all())
    if for_update:
        rows.sort(key=lambda r: str(r.sort_key))
    return rows


def _is_row_trimmed(row: CuratedEpisode, sources_by_id: Mapping[str, Episode]) -> bool:
    for clip in row.clips:
        src = sources_by_id.get(str(clip["source_episode_id"]))
        if src is None:
            continue
        if int(clip["start_frame"]) != 0 or int(clip["end_frame"]) != max(0, int(src.length) - 1):
            return True
    return False


def _is_structure_modified(
    curated_rows: Sequence[CuratedEpisode],
    source_rows: Sequence[Episode],
) -> tuple[bool, int]:
    """Detect whether curated rows deviate from 1:1 original source episode order/composition."""
    if len(curated_rows) != len(source_rows):
        split_or_merged = sum(1 for r in curated_rows if len(r.clips) != 1)
        return True, max(split_or_merged, abs(len(curated_rows) - len(source_rows)))

    split_or_merged_count = 0
    order_changed = False
    seen_sources: set[str] = set()
    for row, src in zip(curated_rows, source_rows, strict=True):
        if len(row.clips) != 1:
            split_or_merged_count += 1
            order_changed = True
            continue
        clip_src = str(row.clips[0]["source_episode_id"])
        if clip_src in seen_sources or clip_src != str(src.id):
            order_changed = True
        seen_sources.add(clip_src)

    return order_changed or split_or_merged_count > 0, split_or_merged_count


def _format_reset_action_label(options: ResetOptions, count: int) -> str:
    if options.is_full_reset:
        return f"Reset {count} ep" if count != 1 else "Reset Episode"
    tags: list[str] = []
    if options.reset_structure:
        tags.append("Struct")
    if options.reset_trim:
        tags.append("Trim")
    if options.reset_task:
        tags.append("Task")
    if options.reset_subtasks:
        tags.append("Subtasks")
    if options.reset_deleted:
        tags.append("Status")
    return f"Reset ({','.join(tags)})"


def preview_reset_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
    options: ResetOptions,
    session: Session | None = None,
) -> ResetEpisodesPreviewResponse:
    """Compute the exact affected scope and warnings for an episode-level reset."""
    options.validate()
    requested_uuids = parse_unique_curated_ids(
        episode_ids,
        duplicate_message="Duplicate episode IDs cannot be reset together.",
    )
    requested_set = set(requested_uuids)

    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        all_rows = _load_curated_rows(db, dataset_id, for_update=False)
        rows_by_id = {row.id: row for row in all_rows}
        if not requested_set.issubset(rows_by_id.keys()):
            raise EditNotFoundError("One or more episodes were not found in this dataset.")

        ordinal_by_id = {row.id: idx for idx, row in enumerate(all_rows)}
        sources_by_id = {str(ep.id): ep for ep in _load_dataset_sources(db, dataset_id)}

        if options.reset_structure:
            affected_rows, component_source_ids = _expand_structure_component(all_rows, requested_set)
            affected_ids = [str(row.id) for row in affected_rows]
            extra_rows = [row for row in affected_rows if row.id not in requested_set]
            ordered_sources = sorted(
                (sources_by_id[s_id] for s_id in component_source_ids if s_id in sources_by_id),
                key=lambda ep: int(ep.episode_index),
            )
            auto_cleared = 0
            for src_ep in ordered_sources:
                referencing = [
                    r
                    for r in affected_rows
                    if any(str(c["source_episode_id"]) == str(src_ep.id) for c in r.clips)
                ]
                *_, cleared = _compute_source_preserved_state(src_ep, referencing, options)
                if cleared:
                    auto_cleared += 1
            resulting_count = len(ordered_sources)
        else:
            affected_rows = [row for row in all_rows if row.id in requested_set]
            affected_ids = [str(row.id) for row in affected_rows]
            extra_rows = []
            auto_cleared = 0
            for row in affected_rows:
                *_, cleared, _ = _compute_in_place_row_state(row, sources_by_id, options)
                if cleared:
                    auto_cleared += 1
            resulting_count = len(affected_rows)

        return ResetEpisodesPreviewResponse(
            dataset_id=dataset_id,
            requested_episode_ids=[str(ep_id) for ep_id in requested_uuids],
            affected_episode_ids=affected_ids,
            extra_episode_ids=[str(r.id) for r in extra_rows],
            extra_episode_indices=[ordinal_by_id[r.id] for r in extra_rows],
            affected_versions={str(r.id): int(r.version) for r in affected_rows},
            affected_episode_count=len(affected_rows),
            resulting_episode_count=resulting_count,
            deleted_affected_count=sum(1 for r in affected_rows if bool(r.is_deleted)),
            auto_cleared_subtasks_count=auto_cleared,
        )


def reset_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
    options: ResetOptions,
    expected_versions: Mapping[str, int],
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Reset 1+ curated episodes (expanding Split/Merge groups when ``reset_structure=True``).

    Recorded as a single ``EditOperation`` (``op_type='reset_episodes'``) for 1-step Undo/Redo.
    """
    options.validate()
    requested_uuids = parse_unique_curated_ids(
        episode_ids,
        duplicate_message="Duplicate episode IDs cannot be reset together.",
    )
    requested_set = set(requested_uuids)
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    now_dt = datetime.now(UTC)

    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        _acquire_dataset_edit_lock(db, dataset_id)
        _acquire_actor_history_lock(db, dataset_id, actor)
        sources_by_id = {str(ep.id): ep for ep in _load_dataset_sources(db, dataset_id)}

        if not options.reset_structure:
            locked_map = _lock_dataset_episodes(db, dataset_id, requested_uuids)
            resolved_versions = require_expected_versions(requested_uuids, expected_versions)
            target_rows = [locked_map[ep_id] for ep_id in requested_uuids]

            for row in target_rows:
                expected_ver = resolved_versions[row.id]
                if int(row.version) != expected_ver:
                    raise EditConflictError(
                        f"Episode '{row.id}' was modified by another editor "
                        f"(expected version {expected_ver}, current version {row.version}).",
                        reason="deleted" if options.reset_deleted else "field_conflict",
                    )

            before_rows: list[dict[str, Any]] = []
            after_rows: list[dict[str, Any]] = []
            updated_versions: dict[str, int] = {}
            changed_fields_set: set[str] = set()
            deleted_changed = False

            for row in target_rows:
                new_clips, new_task, new_subtasks, new_deleted, _cleared, changed = (
                    _compute_in_place_row_state(row, sources_by_id, options)
                )
                if not changed:
                    updated_versions[str(row.id)] = int(row.version)
                    continue

                before_rows.append(_serialize_curated_row(row))
                next_ver = int(row.version) + 1
                if new_clips != _normalize_clips(row.clips):
                    row.clips = new_clips
                    row.frame_count = compute_total_frames(new_clips)
                    row.clips_updated_version = next_ver
                    changed_fields_set.add("clips")
                if new_task != str(row.task_text):
                    row.task_text = new_task
                    row.task_updated_version = next_ver
                    changed_fields_set.add("task")
                if new_subtasks != normalize_subtasks_unchecked(row.subtasks):
                    row.subtasks = new_subtasks
                    row.subtasks_updated_version = next_ver
                    changed_fields_set.add("subtasks")
                if new_deleted != bool(row.is_deleted):
                    row.is_deleted = new_deleted
                    row.deleted_updated_version = next_ver
                    changed_fields_set.add("is_deleted")
                    deleted_changed = True
                row.version = next_ver
                row.updated_by = resolved_editor_id
                row.updated_at = now_dt
                db.flush()
                after_rows.append(_serialize_curated_row(row))
                updated_versions[str(row.id)] = next_ver

            if not before_rows:
                return EditMutationResult(
                    dataset_id=dataset_id,
                    action_label="No changes to reset",
                    affected_episode_ids=[str(r.id) for r in target_rows],
                    selected_episode_id=str(target_rows[0].id),
                    history=_build_actor_history_state(db, dataset_id, actor),
                    updated_versions=updated_versions,
                )

            affected_ids = [row["id"] for row in after_rows]
            action_label = _format_reset_action_label(options, len(affected_ids))
            history = _record_operation(
                db,
                dataset_id=dataset_id,
                actor_id=actor,
                op_type="reset_episodes",
                action_label=action_label,
                affected_episode_ids=affected_ids,
                before_rows=before_rows,
                after_rows=after_rows,
            )
            emit_dataset_event_in_tx(
                db,
                dataset_id=dataset_id,
                actor_id=actor,
                op_type="reset_episodes",
                action_label=action_label,
                affected_episode_ids=affected_ids,
                requires_window_sync=deleted_changed or len(affected_ids) > 1,
                changed_fields=sorted(changed_fields_set),
            )
            return EditMutationResult(
                dataset_id=dataset_id,
                action_label=action_label,
                affected_episode_ids=affected_ids,
                selected_episode_id=affected_ids[0],
                history=history,
                updated_versions=updated_versions,
            )

        # Structure reset path: lock all dataset rows in deterministic ID order so connected
        # components and adjacent sort_key bounds are computed atomically without deadlocks.
        all_rows = _load_curated_rows(db, dataset_id, for_update=True)
        rows_by_id = {row.id: row for row in all_rows}
        if not requested_set.issubset(rows_by_id.keys()):
            raise EditNotFoundError("One or more episodes were not found in this dataset.")

        component_rows, component_source_ids = _expand_structure_component(all_rows, requested_set)
        component_ids = [row.id for row in component_rows]
        resolved_versions = require_expected_versions(component_ids, expected_versions)
        for row in component_rows:
            expected_ver = resolved_versions[row.id]
            if int(row.version) != expected_ver:
                raise EditConflictError(
                    f"Episode '{row.id}' was modified by another editor "
                    f"(expected version {expected_ver}, current version {row.version}).",
                    reason="structure_changed",
                )

        ordered_sources = sorted(
            (sources_by_id[s_id] for s_id in component_source_ids if s_id in sources_by_id),
            key=lambda ep: int(ep.episode_index),
        )
        if not ordered_sources:
            raise EditNotFoundError("Source episodes for the selected curated episodes were not found.")

        component_id_set = {row.id for row in component_rows}
        min_key = str(component_rows[0].sort_key)
        untouched_left = [str(r.sort_key) for r in all_rows if r.id not in component_id_set and str(r.sort_key) < min_key]
        untouched_right = [str(r.sort_key) for r in all_rows if r.id not in component_id_set and str(r.sort_key) > min_key]
        left_bound = untouched_left[-1] if untouched_left else None
        right_bound = untouched_right[0] if untouched_right else None
        new_sort_keys = _allocate_keys_in_slot(len(ordered_sources), left_bound, right_bound)

        before_rows = [_serialize_curated_row(row) for row in component_rows]

        # Delete component rows first and flush so freed sort_keys can be safely reused.
        db.execute(
            delete(CuratedEpisode).where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.id.in_(component_ids),
            )
        )
        db.flush()

        new_curated_rows: list[CuratedEpisode] = []
        updated_versions = {}
        for idx, src_ep in enumerate(ordered_sources):
            referencing = [
                r
                for r in component_rows
                if any(str(c["source_episode_id"]) == str(src_ep.id) for c in r.clips)
            ]
            new_clips, new_task, new_subtasks, new_deleted, _ = _compute_source_preserved_state(
                src_ep, referencing, options
            )
            new_row = CuratedEpisode(
                id=uuid.uuid4(),
                dataset_id=dataset_id,
                sort_key=new_sort_keys[idx],
                version=1,
                structure_updated_version=1,
                clips_updated_version=1 if options.reset_trim else 0,
                task_updated_version=1 if options.reset_task else 0,
                subtasks_updated_version=1 if options.reset_subtasks else 0,
                deleted_updated_version=1 if options.reset_deleted else 0,
                frame_count=compute_total_frames(new_clips),
                task_text=new_task,
                clips=new_clips,
                subtasks=new_subtasks,
                is_deleted=new_deleted,
                updated_by=resolved_editor_id,
                updated_at=now_dt,
            )
            db.add(new_row)
            new_curated_rows.append(new_row)
        db.flush()

        after_rows = [_serialize_curated_row(row) for row in new_curated_rows]
        affected_ids = [str(row.id) for row in component_rows] + [str(row.id) for row in new_curated_rows]
        for row in new_curated_rows:
            updated_versions[str(row.id)] = int(row.version)

        action_label = _format_reset_action_label(options, len(new_curated_rows))
        history = _record_operation(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="reset_episodes",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            before_rows=before_rows,
            after_rows=after_rows,
        )
        emit_dataset_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="reset_episodes",
            action_label=action_label,
            affected_episode_ids=affected_ids,
            requires_window_sync=True,
            changed_fields=["structure", "clips", "task", "subtasks", "is_deleted"],
        )
        return EditMutationResult(
            dataset_id=dataset_id,
            action_label=action_label,
            affected_episode_ids=affected_ids,
            selected_episode_id=str(new_curated_rows[0].id),
            history=history,
            updated_versions=updated_versions,
        )


def preview_reset_dataset(
    dataset_id: str,
    options: ResetOptions,
    session: Session | None = None,
) -> ResetDatasetPreviewResponse:
    """Compute impact metrics for a dataset-wide reset before execution."""
    options.validate()
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        source_rows = _load_dataset_sources(db, dataset_id)
        sources_by_id = {str(ep.id): ep for ep in source_rows}
        curated_rows = _load_curated_rows(db, dataset_id, for_update=False)
        history_count = int(
            db.scalar(
                select(func.count())
                .select_from(EditOperation)
                .where(EditOperation.dataset_id == dataset_id)
            )
            or 0
        )

        _, split_or_merged_count = _is_structure_modified(curated_rows, source_rows)
        trimmed_count = sum(1 for row in curated_rows if _is_row_trimmed(row, sources_by_id))
        modified_task_count = sum(
            1
            for row in curated_rows
            if str(row.task_text) != _build_unique_source_task_summary(row.clips, sources_by_id)
        )
        subtask_count = sum(
            1 for row in curated_rows if bool(normalize_subtasks_unchecked(row.subtasks))
        )
        deleted_count = sum(1 for row in curated_rows if bool(row.is_deleted))

        auto_cleared = 0
        if options.reset_structure:
            rows_by_source: dict[str, list[CuratedEpisode]] = {}
            for row in curated_rows:
                for clip in row.clips:
                    rows_by_source.setdefault(str(clip["source_episode_id"]), []).append(row)
            for src_ep in source_rows:
                *_, cleared = _compute_source_preserved_state(
                    src_ep, rows_by_source.get(str(src_ep.id), []), options
                )
                if cleared:
                    auto_cleared += 1
            affected_count = len(source_rows)
            resulting_count = len(source_rows)
        else:
            changed_count = 0
            for row in curated_rows:
                *_, cleared, changed = _compute_in_place_row_state(row, sources_by_id, options)
                if changed:
                    changed_count += 1
                if cleared:
                    auto_cleared += 1
            affected_count = changed_count
            resulting_count = len(curated_rows)

        return ResetDatasetPreviewResponse(
            dataset_id=dataset_id,
            total_curated_episodes=len(curated_rows),
            total_source_episodes=len(source_rows),
            affected_episode_count=affected_count,
            resulting_episode_count=resulting_count,
            split_or_merged_episode_count=split_or_merged_count,
            trimmed_episode_count=trimmed_count,
            modified_task_count=modified_task_count,
            subtask_episode_count=subtask_count,
            deleted_episode_count=deleted_count,
            auto_cleared_subtasks_count=auto_cleared,
            history_operations_count=history_count,
        )


def reset_dataset(
    dataset_id: str,
    options: ResetOptions,
    actor_id: str | None = None,
    editor_user_id: uuid.UUID | None = None,
    session: Session | None = None,
) -> ResetDatasetResult:
    """Force-reset an entire dataset back toward import state and clear all edit history."""
    options.validate()
    actor = normalize_actor_id(actor_id)
    resolved_editor_id = _resolve_editor_user_id(actor, editor_user_id)
    now_dt = datetime.now(UTC)

    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        _acquire_dataset_reset_lock(db, dataset_id)
        source_rows = _load_dataset_sources(db, dataset_id)
        sources_by_id = {str(ep.id): ep for ep in source_rows}
        curated_rows = _load_curated_rows(db, dataset_id, for_update=True)

        # Always clear all edit_operations for this dataset on dataset-wide reset (non-undoable).
        cleared_history = int(
            db.execute(
                delete(EditOperation).where(EditOperation.dataset_id == dataset_id)
            ).rowcount
            or 0
        )

        if options.reset_structure:
            max_existing_ver = max((int(r.version) for r in curated_rows), default=0)
            next_ver = max_existing_ver + 1
            rows_by_source: dict[str, list[CuratedEpisode]] = {}
            for row in curated_rows:
                for clip in row.clips:
                    rows_by_source.setdefault(str(clip["source_episode_id"]), []).append(row)

            db.execute(delete(CuratedEpisode).where(CuratedEpisode.dataset_id == dataset_id))
            db.flush()

            initial_keys = generate_initial_keys(len(source_rows))
            for idx, src_ep in enumerate(source_rows):
                new_clips, new_task, new_subtasks, new_deleted, _ = _compute_source_preserved_state(
                    src_ep, rows_by_source.get(str(src_ep.id), []), options
                )
                db.add(
                    CuratedEpisode(
                        id=uuid.uuid4(),
                        dataset_id=dataset_id,
                        sort_key=initial_keys[idx],
                        version=next_ver,
                        structure_updated_version=next_ver,
                        clips_updated_version=next_ver if options.reset_trim else 0,
                        task_updated_version=next_ver if options.reset_task else 0,
                        subtasks_updated_version=next_ver if options.reset_subtasks else 0,
                        deleted_updated_version=next_ver if options.reset_deleted else 0,
                        frame_count=compute_total_frames(new_clips),
                        task_text=new_task,
                        clips=new_clips,
                        subtasks=new_subtasks,
                        is_deleted=new_deleted,
                        updated_by=resolved_editor_id,
                        updated_at=now_dt,
                    )
                )
            db.flush()
            affected_count = len(source_rows)
            resulting_count = len(source_rows)
        else:
            changed_count = 0
            for row in curated_rows:
                new_clips, new_task, new_subtasks, new_deleted, _cleared, changed = (
                    _compute_in_place_row_state(row, sources_by_id, options)
                )
                if not changed:
                    continue
                next_ver = int(row.version) + 1
                if new_clips != _normalize_clips(row.clips):
                    row.clips = new_clips
                    row.frame_count = compute_total_frames(new_clips)
                    row.clips_updated_version = next_ver
                if new_task != str(row.task_text):
                    row.task_text = new_task
                    row.task_updated_version = next_ver
                if new_subtasks != normalize_subtasks_unchecked(row.subtasks):
                    row.subtasks = new_subtasks
                    row.subtasks_updated_version = next_ver
                if new_deleted != bool(row.is_deleted):
                    row.is_deleted = new_deleted
                    row.deleted_updated_version = next_ver
                row.version = next_ver
                row.updated_by = resolved_editor_id
                row.updated_at = now_dt
                changed_count += 1
            db.flush()
            affected_count = changed_count
            resulting_count = len(curated_rows)

        action_label = _format_reset_action_label(options, affected_count)
        emit_dataset_event_in_tx(
            db,
            dataset_id=dataset_id,
            actor_id=actor,
            op_type="reset_dataset",
            action_label=action_label,
            affected_episode_ids=[],
            requires_window_sync=True,
            changed_fields=[
                name
                for name, enabled in (
                    ("structure", options.reset_structure),
                    ("clips", options.reset_trim),
                    ("task", options.reset_task),
                    ("subtasks", options.reset_subtasks),
                    ("is_deleted", options.reset_deleted),
                )
                if enabled
            ],
        )
        return ResetDatasetResult(
            dataset_id=dataset_id,
            action_label=action_label,
            affected_episode_count=affected_count,
            resulting_episode_count=resulting_count,
            cleared_history_operations=cleared_history,
            history=EditHistoryState(),
        )
