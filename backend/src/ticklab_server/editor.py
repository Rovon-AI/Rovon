"""Non-destructive clip-array curation engine and bounded Undo/Redo history."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from copy import deepcopy
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, EditHistory, Episode, session_scope
from .models import EditHistoryState, EditMutationResult, EpisodeStatusResult

MAX_HISTORY_GENERATIONS = 30
INITIAL_ACTION_LABEL = "Initial"
MIN_CLIP_FRAMES = 1


class EditNotFoundError(LookupError):
    """Raised when the target dataset or curated episode does not exist."""


class EditValidationError(ValueError):
    """Raised when a curation operation violates frame bounds or clip invariants."""


def compute_total_frames(clips: Sequence[dict[str, Any]]) -> int:
    """Return total logical frames across inclusive closed-interval ``[start_frame, end_frame]`` clips."""
    return sum(int(clip["end_frame"]) - int(clip["start_frame"]) + 1 for clip in clips)


def slice_clips(
    clips: Sequence[dict[str, Any]],
    range_start: int,
    range_end: int,
) -> list[dict[str, Any]]:
    """Slice an ordered clip array to the inclusive logical frame range ``[range_start, range_end]``.

    Why closed intervals: storing inclusive ``[start_frame, end_frame]`` avoids off-by-one drift
    between Trim UI bounds, Split boundaries, Parquet row slicing, and PyAV frame extraction.
    """
    total_frames = compute_total_frames(clips)
    if total_frames < MIN_CLIP_FRAMES:
        raise EditValidationError("Episode contains zero frames.")
    if range_start < 0 or range_end < range_start or range_end >= total_frames:
        raise EditValidationError(
            f"Requested frame range [{range_start}, {range_end}] is outside [0, {total_frames - 1}]."
        )

    sliced: list[dict[str, Any]] = []
    global_cursor = 0
    for clip in clips:
        src_start = int(clip["start_frame"])
        src_end = int(clip["end_frame"])
        clip_len = src_end - src_start + 1
        clip_global_start = global_cursor
        clip_global_end = global_cursor + clip_len - 1
        global_cursor += clip_len

        overlap_start = max(clip_global_start, range_start)
        overlap_end = min(clip_global_end, range_end)
        if overlap_start <= overlap_end:
            local_start = src_start + (overlap_start - clip_global_start)
            local_end = src_start + (overlap_end - clip_global_start)
            sliced.append(
                {
                    "source_episode_id": str(clip["source_episode_id"]),
                    "start_frame": local_start,
                    "end_frame": local_end,
                }
            )

    if not sliced:
        raise EditValidationError("Trimmed or split result must keep at least 1 frame.")
    return sliced


def parse_curated_id(raw_id: str) -> uuid.UUID:
    """Parse a curated episode UUID string, raising ``EditNotFoundError`` when malformed."""
    try:
        return uuid.UUID(raw_id)
    except (ValueError, AttributeError) as exc:
        raise EditNotFoundError(f"Episode '{raw_id}' not found") from exc


def serialize_curated_snapshot(rows: Sequence[CuratedEpisode]) -> list[dict[str, Any]]:
    """Serialize all curated episodes of a dataset into a JSONB-safe history snapshot."""
    ordered = sorted(rows, key=lambda r: int(r.display_order))
    return [
        {
            "id": str(row.id),
            "display_order": int(row.display_order),
            "task_text": str(row.task_text),
            "clips": deepcopy(row.clips),
            "is_deleted": bool(row.is_deleted),
            "updated_at": row.updated_at.isoformat(),
        }
        for row in ordered
    ]


def _load_dataset_curated_rows(db: Session, dataset_id: str) -> list[CuratedEpisode]:
    """Fetch all curated episodes for ``dataset_id`` ordered by ``display_order``."""
    return list(
        db.scalars(
            select(CuratedEpisode)
            .where(CuratedEpisode.dataset_id == dataset_id)
            .order_by(CuratedEpisode.display_order.asc())
        ).all()
    )


def _load_history_rows(db: Session, dataset_id: str) -> list[EditHistory]:
    """Fetch all history snapshots for ``dataset_id`` ordered chronologically."""
    return list(
        db.scalars(
            select(EditHistory)
            .where(EditHistory.dataset_id == dataset_id)
            .order_by(EditHistory.step_index.asc())
        ).all()
    )


def _build_history_state_from_rows(rows: Sequence[EditHistory]) -> EditHistoryState:
    """Compute Undo/Redo state flags and descriptive labels from ordered history rows."""
    if not rows:
        return EditHistoryState()

    current_pos = next((idx for idx, row in enumerate(rows) if row.is_current), len(rows) - 1)
    current_row = rows[current_pos]
    undo_row = rows[current_pos - 1] if current_pos > 0 else None
    redo_row = rows[current_pos + 1] if current_pos + 1 < len(rows) else None

    return EditHistoryState(
        can_undo=undo_row is not None,
        can_redo=redo_row is not None,
        current_step=int(current_row.step_index),
        total_steps=len(rows),
        current_action_label=str(current_row.action_label),
        undo_label=str(current_row.action_label) if undo_row is not None else None,
        redo_label=str(redo_row.action_label) if redo_row is not None else None,
    )


def get_history_state(dataset_id: str, session: Session | None = None) -> EditHistoryState:
    """Return current Undo/Redo capability and step metadata for ``dataset_id``."""
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")
        rows = _load_history_rows(db, dataset_id)
        return _build_history_state_from_rows(rows)


def ensure_baseline_history(db: Session, dataset_id: str) -> EditHistory:
    """Ensure ``step_index = 0`` baseline snapshot exists before applying the first edit.

    Why: if a dataset was migrated or scanned without an explicit baseline row, recording
    the pre-edit state as step 0 guarantees that the very first edit can always be undone.
    """
    existing = _load_history_rows(db, dataset_id)
    if existing:
        current = next((r for r in existing if r.is_current), existing[-1])
        if not current.is_current:
            current.is_current = True
            db.flush()
        return current

    curated_rows = _load_dataset_curated_rows(db, dataset_id)
    baseline = EditHistory(
        dataset_id=dataset_id,
        step_index=0,
        action_label=INITIAL_ACTION_LABEL,
        snapshot=serialize_curated_snapshot(curated_rows),
        is_current=True,
        created_at=datetime.now(UTC),
    )
    db.add(baseline)
    db.flush()
    return baseline


def _record_history_step(db: Session, dataset_id: str, action_label: str) -> EditHistoryState:
    """Append a new snapshot after the active step, prune redo tail, and enforce history cap."""
    rows = _load_history_rows(db, dataset_id)
    current = next((r for r in rows if r.is_current), rows[-1])
    current_step = int(current.step_index)

    # Any redo branch after the active step becomes invalid once a new edit diverges.
    stale_redo_ids = [r.id for r in rows if int(r.step_index) > current_step]
    if stale_redo_ids:
        db.execute(delete(EditHistory).where(EditHistory.id.in_(stale_redo_ids)))

    current.is_current = False
    curated_rows = _load_dataset_curated_rows(db, dataset_id)
    next_entry = EditHistory(
        dataset_id=dataset_id,
        step_index=current_step + 1,
        action_label=action_label,
        snapshot=serialize_curated_snapshot(curated_rows),
        is_current=True,
        created_at=datetime.now(UTC),
    )
    db.add(next_entry)
    db.flush()

    updated_rows = _load_history_rows(db, dataset_id)
    if len(updated_rows) > MAX_HISTORY_GENERATIONS:
        overflow = len(updated_rows) - MAX_HISTORY_GENERATIONS
        prune_ids = [r.id for r in updated_rows[:overflow] if not r.is_current]
        if prune_ids:
            db.execute(delete(EditHistory).where(EditHistory.id.in_(prune_ids)))
            db.flush()
            updated_rows = _load_history_rows(db, dataset_id)

    return _build_history_state_from_rows(updated_rows)


def _renumber_display_order(db: Session, dataset_id: str) -> list[CuratedEpisode]:
    """Compact ``display_order`` into contiguous ``0, 1, 2, ...`` values."""
    rows = _load_dataset_curated_rows(db, dataset_id)
    for idx, row in enumerate(rows):
        row.display_order = idx
    db.flush()
    return rows


def _get_curated_episode_or_raise(db: Session, episode_id: str) -> CuratedEpisode:
    """Fetch a ``CuratedEpisode`` by UUID string or raise ``EditNotFoundError``."""
    parsed_id = parse_curated_id(episode_id)
    row = db.get(CuratedEpisode, parsed_id)
    if row is None:
        raise EditNotFoundError(f"Episode '{episode_id}' not found")
    return row


def _restore_from_snapshot(
    db: Session,
    dataset_id: str,
    snapshot: list[dict[str, Any]],
) -> list[str]:
    """Replace a dataset's ``curated_episodes`` rows from a serialized history snapshot."""
    db.execute(delete(CuratedEpisode).where(CuratedEpisode.dataset_id == dataset_id))
    db.flush()

    restored_ids: list[str] = []
    for idx, item in enumerate(sorted(snapshot, key=lambda entry: int(entry["display_order"]))):
        ep_uuid = uuid.UUID(str(item["id"]))
        raw_updated = item.get("updated_at")
        updated_at = datetime.fromisoformat(str(raw_updated)) if raw_updated else datetime.now(UTC)
        db.add(
            CuratedEpisode(
                id=ep_uuid,
                dataset_id=dataset_id,
                display_order=idx,
                task_text=str(item["task_text"]),
                clips=deepcopy(list(item["clips"])),
                is_deleted=bool(item.get("is_deleted", False)),
                updated_at=updated_at,
            )
        )
        restored_ids.append(str(ep_uuid))
    db.flush()
    return restored_ids


def trim_episode(
    episode_id: str,
    start_frame: int,
    end_frame: int,
    session: Session | None = None,
) -> EditMutationResult:
    """Trim a curated episode to inclusive logical frame bounds ``[start_frame, end_frame]``."""
    with session_scope(session) as db:
        ce = _get_curated_episode_or_raise(db, episode_id)
        ensure_baseline_history(db, ce.dataset_id)

        new_clips = slice_clips(ce.clips, start_frame, end_frame)
        ce.clips = new_clips
        ce.updated_at = datetime.now(UTC)
        db.flush()

        action_label = f"Trim [{start_frame}..{end_frame}]"
        history = _record_history_step(db, ce.dataset_id, action_label)
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id)],
            selected_episode_id=str(ce.id),
            history=history,
        )


def reset_episode_trim(
    episode_id: str,
    session: Session | None = None,
) -> EditMutationResult:
    """Restore every clip inside a curated episode to its full source episode length."""
    with session_scope(session) as db:
        ce = _get_curated_episode_or_raise(db, episode_id)
        ensure_baseline_history(db, ce.dataset_id)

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
        ce.updated_at = datetime.now(UTC)
        db.flush()

        action_label = "Reset Trim"
        history = _record_history_step(db, ce.dataset_id, action_label)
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
    session: Session | None = None,
) -> EditMutationResult:
    """Update the editable task instruction text on a curated episode."""
    cleaned = task_text.strip()
    if not cleaned:
        raise EditValidationError("Task description cannot be empty.")

    with session_scope(session) as db:
        ce = _get_curated_episode_or_raise(db, episode_id)
        ensure_baseline_history(db, ce.dataset_id)

        ce.task_text = cleaned
        ce.updated_at = datetime.now(UTC)
        db.flush()

        action_label = "Edit Task"
        history = _record_history_step(db, ce.dataset_id, action_label)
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
    session: Session | None = None,
) -> EditMutationResult:
    """Split a curated episode into ``[0, split_at_frame - 1]`` and ``[split_at_frame, end]``."""
    with session_scope(session) as db:
        ce = _get_curated_episode_or_raise(db, episode_id)
        total_frames = compute_total_frames(ce.clips)
        if split_at_frame < 1 or split_at_frame >= total_frames:
            raise EditValidationError(
                f"split_at_frame must be within [1, {total_frames - 1}], got {split_at_frame}."
            )

        ensure_baseline_history(db, ce.dataset_id)

        first_clips = slice_clips(ce.clips, 0, split_at_frame - 1)
        second_clips = slice_clips(ce.clips, split_at_frame, total_frames - 1)
        now_dt = datetime.now(UTC)

        # Shift following episodes down before inserting the second split segment right after ce.
        dataset_rows = _load_dataset_curated_rows(db, ce.dataset_id)
        insert_order = int(ce.display_order) + 1
        for row in dataset_rows:
            if int(row.display_order) >= insert_order:
                row.display_order = int(row.display_order) + 1

        ce.clips = first_clips
        ce.updated_at = now_dt

        second_ep = CuratedEpisode(
            id=uuid.uuid4(),
            dataset_id=ce.dataset_id,
            display_order=insert_order,
            task_text=ce.task_text,
            clips=second_clips,
            is_deleted=ce.is_deleted,
            updated_at=now_dt,
        )
        db.add(second_ep)
        db.flush()
        _renumber_display_order(db, ce.dataset_id)

        action_label = f"Split at #{split_at_frame}"
        history = _record_history_step(db, ce.dataset_id, action_label)
        # Focus the newly created second half so curators can immediately seek the next cut.
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id), str(second_ep.id)],
            selected_episode_id=str(second_ep.id),
            history=history,
        )


def merge_episodes(
    dataset_id: str,
    episode_ids: Sequence[str],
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

    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        rows = list(
            db.scalars(
                select(CuratedEpisode).where(
                    CuratedEpisode.dataset_id == dataset_id,
                    CuratedEpisode.id.in_(unique_check),
                )
            ).all()
        )
        rows_by_id = {row.id: row for row in rows}
        if len(rows_by_id) != len(unique_check):
            raise EditNotFoundError("One or more episodes were not found in this dataset.")

        ensure_baseline_history(db, dataset_id)

        ordered_targets = [rows_by_id[ep_uuid] for ep_uuid in unique_check]
        primary = ordered_targets[0]
        merged_clips: list[dict[str, Any]] = []
        for target in ordered_targets:
            merged_clips.extend(deepcopy(list(target.clips)))

        primary.clips = merged_clips
        primary.is_deleted = False
        primary.updated_at = datetime.now(UTC)

        remove_ids = [target.id for target in ordered_targets[1:]]
        db.execute(delete(CuratedEpisode).where(CuratedEpisode.id.in_(remove_ids)))
        db.flush()
        _renumber_display_order(db, dataset_id)

        action_label = f"Merge {len(ordered_targets)} Episodes"
        history = _record_history_step(db, dataset_id, action_label)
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
    session: Session | None = None,
) -> EditMutationResult:
    """Reorder clips inside a multi-clip curated episode according to ``clip_indices``."""
    with session_scope(session) as db:
        ce = _get_curated_episode_or_raise(db, episode_id)
        clip_count = len(ce.clips)
        if clip_count < 2:
            raise EditValidationError("Episode must contain at least 2 clips to reorder.")
        if sorted(clip_indices) != list(range(clip_count)):
            raise EditValidationError(
                f"clip_indices must be a permutation of [0..{clip_count - 1}]."
            )

        ensure_baseline_history(db, ce.dataset_id)

        ce.clips = [deepcopy(ce.clips[idx]) for idx in clip_indices]
        ce.updated_at = datetime.now(UTC)
        db.flush()

        action_label = "Reorder Clips"
        history = _record_history_step(db, ce.dataset_id, action_label)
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
    session: Session | None = None,
) -> EditMutationResult:
    """Extract one clip from a merged episode into an independent curated episode."""
    with session_scope(session) as db:
        ce = _get_curated_episode_or_raise(db, episode_id)
        clip_count = len(ce.clips)
        if clip_count < 2:
            raise EditValidationError("Episode must contain at least 2 clips to unmerge.")
        if clip_index < 0 or clip_index >= clip_count:
            raise EditValidationError(f"clip_index {clip_index} is out of bounds.")

        ensure_baseline_history(db, ce.dataset_id)

        clips_copy = deepcopy(list(ce.clips))
        extracted_clip = clips_copy.pop(clip_index)
        now_dt = datetime.now(UTC)

        dataset_rows = _load_dataset_curated_rows(db, ce.dataset_id)
        insert_order = int(ce.display_order) + 1
        for row in dataset_rows:
            if int(row.display_order) >= insert_order:
                row.display_order = int(row.display_order) + 1

        ce.clips = clips_copy
        ce.updated_at = now_dt

        new_ep = CuratedEpisode(
            id=uuid.uuid4(),
            dataset_id=ce.dataset_id,
            display_order=insert_order,
            task_text=ce.task_text,
            clips=[extracted_clip],
            is_deleted=ce.is_deleted,
            updated_at=now_dt,
        )
        db.add(new_ep)
        db.flush()
        _renumber_display_order(db, ce.dataset_id)

        action_label = "Unmerge Clip"
        history = _record_history_step(db, ce.dataset_id, action_label)
        return EditMutationResult(
            dataset_id=ce.dataset_id,
            action_label=action_label,
            affected_episode_ids=[str(ce.id), str(new_ep.id)],
            selected_episode_id=str(ce.id),
            history=history,
        )


def set_curated_episode_deleted(
    episode_id: str,
    is_deleted: bool,
    session: Session | None = None,
) -> EpisodeStatusResult:
    """Toggle logical ``is_deleted`` on a curated episode and record Undo/Redo history."""
    with session_scope(session) as db:
        ce = _get_curated_episode_or_raise(db, episode_id)
        ensure_baseline_history(db, ce.dataset_id)

        ce.is_deleted = is_deleted
        ce.updated_at = datetime.now(UTC)
        db.flush()

        action_label = "Delete" if is_deleted else "Restore"
        history = _record_history_step(db, ce.dataset_id, action_label)
        return EpisodeStatusResult(
            id=str(ce.id),
            dataset_id=ce.dataset_id,
            episode_index=int(ce.display_order),
            is_deleted=bool(ce.is_deleted),
            history=history,
        )


def _step_history(
    dataset_id: str,
    direction: int,
    preferred_episode_id: str | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Move the active history pointer backward (``-1``) or forward (``+1``) and restore state."""
    with session_scope(session) as db:
        if db.get(Dataset, dataset_id) is None:
            raise EditNotFoundError(f"Dataset '{dataset_id}' not found")

        rows = _load_history_rows(db, dataset_id)
        if not rows:
            raise EditValidationError("No edit history available.")

        current_pos = next((idx for idx, row in enumerate(rows) if row.is_current), len(rows) - 1)
        target_pos = current_pos + direction
        if target_pos < 0 or target_pos >= len(rows):
            bound_msg = "undo" if direction < 0 else "redo"
            raise EditValidationError(f"Nothing to {bound_msg}.")

        rows[current_pos].is_current = False
        target_row = rows[target_pos]
        target_row.is_current = True
        restored_ids = _restore_from_snapshot(db, dataset_id, list(target_row.snapshot))
        db.flush()

        selected_id = (
            preferred_episode_id
            if preferred_episode_id and preferred_episode_id in restored_ids
            else (restored_ids[0] if restored_ids else None)
        )
        history = _build_history_state_from_rows(rows)
        verb = "Undo" if direction < 0 else "Redo"
        return EditMutationResult(
            dataset_id=dataset_id,
            action_label=f"{verb}: {target_row.action_label}",
            affected_episode_ids=restored_ids,
            selected_episode_id=selected_id,
            history=history,
        )


def undo_edit(
    dataset_id: str,
    preferred_episode_id: str | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Revert ``dataset_id`` to the previous curation snapshot."""
    return _step_history(
        dataset_id=dataset_id,
        direction=-1,
        preferred_episode_id=preferred_episode_id,
        session=session,
    )


def redo_edit(
    dataset_id: str,
    preferred_episode_id: str | None = None,
    session: Session | None = None,
) -> EditMutationResult:
    """Advance ``dataset_id`` to the next curation snapshot."""
    return _step_history(
        dataset_id=dataset_id,
        direction=1,
        preferred_episode_id=preferred_episode_id,
        session=session,
    )
