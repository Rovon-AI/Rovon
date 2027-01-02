"""Subtask segment validation, slicing, splitting, and merging utilities.

Subtasks are stored on ``curated_episodes.subtasks`` as an ordered JSONB list of
contiguous, non-overlapping half-open intervals ``[start_frame, end_frame)`` covering
``[0, total_frames)`` when non-empty. An empty list ``[]`` represents an unsegmented
episode (rendered in the UI as a single unlabeled span covering the full episode).
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

MAX_SUBTASK_ID_LENGTH = 64
MAX_SUBTASK_LABEL_LENGTH = 256
MAX_SUBTASK_COUNT = 500


def _coerce_raw_subtask(entry: Any) -> dict[str, Any]:
    if hasattr(entry, "model_dump"):
        return dict(entry.model_dump())
    if isinstance(entry, dict):
        return entry
    raise ValueError("Subtask entry must be an object with id, start_frame, end_frame, and label.")


def normalize_subtasks(
    raw_subtasks: Sequence[Any] | None,
    total_frames: int,
) -> list[dict[str, Any]]:
    """Validate and canonicalize a subtask list against ``[0, total_frames)``.

    Raises ``ValueError`` if any invariant is violated (gaps, overlaps, out-of-bounds
    frames, duplicate IDs, or non-covering range).
    """
    if not raw_subtasks:
        return []
    if total_frames < 1:
        raise ValueError("Cannot define subtasks on an episode with zero frames.")
    if len(raw_subtasks) > MAX_SUBTASK_COUNT:
        raise ValueError(f"Too many subtasks (maximum {MAX_SUBTASK_COUNT}).")

    normalized: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    expected_start = 0

    for idx, raw_entry in enumerate(raw_subtasks):
        entry = _coerce_raw_subtask(raw_entry)
        sub_id = str(entry.get("id", "")).strip()
        if not sub_id or len(sub_id) > MAX_SUBTASK_ID_LENGTH:
            raise ValueError(
                f"Subtask #{idx} id must be a non-empty string up to {MAX_SUBTASK_ID_LENGTH} chars."
            )
        if sub_id in seen_ids:
            raise ValueError(f"Duplicate subtask id '{sub_id}'.")
        seen_ids.add(sub_id)

        try:
            start_frame = int(entry["start_frame"])
            end_frame = int(entry["end_frame"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Subtask '{sub_id}' requires integer start_frame and end_frame.") from exc

        if start_frame != expected_start:
            raise ValueError(
                f"Subtasks must be contiguous starting at 0 without gaps or overlaps "
                f"(expected start_frame={expected_start}, got {start_frame} at '{sub_id}')."
            )
        if end_frame <= start_frame:
            raise ValueError(
                f"Subtask '{sub_id}' must have end_frame > start_frame "
                f"(got [{start_frame}, {end_frame}))."
            )
        if end_frame > total_frames:
            raise ValueError(
                f"Subtask '{sub_id}' end_frame ({end_frame}) exceeds episode length ({total_frames})."
            )

        label = str(entry.get("label", "")).strip()
        if len(label) > MAX_SUBTASK_LABEL_LENGTH:
            raise ValueError(
                f"Subtask '{sub_id}' label exceeds {MAX_SUBTASK_LABEL_LENGTH} characters."
            )

        normalized.append(
            {
                "id": sub_id,
                "start_frame": start_frame,
                "end_frame": end_frame,
                "label": label,
            }
        )
        expected_start = end_frame

    if expected_start != total_frames:
        raise ValueError(
            f"Subtasks must cover the full episode [0, {total_frames}) "
            f"(ended at {expected_start})."
        )

    return normalized


def normalize_subtasks_unchecked(raw_subtasks: Sequence[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """Canonicalize stored subtask dicts for equality comparisons and JSONB diffs."""
    if not raw_subtasks:
        return []
    return [
        {
            "id": str(entry["id"]),
            "start_frame": int(entry["start_frame"]),
            "end_frame": int(entry["end_frame"]),
            "label": str(entry.get("label", "")),
        }
        for entry in raw_subtasks
    ]


def slice_subtasks(
    subtasks: Sequence[dict[str, Any]] | None,
    range_start: int,
    range_end_exclusive: int,
    *,
    fresh_id_for_split_boundary: bool = False,
) -> list[dict[str, Any]]:
    """Clip subtasks to half-open ``[range_start, range_end_exclusive)`` and shift to 0-based."""
    if not subtasks:
        return []
    if range_end_exclusive <= range_start:
        return []

    sliced: list[dict[str, Any]] = []
    for entry in subtasks:
        s_start = int(entry["start_frame"])
        s_end = int(entry["end_frame"])
        overlap_start = max(s_start, range_start)
        overlap_end = min(s_end, range_end_exclusive)
        if overlap_start < overlap_end:
            was_cut = overlap_start > s_start or overlap_end < s_end
            sub_id = (
                str(uuid.uuid4())
                if fresh_id_for_split_boundary and was_cut
                else str(entry["id"])
            )
            sliced.append(
                {
                    "id": sub_id,
                    "start_frame": overlap_start - range_start,
                    "end_frame": overlap_end - range_start,
                    "label": str(entry.get("label", "")),
                }
            )
    return sliced


def split_subtasks(
    subtasks: Sequence[dict[str, Any]] | None,
    split_at_frame: int,
    total_frames: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Partition subtasks at ``split_at_frame`` into two 0-based lists."""
    if not subtasks:
        return [], []
    first = slice_subtasks(subtasks, 0, split_at_frame, fresh_id_for_split_boundary=False)
    second = slice_subtasks(
        subtasks,
        split_at_frame,
        total_frames,
        fresh_id_for_split_boundary=True,
    )
    return first, second


def _append_shifted_segments(
    dest: list[dict[str, Any]],
    seen_ids: set[str],
    segments: Sequence[dict[str, Any]],
    offset: int,
) -> None:
    for entry in segments:
        start_f = int(entry["start_frame"]) + offset
        end_f = int(entry["end_frame"]) + offset
        if end_f <= start_f:
            continue
        raw_id = str(entry["id"])
        sub_id = raw_id if raw_id not in seen_ids else str(uuid.uuid4())
        seen_ids.add(sub_id)
        dest.append(
            {
                "id": sub_id,
                "start_frame": start_f,
                "end_frame": end_f,
                "label": str(entry.get("label", "")),
            }
        )


def merge_episode_subtasks(
    episodes: Sequence[tuple[int, Sequence[dict[str, Any]] | None]],
) -> list[dict[str, Any]]:
    """Concatenate subtasks across merged episodes while preserving contiguous coverage."""
    if not any(bool(subs) for _, subs in episodes):
        return []
    merged: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    offset = 0
    for ep_len, subs in episodes:
        length = max(0, int(ep_len))
        if subs:
            _append_shifted_segments(merged, seen_ids, subs, offset)
        elif length > 0:
            filler_id = str(uuid.uuid4())
            seen_ids.add(filler_id)
            merged.append(
                {
                    "id": filler_id,
                    "start_frame": offset,
                    "end_frame": offset + length,
                    "label": "",
                }
            )
        offset += length
    return merged


def _clip_bounds(clip_lengths: Sequence[int]) -> list[tuple[int, int]]:
    bounds: list[tuple[int, int]] = []
    cursor = 0
    for raw_len in clip_lengths:
        length = max(0, int(raw_len))
        bounds.append((cursor, cursor + length))
        cursor += length
    return bounds


def unmerge_episode_subtasks(
    subtasks: Sequence[dict[str, Any]] | None,
    clip_lengths: Sequence[int],
    extract_index: int,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Extract subtasks belonging to ``clip_lengths[extract_index]`` and stitch the remainder."""
    if not subtasks:
        return [], []
    bounds = _clip_bounds(clip_lengths)
    ext_start, ext_end = bounds[extract_index]
    extracted = slice_subtasks(subtasks, ext_start, ext_end, fresh_id_for_split_boundary=True)

    remaining: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    offset = 0
    for idx, (c_start, c_end) in enumerate(bounds):
        if idx == extract_index:
            continue
        piece = slice_subtasks(subtasks, c_start, c_end, fresh_id_for_split_boundary=True)
        _append_shifted_segments(remaining, seen_ids, piece, offset)
        offset += c_end - c_start
    return remaining, extracted


def reorder_episode_subtasks(
    subtasks: Sequence[dict[str, Any]] | None,
    clip_lengths: Sequence[int],
    new_order: Sequence[int],
) -> list[dict[str, Any]]:
    """Remap subtasks to match a clip permutation given by ``new_order``."""
    if not subtasks:
        return []
    bounds = _clip_bounds(clip_lengths)
    reordered: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    offset = 0
    for orig_idx in new_order:
        c_start, c_end = bounds[orig_idx]
        piece = slice_subtasks(subtasks, c_start, c_end, fresh_id_for_split_boundary=True)
        _append_shifted_segments(reordered, seen_ids, piece, offset)
        offset += c_end - c_start
    return reordered
