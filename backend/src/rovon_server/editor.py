"""Non-destructive clip-array curation engine with O(1) fractional ordering and per-actor differential Undo/Redo."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from copy import deepcopy
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, EditOperation, Episode, session_scope
from .models import EditHistoryState, EditMutationResult, EpisodeStatusResult
from .order_key import key_between
from .presence import assert_episodes_not_locked_by_other, transfer_actor_lock_to_episode
from .realtime import emit_dataset_event_in_tx

MAX_HISTORY_GENERATIONS = 30
MIN_CLIP_FRAMES = 1
DEFAULT_ACTOR_ID = "default"
MAX_ACTOR_ID_LENGTH = 128
MAX_SORT_KEY_INSERT_RETRIES = 5
OP_STATUS_APPLIED = "applied"
OP_STATUS_UNDONE = "undone"


class EditNotFoundError(LookupError):
    """Raised when the target dataset or curated episode does not exist."""


class EditValidationError(ValueError):
    """Raised when a curation operation violates frame bounds or clip invariants."""


class EditConflictError(RuntimeError):
    """Raised when an operation or Undo/Redo conflicts with another edit."""


def normalize_actor_id(actor_id: str | None) -> str:
    """Normalize an optional client actor identifier into a bounded non-empty string."""
    if actor_id is None:
        return DEFAULT_ACTOR_ID
    cleaned = actor_id.strip()
    if not cleaned:
        return DEFAULT_ACTOR_ID
    return cleaned[:MAX_ACTOR_ID_LENGTH]


def _resolve_editor_user_id(
    actor_id: str,
    explicit_user_id: uuid.UUID | None,
) -> uuid.UUID | None:
    if explicit_user_id is not None:
        return explicit_user_id
    prefix = actor_id.split(":", 1)[0].strip()
    if not prefix:
        return None
    try:
        return uuid.UUID(prefix)
    except ValueError:
        return None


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


def _normalize_clips(clips: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    """Return canonical clip dictionaries for deterministic equality checks and JSONB diffs."""
    return [
        {
            "source_episode_id": str(clip["source_episode_id"]),
            "start_frame": int(clip["start_frame"]),
            "end_frame": int(clip["end_frame"]),
        }
        for clip in clips
    ]


def _serialize_curated_row(row: CuratedEpisode) -> dict[str, Any]:
    """Serialize one curated episode row into a canonical JSONB-safe diff payload."""
    return {
        "id": str(row.id),
        "sort_key": str(row.sort_key),
        "task_text": str(row.task_text),
        "clips": _normalize_clips(row.clips),
        "is_deleted": bool(row.is_deleted),
    }


def _normalize_serialized_row(row: dict[str, Any]) -> dict[str, Any]:
    """Normalize a serialized diff row dict before exact conflict comparison."""
    return {
        "id": str(row["id"]),
        "sort_key": str(row["sort_key"]),
        "task_text": str(row["task_text"]),
        "clips": _normalize_clips(row["clips"]),
        "is_deleted": bool(row["is_deleted"]),
    }


def compute_episode_ordinal_index(db: Session, dataset_id: str, sort_key: str) -> int:
    """Return the 0-based ordinal position of ``sort_key`` within ``dataset_id`` via index count."""
    count = db.scalar(
        select(func.count())
        .select_from(CuratedEpisode)
        .where(CuratedEpisode.dataset_id == dataset_id, CuratedEpisode.sort_key < sort_key)
    )
    return int(count or 0)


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


def _get_curated_episode_for_update(db: Session, episode_id: str) -> CuratedEpisode:
    """Fetch and row-lock a ``CuratedEpisode`` by UUID string or raise ``EditNotFoundError``."""
    parsed_id = parse_curated_id(episode_id)
    row = db.scalar(
        select(CuratedEpisode).where(CuratedEpisode.id == parsed_id).with_for_update()
    )
    if row is None:
        raise EditNotFoundError(f"Episode '{episode_id}' not found")
    return row


def _assert_expected_version(ce: CuratedEpisode, expected_version: int | None) -> None:
    """Verify optimistic locking version matches when provided by the caller."""
    if expected_version is not None and int(ce.version) != int(expected_version):
        raise EditConflictError(
            f"Episode '{ce.id}' was modified by another editor "
            f"(expected version {expected_version}, current version {ce.version})."
        )


def _insert_episode_after(
    db: Session,
    *,
    dataset_id: str,
    anchor_sort_key: str,
    task_text: str,
    clips: list[dict[str, Any]],
    is_deleted: bool,
    updated_at: datetime,
    updated_by: uuid.UUID | None = None,
) -> CuratedEpisode:
    """Insert a new curated episode right after ``anchor_sort_key`` with O(1) retry on collision."""
    frame_count = compute_total_frames(clips)
    for _ in range(MAX_SORT_KEY_INSERT_RETRIES):
        next_sort_key = db.scalar(
            select(CuratedEpisode.sort_key)
            .where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.sort_key > anchor_sort_key,
            )
            .order_by(CuratedEpisode.sort_key.asc())
            .limit(1)
        )
        new_sort_key = key_between(anchor_sort_key, next_sort_key)
        new_ep = CuratedEpisode(
            id=uuid.uuid4(),
            dataset_id=dataset_id,
            sort_key=new_sort_key,
            version=1,
            frame_count=frame_count,
            task_text=task_text,
            clips=clips,
            is_deleted=is_deleted,
            updated_by=updated_by,
            updated_at=updated_at,
        )
        try:
            with db.begin_nested():
                db.add(new_ep)
                db.flush()
            return new_ep
        except IntegrityError:
            db.expunge(new_ep)

    raise EditConflictError(
        "Failed to allocate a unique episode order key due to concurrent splits; please retry."
    )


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
