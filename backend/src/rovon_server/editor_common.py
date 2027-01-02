"""Shared constants, exceptions, clip utilities, and row-locking helpers for curation."""

from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from datetime import datetime
from typing import Any, Literal

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .database import CuratedEpisode
from .models import EditConflictReason
from .order_key import key_between
from .subtasks import normalize_subtasks_unchecked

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

    def __init__(
        self,
        message: str,
        *,
        reason: EditConflictReason = "field_conflict",
    ) -> None:
        super().__init__(message)
        self.reason: EditConflictReason = reason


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


def parse_unique_curated_ids(
    episode_ids: Sequence[str],
    *,
    duplicate_message: str,
) -> list[uuid.UUID]:
    """Parse and deduplicate curated episode UUID strings while preserving order."""
    unique_ids: list[uuid.UUID] = []
    seen_uuids: set[uuid.UUID] = set()
    for raw_id in episode_ids:
        parsed = parse_curated_id(raw_id)
        if parsed in seen_uuids:
            raise EditValidationError(duplicate_message)
        seen_uuids.add(parsed)
        unique_ids.append(parsed)
    return unique_ids


def normalize_expected_versions(
    expected_versions: Mapping[str, int] | None,
) -> dict[str, int] | None:
    """Validate and canonicalize an episode-ID-to-version mapping."""
    if expected_versions is None:
        return None
    normalized: dict[str, int] = {}
    for raw_key, ver in expected_versions.items():
        if int(ver) < 1:
            raise EditValidationError("Expected version must be >= 1.")
        normalized[str(parse_curated_id(raw_key))] = int(ver)
    return normalized


def require_expected_versions(
    episode_uuids: Sequence[uuid.UUID],
    expected_versions: Mapping[str, int] | None,
) -> dict[uuid.UUID, int]:
    """Require a valid expected version >= 1 for every target curated episode ID."""
    normalized = normalize_expected_versions(expected_versions)
    if normalized is None:
        raise EditValidationError("expected_versions is required for every target episode.")
    resolved: dict[uuid.UUID, int] = {}
    for ep_uuid in episode_uuids:
        ver = normalized.get(str(ep_uuid))
        if ver is None:
            raise EditValidationError(
                f"Expected version is required for episode '{ep_uuid}'."
            )
        resolved[ep_uuid] = ver
    return resolved


OpConcurrencyScope = Literal["task", "clips", "subtasks", "deleted", "structure"]


def resolve_optimistic_concurrency(
    ce: CuratedEpisode,
    expected_version: int,
    op_scope: OpConcurrencyScope,
) -> bool:
    """Validate optimistic lock and return True when a safe 3-way auto-merge can proceed.

    Only independent ``task`` and ``clips`` updates on a live, structurally unchanged episode
    may auto-merge. Any overlap with deletion/restoration or Split/Merge/Unmerge raises a
    typed ``EditConflictError`` with a specific conflict reason.
    """
    if int(expected_version) < 1:
        raise EditValidationError("Expected version must be >= 1.")

    current_version = int(ce.version)
    if int(expected_version) == current_version:
        return False

    if int(expected_version) > current_version:
        raise EditConflictError(
            f"Episode '{ce.id}' version mismatch "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="field_conflict",
        )

    if int(ce.structure_updated_version) > int(expected_version):
        raise EditConflictError(
            f"Episode '{ce.id}' was split or merged by another editor "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="structure_changed",
        )

    if int(ce.deleted_updated_version) > int(expected_version):
        raise EditConflictError(
            f"Episode '{ce.id}' was deleted or restored by another editor "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="deleted",
        )

    if op_scope == "structure":
        raise EditConflictError(
            f"Episode '{ce.id}' was modified by another editor before structural change "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="structure_changed",
        )

    if op_scope == "deleted":
        raise EditConflictError(
            f"Episode '{ce.id}' was modified by another editor before status change "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="deleted",
        )

    if op_scope == "task" and int(ce.task_updated_version) > int(expected_version):
        raise EditConflictError(
            f"Episode '{ce.id}' task was modified by another editor "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="field_conflict",
        )

    if op_scope == "clips" and (
        int(ce.clips_updated_version) > int(expected_version)
        or int(ce.subtasks_updated_version) > int(expected_version)
    ):
        raise EditConflictError(
            f"Episode '{ce.id}' clips or subtasks were modified by another editor "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="field_conflict",
        )

    if op_scope == "subtasks" and (
        int(ce.subtasks_updated_version) > int(expected_version)
        or int(ce.clips_updated_version) > int(expected_version)
    ):
        raise EditConflictError(
            f"Episode '{ce.id}' subtasks or clips were modified by another editor "
            f"(expected version {expected_version}, current version {current_version}).",
            reason="field_conflict",
        )

    return True


def _lock_dataset_episodes(
    db: Session,
    dataset_id: str,
    episode_uuids: Sequence[uuid.UUID],
) -> dict[uuid.UUID, CuratedEpisode]:
    """Lock target ``CuratedEpisode`` rows in deterministic UUID order to prevent deadlocks."""
    rows = list(
        db.scalars(
            select(CuratedEpisode)
            .where(
                CuratedEpisode.dataset_id == dataset_id,
                CuratedEpisode.id.in_(episode_uuids),
            )
            .order_by(CuratedEpisode.id.asc())
            .with_for_update()
        ).all()
    )
    rows_by_id = {row.id: row for row in rows}
    if len(rows_by_id) != len(episode_uuids):
        raise EditNotFoundError("One or more episodes were not found in this dataset.")
    return rows_by_id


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
        "subtasks": normalize_subtasks_unchecked(getattr(row, "subtasks", None)),
        "is_deleted": bool(row.is_deleted),
        "structure_updated_version": int(row.structure_updated_version),
    }


def _normalize_serialized_row(row: dict[str, Any]) -> dict[str, Any]:
    """Normalize a serialized diff row dict before exact conflict comparison."""
    return {
        "id": str(row["id"]),
        "sort_key": str(row["sort_key"]),
        "task_text": str(row["task_text"]),
        "clips": _normalize_clips(row["clips"]),
        "subtasks": normalize_subtasks_unchecked(row.get("subtasks")),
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


def _acquire_dataset_edit_lock(db: Session, dataset_id: str) -> None:
    """Shared lock allowing concurrent edits/undo/redo while blocking ``reset_dataset``."""
    db.execute(
        select(
            func.pg_advisory_xact_lock_shared(
                func.hashtext("rovon_ds_reset"),
                func.hashtext(dataset_id),
            )
        )
    )


def _acquire_dataset_reset_lock(db: Session, dataset_id: str) -> None:
    """Exclusive lock serializing ``reset_dataset`` against all concurrent edits and undo/redo."""
    db.execute(
        select(
            func.pg_advisory_xact_lock(
                func.hashtext("rovon_ds_reset"),
                func.hashtext(dataset_id),
            )
        )
    )


def _acquire_actor_history_lock(db: Session, dataset_id: str, actor_id: str) -> None:
    """Serialize history mutations for the same ``(dataset_id, actor_id)`` pair only."""
    db.execute(
        select(func.pg_advisory_xact_lock(func.hashtext(dataset_id), func.hashtext(actor_id)))
    )


def _get_curated_episode_for_update(
    db: Session,
    episode_id: str,
    *,
    actor_id: str | None = None,
) -> CuratedEpisode:
    """Fetch and row-lock a ``CuratedEpisode`` using canonical lock ordering.

    Why read ``dataset_id`` unlocked first: acquiring the dataset shared lock and actor
    history advisory lock BEFORE row-locking ``CuratedEpisode`` prevents AB-BA deadlocks
    with Undo/Redo and ``reset_dataset``.
    """
    parsed_id = parse_curated_id(episode_id)
    if actor_id is not None:
        dataset_id = db.scalar(
            select(CuratedEpisode.dataset_id).where(CuratedEpisode.id == parsed_id)
        )
        if dataset_id is None:
            raise EditNotFoundError(f"Episode '{episode_id}' not found")
        _acquire_dataset_edit_lock(db, str(dataset_id))
        _acquire_actor_history_lock(db, str(dataset_id), normalize_actor_id(actor_id))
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
    subtasks: list[dict[str, Any]] | None = None,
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
            subtasks=list(subtasks) if subtasks else [],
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
