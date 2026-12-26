import { clampNumber } from "@/lib/clipPlayback";
import type { EpisodeSummary } from "@/types/rovon";

export interface EpisodeSelectionState {
  activeEpisodeId: string;
  focusedEpisodeId: string;
  anchorEpisodeId: string;
  checkedEpisodeIds: string[];
}

export interface EpisodeSelectionUpdate {
  activeEpisodeId: string;
  focusedEpisodeId: string;
  anchorEpisodeId: string;
  checkedEpisodeIds: string[];
}

function findEpisodeIndex(episodes: readonly EpisodeSummary[], episodeId: string): number {
  if (!episodeId) {
    return -1;
  }
  return episodes.findIndex((ep) => ep.id === episodeId);
}

function resolveCurrentAnchorId(
  episodes: readonly EpisodeSummary[],
  state: EpisodeSelectionState,
  fallbackId: string,
): string {
  if (findEpisodeIndex(episodes, state.anchorEpisodeId) >= 0) {
    return state.anchorEpisodeId;
  }
  if (findEpisodeIndex(episodes, state.focusedEpisodeId) >= 0) {
    return state.focusedEpisodeId;
  }
  if (findEpisodeIndex(episodes, state.activeEpisodeId) >= 0) {
    return state.activeEpisodeId;
  }
  return fallbackId;
}

/**
 * Resolves the next episode ID when moving by `delta` rows from either the
 * active episode or the current keyboard focus.
 */
export function resolveAdjacentEpisodeId(
  episodes: readonly EpisodeSummary[],
  currentId: string,
  delta: number,
): string | null {
  if (episodes.length === 0 || delta === 0) {
    return null;
  }
  const currentIndex = findEpisodeIndex(episodes, currentId);
  const nextIndex =
    currentIndex < 0 ? 0 : clampNumber(currentIndex + delta, 0, episodes.length - 1);
  return episodes[nextIndex]?.id ?? null;
}

/**
 * Standard click or unmodified arrow navigation: clears any multi-selection and
 * moves active, focus, and anchor to `targetId`.
 */
export function selectSingleEpisode(targetId: string): EpisodeSelectionUpdate {
  return {
    activeEpisodeId: targetId,
    focusedEpisodeId: targetId,
    anchorEpisodeId: targetId,
    checkedEpisodeIds: [],
  };
}

/**
 * Shift+Click or Shift+Arrow: selects the contiguous range between the anchor
 * episode and `targetId` in `episodes`.
 */
export function selectEpisodeRange(
  episodes: readonly EpisodeSummary[],
  state: EpisodeSelectionState,
  targetId: string,
): EpisodeSelectionUpdate {
  const anchorId = resolveCurrentAnchorId(episodes, state, targetId);
  const anchorIndex = findEpisodeIndex(episodes, anchorId);
  const targetIndex = findEpisodeIndex(episodes, targetId);

  if (anchorIndex < 0 || targetIndex < 0) {
    return selectSingleEpisode(targetId);
  }

  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  const rangeIds = [
    anchorId,
    ...episodes
      .slice(start, end + 1)
      .map((ep) => ep.id)
      .filter((id) => id !== anchorId),
  ];

  return {
    activeEpisodeId: targetId,
    focusedEpisodeId: targetId,
    anchorEpisodeId: anchorId,
    checkedEpisodeIds: rangeIds,
  };
}

/**
 * Ctrl+Click (or Cmd+Click on macOS): toggles `targetId` in the multi-selection.
 * When starting from a single active episode with no checked items, the active
 * episode is included alongside `targetId` to match Windows Explorer behavior.
 */
export function toggleCtrlClickEpisode(
  episodes: readonly EpisodeSummary[],
  state: EpisodeSelectionState,
  targetId: string,
): EpisodeSelectionUpdate {
  const currentChecked = state.checkedEpisodeIds;
  let nextChecked: string[];

  if (currentChecked.length === 0) {
    const hasValidActive =
      state.activeEpisodeId &&
      state.activeEpisodeId !== targetId &&
      findEpisodeIndex(episodes, state.activeEpisodeId) >= 0;
    nextChecked = hasValidActive ? [state.activeEpisodeId, targetId] : [targetId];
  } else if (currentChecked.includes(targetId)) {
    nextChecked = currentChecked.filter((id) => id !== targetId);
  } else {
    nextChecked = [...currentChecked, targetId];
  }

  return {
    activeEpisodeId: targetId,
    focusedEpisodeId: targetId,
    anchorEpisodeId: targetId,
    checkedEpisodeIds: nextChecked,
  };
}

/**
 * Ctrl+Arrow: moves the keyboard focus without changing active playback or
 * existing multi-selection checkboxes.
 */
export function moveEpisodeFocusOnly(
  episodes: readonly EpisodeSummary[],
  state: EpisodeSelectionState,
  delta: number,
): EpisodeSelectionUpdate {
  const baseId =
    findEpisodeIndex(episodes, state.focusedEpisodeId) >= 0
      ? state.focusedEpisodeId
      : state.activeEpisodeId;
  const nextId = resolveAdjacentEpisodeId(episodes, baseId, delta);
  if (!nextId) {
    return state;
  }
  return {
    ...state,
    focusedEpisodeId: nextId,
  };
}

/**
 * Ctrl+Space: toggles the checkbox/selection of the currently focused episode
 * without changing the active playback episode.
 */
export function toggleFocusedEpisodeSelection(
  episodes: readonly EpisodeSummary[],
  state: EpisodeSelectionState,
): EpisodeSelectionUpdate {
  const targetId =
    findEpisodeIndex(episodes, state.focusedEpisodeId) >= 0
      ? state.focusedEpisodeId
      : state.activeEpisodeId;
  if (!targetId || findEpisodeIndex(episodes, targetId) < 0) {
    return state;
  }
  const exists = state.checkedEpisodeIds.includes(targetId);
  const nextChecked = exists
    ? state.checkedEpisodeIds.filter((id) => id !== targetId)
    : [...state.checkedEpisodeIds, targetId];

  return {
    ...state,
    focusedEpisodeId: targetId,
    anchorEpisodeId: targetId,
    checkedEpisodeIds: nextChecked,
  };
}

/**
 * Direct checkbox click: toggles `targetId` in `checkedEpisodeIds` and updates
 * focus/anchor without changing the active playback episode.
 */
export function toggleCheckboxEpisode(
  state: EpisodeSelectionState,
  targetId: string,
): EpisodeSelectionUpdate {
  const exists = state.checkedEpisodeIds.includes(targetId);
  const nextChecked = exists
    ? state.checkedEpisodeIds.filter((id) => id !== targetId)
    : [...state.checkedEpisodeIds, targetId];

  return {
    ...state,
    focusedEpisodeId: targetId,
    anchorEpisodeId: targetId,
    checkedEpisodeIds: nextChecked,
  };
}

export type BulkActionMode = "delete" | "restore";

export interface BulkSelectionPlan {
  mode: BulkActionMode;
  anchorEpisodeId: string;
  targetIds: string[];
  activeIds: string[];
  deletedIds: string[];
}

/**
 * Derives the active bulk action mode and non-overlapping target lists from the
 * first checked episode that still exists in `episodes`.
 */
export function resolveBulkSelectionPlan(
  episodes: readonly EpisodeSummary[],
  selectedIds: readonly string[],
): BulkSelectionPlan | null {
  if (selectedIds.length === 0) {
    return null;
  }
  const byId = new Map<string, EpisodeSummary>();
  for (const ep of episodes) {
    byId.set(ep.id, ep);
  }

  const orderedPresent: EpisodeSummary[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    if (seen.has(id)) {
      continue;
    }
    const ep = byId.get(id);
    if (!ep) {
      continue;
    }
    seen.add(id);
    orderedPresent.push(ep);
  }

  if (orderedPresent.length === 0) {
    return null;
  }

  const anchor = orderedPresent[0]!;
  const mode: BulkActionMode = anchor.is_deleted ? "restore" : "delete";
  const activeIds = orderedPresent.filter((ep) => !ep.is_deleted).map((ep) => ep.id);
  const deletedIds = orderedPresent.filter((ep) => ep.is_deleted).map((ep) => ep.id);

  return {
    mode,
    anchorEpisodeId: anchor.id,
    targetIds: mode === "restore" ? deletedIds : activeIds,
    activeIds,
    deletedIds,
  };
}

/**
 * Removes deleted episodes from the multi-selection when `showDeleted` is off so
 * hidden items cannot remain selected or act as the bulk-action anchor.
 */
export function pruneHiddenDeletedSelection(
  selectedIds: string[],
  episodes: readonly EpisodeSummary[],
  showDeleted: boolean,
): string[] {
  if (showDeleted || selectedIds.length === 0) {
    return selectedIds;
  }
  const deletedIds = new Set<string>();
  for (const ep of episodes) {
    if (ep.is_deleted) {
      deletedIds.add(ep.id);
    }
  }
  if (deletedIds.size === 0) {
    return selectedIds;
  }
  const next = selectedIds.filter((id) => !deletedIds.has(id));
  return next.length === selectedIds.length ? selectedIds : next;
}
