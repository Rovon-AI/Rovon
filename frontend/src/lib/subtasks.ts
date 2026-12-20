import type { SubtaskItem } from "@/types/rovon";

const DEFAULT_SUBTASK_ID = "subtask-0";

function createSubtaskId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `st-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Returns the stored subtasks when non-empty, or a single virtual unlabeled segment
 * covering `[0, totalFrames)` so the lane and label input always have an active segment.
 */
export function getEffectiveSubtasks(
  subtasks: readonly SubtaskItem[] | undefined,
  totalFrames: number,
): SubtaskItem[] {
  if (subtasks && subtasks.length > 0) {
    return subtasks.map((s) => ({ ...s }));
  }
  if (totalFrames <= 0) {
    return [];
  }
  return [
    {
      id: DEFAULT_SUBTASK_ID,
      start_frame: 0,
      end_frame: totalFrames,
      label: "",
    },
  ];
}

/**
 * Finds the index of the half-open segment `[start_frame, end_frame)` containing `frame`.
 */
export function findSubtaskIndexAtFrame(
  segments: readonly SubtaskItem[],
  frame: number,
): number {
  if (segments.length === 0) return -1;
  const clamped = Math.max(0, frame);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (clamped >= seg.start_frame && clamped < seg.end_frame) {
      return i;
    }
  }
  return segments.length - 1;
}

/**
 * Returns all interior boundary frame indices (i.e. `start_frame` for index >= 1).
 */
export function getSubtaskBoundaries(segments: readonly SubtaskItem[]): number[] {
  if (segments.length <= 1) return [];
  const boundaries: number[] = [];
  for (let i = 1; i < segments.length; i += 1) {
    boundaries.push(segments[i].start_frame);
  }
  return boundaries;
}

/**
 * Finds the nearest interior boundary strictly before `currentFrame`, or null.
 */
export function findPrevSubtaskBoundary(
  boundaries: readonly number[],
  currentFrame: number,
): number | null {
  for (let i = boundaries.length - 1; i >= 0; i -= 1) {
    if (boundaries[i] < currentFrame) {
      return boundaries[i];
    }
  }
  return null;
}

/**
 * Finds the nearest interior boundary strictly after `currentFrame`, or null.
 */
export function findNextSubtaskBoundary(
  boundaries: readonly number[],
  currentFrame: number,
): number | null {
  for (let i = 0; i < boundaries.length; i += 1) {
    if (boundaries[i] > currentFrame) {
      return boundaries[i];
    }
  }
  return null;
}

/**
 * Adds a subtask boundary at `frame` by splitting the segment that contains it.
 * Returns null when `frame` is out of range or already on a boundary.
 */
export function splitSubtaskAtFrame(
  subtasks: readonly SubtaskItem[] | undefined,
  totalFrames: number,
  frame: number,
): SubtaskItem[] | null {
  if (totalFrames < 2) return null;
  const splitFrame = Math.round(frame);
  if (splitFrame <= 0 || splitFrame >= totalFrames) return null;

  const segments = getEffectiveSubtasks(subtasks, totalFrames);
  const idx = findSubtaskIndexAtFrame(segments, splitFrame);
  if (idx < 0) return null;

  const target = segments[idx];
  if (splitFrame <= target.start_frame || splitFrame >= target.end_frame) {
    return null;
  }

  const left: SubtaskItem = {
    id: target.id === DEFAULT_SUBTASK_ID ? createSubtaskId() : target.id,
    start_frame: target.start_frame,
    end_frame: splitFrame,
    label: target.label,
  };
  const right: SubtaskItem = {
    id: createSubtaskId(),
    start_frame: splitFrame,
    end_frame: target.end_frame,
    label: "",
  };

  const next = segments.slice();
  next.splice(idx, 1, left, right);
  return next;
}

/**
 * Moves the boundary at `boundaryIndex` (between `boundaryIndex - 1` and `boundaryIndex`)
 * to `targetFrame`, clamped so both neighboring segments retain at least 1 frame.
 */
export function moveSubtaskBoundary(
  segments: readonly SubtaskItem[],
  boundaryIndex: number,
  targetFrame: number,
): SubtaskItem[] | null {
  if (boundaryIndex < 1 || boundaryIndex >= segments.length) return null;
  const left = segments[boundaryIndex - 1];
  const right = segments[boundaryIndex];
  const minFrame = left.start_frame + 1;
  const maxFrame = right.end_frame - 1;
  if (minFrame > maxFrame) return null;

  const clamped = Math.max(minFrame, Math.min(maxFrame, Math.round(targetFrame)));
  if (clamped === right.start_frame) return null;

  const next = segments.map((s) => ({ ...s }));
  next[boundaryIndex - 1].end_frame = clamped;
  next[boundaryIndex].start_frame = clamped;
  return next;
}

/**
 * Removes the boundary at `boundaryIndex` by merging segment `boundaryIndex - 1` and `boundaryIndex`.
 * If the result is a single unlabeled segment covering the whole episode, returns `[]`.
 */
export function removeSubtaskBoundary(
  segments: readonly SubtaskItem[],
  boundaryIndex: number,
): SubtaskItem[] | null {
  if (boundaryIndex < 1 || boundaryIndex >= segments.length) return null;
  const left = segments[boundaryIndex - 1];
  const right = segments[boundaryIndex];
  const mergedLabel = left.label.trim() ? left.label : right.label;
  const merged: SubtaskItem = {
    id: left.id,
    start_frame: left.start_frame,
    end_frame: right.end_frame,
    label: mergedLabel,
  };
  const next = segments.map((s) => ({ ...s }));
  next.splice(boundaryIndex - 1, 2, merged);

  if (next.length === 1 && !next[0].label.trim()) {
    return [];
  }
  return next;
}

/**
 * Updates the label of `segmentIndex`. If the episode has a single unlabeled segment after
 * clearing the label, collapses back to `[]`.
 */
export function updateSubtaskLabel(
  subtasks: readonly SubtaskItem[] | undefined,
  totalFrames: number,
  segmentIndex: number,
  rawLabel: string,
): SubtaskItem[] | null {
  const segments = getEffectiveSubtasks(subtasks, totalFrames);
  if (segmentIndex < 0 || segmentIndex >= segments.length) return null;

  const cleaned = rawLabel.trim();
  if (segments[segmentIndex].label === cleaned) {
    return null;
  }

  const next = segments.map((s, idx) =>
    idx === segmentIndex
      ? {
          ...s,
          id: s.id === DEFAULT_SUBTASK_ID ? createSubtaskId() : s.id,
          label: cleaned,
        }
      : { ...s },
  );

  if (next.length === 1 && !next[0].label) {
    return [];
  }
  return next;
}
