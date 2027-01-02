import { useCallback, useRef } from "react";
import {
  bulkDeleteEpisodes,
  bulkRestoreEpisodes,
  deleteEpisode,
  mergeEpisodes,
  redoEdit,
  reorderEpisodeClips,
  resetEpisodeTrim,
  restoreEpisode,
  splitEpisode,
  trimEpisode,
  undoEdit,
  unmergeClip,
  updateEpisodeSubtasks,
  updateEpisodeTask,
} from "@/lib/api";
import { resolveBulkSelectionPlan } from "@/components/studio/episodeSelectionModel";
import type { PendingConflictAction } from "@/lib/collaboration";
import type { PlaybackStore } from "@/lib/playbackStore";
import type {
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
  SubtaskItem,
} from "@/types/rovon";

interface UseStudioMutationsParams {
  selectedDatasetId: string;
  selectedEpisodeId: string;
  historyState: EditHistoryState | null;
  allEpisodes: EpisodeSummary[];
  selectedMergeIds: string[];
  isMutatingEpisode: boolean;
  playbackStore: PlaybackStore;
  episodeDetailRef: React.RefObject<EpisodeDetail | null>;
  allEpisodesRef: React.RefObject<EpisodeSummary[]>;
  getKnownEpisodeVersion: (episodeId: string) => number | undefined;
  setIsMutatingEpisode: React.Dispatch<React.SetStateAction<boolean>>;
  setSelectedMergeIds: React.Dispatch<React.SetStateAction<string[]>>;
  setErrorMessage: React.Dispatch<React.SetStateAction<string>>;
  applyInPlaceEditResult: (
    result: EditMutationResult,
    options: {
      preservePlayback: boolean;
      frameBeforeEdit: number;
      trimStartOffset?: number;
      resetFrameToZero?: boolean;
    },
  ) => Promise<void>;
  applyStructuralEditResult: (
    result: EditMutationResult,
    options: { pauseAtStart: boolean },
  ) => Promise<void>;
  applyEpisodeDeletionState: (
    episodeId: string,
    deleted: boolean,
    history?: EditHistoryState | null,
    version?: number,
  ) => void;
  applyBulkEpisodeDeletionState: (
    episodeIds: readonly string[],
    deleted: boolean,
    history?: EditHistoryState | null,
    versionsById?: ReadonlyMap<string, number>,
  ) => void;
  handleEditFailure: (
    err: unknown,
    fallbackMessage: string,
    pendingAction: PendingConflictAction,
    affectedIds: string[],
  ) => Promise<void>;
}

export function useStudioMutations({
  selectedDatasetId,
  selectedEpisodeId,
  historyState,
  allEpisodes,
  selectedMergeIds,
  isMutatingEpisode,
  playbackStore,
  episodeDetailRef,
  allEpisodesRef,
  getKnownEpisodeVersion,
  setIsMutatingEpisode,
  setSelectedMergeIds,
  setErrorMessage,
  applyInPlaceEditResult,
  applyStructuralEditResult,
  applyEpisodeDeletionState,
  applyBulkEpisodeDeletionState,
  handleEditFailure,
}: UseStudioMutationsParams) {
  // Synchronous ref prevents double-clicks / rapid key repeats from firing overlapping
  // mutations with the same expected_version before React commits isMutatingEpisode=true.
  const isMutatingRef = useRef(false);

  const requireKnownEpisodeVersion = useCallback(
    (episodeId: string): number | null => {
      const version = getKnownEpisodeVersion(episodeId);
      if (version === undefined) {
        setErrorMessage("Episode version is unavailable. Please reload the dataset.");
        return null;
      }
      return version;
    },
    [getKnownEpisodeVersion, setErrorMessage],
  );

  const collectOrderedSelection = useCallback(
    (targetIds: readonly string[], minCount: number) => {
      const targetSet = new Set(targetIds);
      const orderedIds = allEpisodes
        .filter((ep) => targetSet.has(ep.id))
        .map((ep) => ep.id);
      if (orderedIds.length < minCount) return null;
      const expectedVersions: Record<string, number> = {};
      for (const id of orderedIds) {
        const ver = getKnownEpisodeVersion(id);
        if (ver === undefined) {
          setErrorMessage("Episode version is unavailable for one or more selected items. Please reload.");
          return null;
        }
        expectedVersions[id] = ver;
      }
      return {
        orderedIds,
        expectedVersions,
      };
    },
    [allEpisodes, getKnownEpisodeVersion, setErrorMessage],
  );
  const handleTrimEpisode = useCallback(
    async (episodeId: string, startFrame: number, endFrame: number) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      const frameBeforeEdit = playbackStore.getLiveFrame();
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await trimEpisode(episodeId, startFrame, endFrame, expectedVersion);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit,
          trimStartOffset: startFrame,
        });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to trim episode",
          {
            kind: "trim",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            startFrame,
            endFrame,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleTrimStartAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode || detail.length <= 1) return;
    const liveFrame = playbackStore.getLiveFrame();
    if (liveFrame <= 0) return;
    void handleTrimEpisode(detail.id, liveFrame, Math.max(liveFrame, detail.length - 1));
  }, [episodeDetailRef, handleTrimEpisode, isMutatingEpisode, playbackStore]);

  const handleTrimEndAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode || detail.length <= 1) return;
    const liveFrame = playbackStore.getLiveFrame();
    if (liveFrame >= detail.length - 1) return;
    void handleTrimEpisode(detail.id, 0, liveFrame);
  }, [episodeDetailRef, handleTrimEpisode, isMutatingEpisode, playbackStore]);

  const handleResetTrim = useCallback(
    async (episodeId: string) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      const frameBeforeEdit = playbackStore.getLiveFrame();
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await resetEpisodeTrim(episodeId, expectedVersion);
        await applyInPlaceEditResult(result, { preservePlayback: true, frameBeforeEdit });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to reset trim",
          {
            kind: "reset_trim",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleResetTrimCurrent = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (detail) {
      void handleResetTrim(detail.id);
    }
  }, [episodeDetailRef, handleResetTrim]);

  const handleUpdateTask = useCallback(
    async (episodeId: string, taskText: string) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      const frameBeforeEdit = playbackStore.getLiveFrame();
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await updateEpisodeTask(episodeId, taskText, expectedVersion);
        await applyInPlaceEditResult(result, { preservePlayback: true, frameBeforeEdit });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to update task",
          {
            kind: "task",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            taskText,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleUpdateSubtasks = useCallback(
    async (episodeId: string, subtasks: SubtaskItem[]) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await updateEpisodeSubtasks(episodeId, subtasks, expectedVersion);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit: playbackStore.getLiveFrame(),
        });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to update subtasks",
          {
            kind: "subtasks",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            subtasks,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleSplitEpisode = useCallback(
    async (episodeId: string, splitAtFrame: number) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      playbackStore.pause();
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await splitEpisode(episodeId, splitAtFrame, expectedVersion);
        await applyStructuralEditResult(result, { pauseAtStart: true });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to split episode",
          {
            kind: "split",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            splitAtFrame,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyStructuralEditResult,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleSplitAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode) return;
    const liveFrame = playbackStore.getLiveFrame();
    if (liveFrame <= 0 || liveFrame >= detail.length - 1) return;
    void handleSplitEpisode(detail.id, liveFrame);
  }, [episodeDetailRef, handleSplitEpisode, isMutatingEpisode, playbackStore]);

  const handleReorderClips = useCallback(
    async (episodeId: string, clipIndices: number[]) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      const frameBeforeEdit = playbackStore.getLiveFrame();
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await reorderEpisodeClips(episodeId, clipIndices, expectedVersion);
        await applyInPlaceEditResult(result, {
          preservePlayback: false,
          frameBeforeEdit,
          resetFrameToZero: true,
        });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to reorder clips",
          {
            kind: "reorder_clips",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            clipIndices,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleUnmergeClip = useCallback(
    async (episodeId: string, clipIndex: number) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      playbackStore.pause();
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await unmergeClip(episodeId, clipIndex, expectedVersion);
        await applyStructuralEditResult(result, { pauseAtStart: true });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to unmerge clip",
          {
            kind: "unmerge",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            clipIndex,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyStructuralEditResult,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleMergeSelected = useCallback(async () => {
    if (!selectedDatasetId || selectedMergeIds.length < 2 || isMutatingRef.current || isMutatingEpisode) return;
    const plan = resolveBulkSelectionPlan(allEpisodes, selectedMergeIds);
    if (!plan || plan.mode !== "delete" || plan.activeIds.length < 2) return;
    const selection = collectOrderedSelection(plan.activeIds, 2);
    if (!selection) return;
    playbackStore.pause();
    isMutatingRef.current = true;
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await mergeEpisodes(
        selectedDatasetId,
        selection.orderedIds,
        selection.expectedVersions,
      );
      setSelectedMergeIds([]);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to merge episodes",
        { kind: "merge", datasetId: selectedDatasetId, episodeIds: selection.orderedIds },
        selection.orderedIds,
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutatingEpisode(false);
    }
  }, [
    allEpisodes,
    applyStructuralEditResult,
    collectOrderedSelection,
    handleEditFailure,
    isMutatingEpisode,
    playbackStore,
    selectedDatasetId,
    selectedMergeIds,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleBulkDeleteSelected = useCallback(async () => {
    if (!selectedDatasetId || selectedMergeIds.length < 1 || isMutatingRef.current || isMutatingEpisode) return;
    const plan = resolveBulkSelectionPlan(allEpisodes, selectedMergeIds);
    if (!plan || plan.mode !== "delete" || plan.targetIds.length < 1) return;
    const selection = collectOrderedSelection(plan.targetIds, 1);
    if (!selection) return;
    if (selection.orderedIds.includes(selectedEpisodeId)) {
      playbackStore.pause();
    }
    isMutatingRef.current = true;
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await bulkDeleteEpisodes(
        selectedDatasetId,
        selection.orderedIds,
        selection.expectedVersions,
      );
      const versionsMap = result.updated_versions
        ? new Map(Object.entries(result.updated_versions).map(([id, ver]) => [id, Number(ver)]))
        : undefined;
      setSelectedMergeIds([]);
      applyBulkEpisodeDeletionState(result.affected_episode_ids, true, result.history, versionsMap);
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to delete selected episodes",
        { kind: "bulk_delete", datasetId: selectedDatasetId, episodeIds: selection.orderedIds },
        selection.orderedIds,
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutatingEpisode(false);
    }
  }, [
    allEpisodes,
    applyBulkEpisodeDeletionState,
    collectOrderedSelection,
    handleEditFailure,
    isMutatingEpisode,
    playbackStore,
    selectedDatasetId,
    selectedEpisodeId,
    selectedMergeIds,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleBulkRestoreSelected = useCallback(async () => {
    if (!selectedDatasetId || selectedMergeIds.length < 1 || isMutatingRef.current || isMutatingEpisode) return;
    const plan = resolveBulkSelectionPlan(allEpisodes, selectedMergeIds);
    if (!plan || plan.mode !== "restore" || plan.targetIds.length < 1) return;
    const selection = collectOrderedSelection(plan.targetIds, 1);
    if (!selection) return;
    isMutatingRef.current = true;
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await bulkRestoreEpisodes(
        selectedDatasetId,
        selection.orderedIds,
        selection.expectedVersions,
      );
      const versionsMap = result.updated_versions
        ? new Map(Object.entries(result.updated_versions).map(([id, ver]) => [id, Number(ver)]))
        : undefined;
      applyBulkEpisodeDeletionState(result.affected_episode_ids, false, result.history, versionsMap);
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to restore selected episodes",
        { kind: "bulk_restore", datasetId: selectedDatasetId, episodeIds: selection.orderedIds },
        selection.orderedIds,
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutatingEpisode(false);
    }
  }, [
    allEpisodes,
    applyBulkEpisodeDeletionState,
    collectOrderedSelection,
    handleEditFailure,
    isMutatingEpisode,
    selectedDatasetId,
    selectedMergeIds,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleUndo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_undo || isMutatingRef.current || isMutatingEpisode) return;
    playbackStore.pause();
    isMutatingRef.current = true;
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await undoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to undo",
        { kind: "undo", datasetId: selectedDatasetId, actionLabel: historyState.undo_label },
        [],
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    handleEditFailure,
    historyState,
    isMutatingEpisode,
    playbackStore,
    selectedDatasetId,
    selectedEpisodeId,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleRedo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_redo || isMutatingRef.current || isMutatingEpisode) return;
    playbackStore.pause();
    isMutatingRef.current = true;
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await redoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to redo",
        { kind: "redo", datasetId: selectedDatasetId, actionLabel: historyState.redo_label },
        [],
      );
    } finally {
      isMutatingRef.current = false;
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    handleEditFailure,
    historyState,
    isMutatingEpisode,
    playbackStore,
    selectedDatasetId,
    selectedEpisodeId,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleDeleteEpisode = useCallback(
    async (episodeId: string) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await deleteEpisode(episodeId, expectedVersion);
        applyEpisodeDeletionState(res.id, res.is_deleted, res.history, res.version);
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to delete episode",
          {
            kind: "delete",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyEpisodeDeletionState,
      handleEditFailure,
      isMutatingEpisode,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleRestoreEpisode = useCallback(
    async (episodeId: string) => {
      if (isMutatingRef.current || isMutatingEpisode) return;
      const expectedVersion = requireKnownEpisodeVersion(episodeId);
      if (expectedVersion === null) return;
      isMutatingRef.current = true;
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await restoreEpisode(episodeId, expectedVersion);
        applyEpisodeDeletionState(res.id, res.is_deleted, res.history, res.version);
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to restore episode",
          {
            kind: "restore",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
          },
          [episodeId],
        );
      } finally {
        isMutatingRef.current = false;
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyEpisodeDeletionState,
      handleEditFailure,
      isMutatingEpisode,
      requireKnownEpisodeVersion,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  return {
    handleTrimEpisode,
    handleTrimStartAtLiveFrame,
    handleTrimEndAtLiveFrame,
    handleResetTrim,
    handleResetTrimCurrent,
    handleUpdateTask,
    handleUpdateSubtasks,
    handleSplitEpisode,
    handleSplitAtLiveFrame,
    handleReorderClips,
    handleUnmergeClip,
    handleMergeSelected,
    handleBulkDeleteSelected,
    handleBulkRestoreSelected,
    handleUndo,
    handleRedo,
    handleDeleteEpisode,
    handleRestoreEpisode,
  };
}
