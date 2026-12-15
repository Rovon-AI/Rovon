import { useCallback } from "react";
import {
  bulkDeleteEpisodes,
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
  updateEpisodeTask,
} from "@/lib/api";
import type { PendingConflictAction } from "@/lib/collaboration";
import type { PlaybackStore } from "@/lib/playbackStore";
import type {
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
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
  recordPresenceActivity: () => void;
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
  recordPresenceActivity,
  setIsMutatingEpisode,
  setSelectedMergeIds,
  setErrorMessage,
  applyInPlaceEditResult,
  applyStructuralEditResult,
  applyEpisodeDeletionState,
  applyBulkEpisodeDeletionState,
  handleEditFailure,
}: UseStudioMutationsParams) {
  const collectOrderedSelection = useCallback(
    (minCount: number) => {
      const orderedIds = allEpisodes
        .filter((ep) => selectedMergeIds.includes(ep.id))
        .map((ep) => ep.id);
      if (orderedIds.length < minCount) return null;
      const expectedVersions: Record<string, number> = {};
      let hasAllVersions = true;
      for (const id of orderedIds) {
        const ver = getKnownEpisodeVersion(id);
        if (ver === undefined) {
          hasAllVersions = false;
          break;
        }
        expectedVersions[id] = ver;
      }
      return {
        orderedIds,
        expectedVersions: hasAllVersions ? expectedVersions : undefined,
      };
    },
    [allEpisodes, getKnownEpisodeVersion, selectedMergeIds],
  );
  const handleTrimEpisode = useCallback(
    async (episodeId: string, startFrame: number, endFrame: number) => {
      if (isMutatingEpisode) return;
      recordPresenceActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await trimEpisode(
          episodeId,
          startFrame,
          endFrame,
          getKnownEpisodeVersion(episodeId),
        );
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      recordPresenceActivity,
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
      if (isMutatingEpisode) return;
      recordPresenceActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await resetEpisodeTrim(episodeId, getKnownEpisodeVersion(episodeId));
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      recordPresenceActivity,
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
      if (isMutatingEpisode) return;
      recordPresenceActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await updateEpisodeTask(
          episodeId,
          taskText,
          getKnownEpisodeVersion(episodeId),
        );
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      recordPresenceActivity,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleSplitEpisode = useCallback(
    async (episodeId: string, splitAtFrame: number) => {
      if (isMutatingEpisode) return;
      recordPresenceActivity();
      playbackStore.pause();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await splitEpisode(
          episodeId,
          splitAtFrame,
          getKnownEpisodeVersion(episodeId),
        );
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyStructuralEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      recordPresenceActivity,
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
      if (isMutatingEpisode) return;
      recordPresenceActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await reorderEpisodeClips(
          episodeId,
          clipIndices,
          getKnownEpisodeVersion(episodeId),
        );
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      recordPresenceActivity,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleUnmergeClip = useCallback(
    async (episodeId: string, clipIndex: number) => {
      if (isMutatingEpisode) return;
      recordPresenceActivity();
      playbackStore.pause();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await unmergeClip(
          episodeId,
          clipIndex,
          getKnownEpisodeVersion(episodeId),
        );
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyStructuralEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      recordPresenceActivity,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleMergeSelected = useCallback(async () => {
    if (!selectedDatasetId || selectedMergeIds.length < 2 || isMutatingEpisode) return;
    const selection = collectOrderedSelection(2);
    if (!selection) return;
    recordPresenceActivity();
    playbackStore.pause();
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await mergeEpisodes(
        selectedDatasetId,
        selection.orderedIds,
        selection.expectedVersions,
      );
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to merge episodes",
        { kind: "merge", datasetId: selectedDatasetId, episodeIds: selection.orderedIds },
        selection.orderedIds,
      );
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    collectOrderedSelection,
    handleEditFailure,
    isMutatingEpisode,
    playbackStore,
    recordPresenceActivity,
    selectedDatasetId,
    selectedMergeIds.length,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleBulkDeleteSelected = useCallback(async () => {
    if (!selectedDatasetId || selectedMergeIds.length < 1 || isMutatingEpisode) return;
    const selection = collectOrderedSelection(1);
    if (!selection) return;
    recordPresenceActivity();
    if (selection.orderedIds.includes(selectedEpisodeId)) {
      playbackStore.pause();
    }
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await bulkDeleteEpisodes(
        selectedDatasetId,
        selection.orderedIds,
        selection.expectedVersions,
      );
      applyBulkEpisodeDeletionState(result.affected_episode_ids, true, result.history);
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to delete selected episodes",
        { kind: "bulk_delete", datasetId: selectedDatasetId, episodeIds: selection.orderedIds },
        selection.orderedIds,
      );
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyBulkEpisodeDeletionState,
    collectOrderedSelection,
    handleEditFailure,
    isMutatingEpisode,
    playbackStore,
    recordPresenceActivity,
    selectedDatasetId,
    selectedEpisodeId,
    selectedMergeIds.length,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleUndo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_undo || isMutatingEpisode) return;
    recordPresenceActivity();
    playbackStore.pause();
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
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    handleEditFailure,
    historyState,
    isMutatingEpisode,
    playbackStore,
    recordPresenceActivity,
    selectedDatasetId,
    selectedEpisodeId,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleRedo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_redo || isMutatingEpisode) return;
    recordPresenceActivity();
    playbackStore.pause();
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
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    handleEditFailure,
    historyState,
    isMutatingEpisode,
    playbackStore,
    recordPresenceActivity,
    selectedDatasetId,
    selectedEpisodeId,
    setErrorMessage,
    setIsMutatingEpisode,
    setSelectedMergeIds,
  ]);

  const handleDeleteEpisode = useCallback(
    async (episodeId: string) => {
      recordPresenceActivity();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await deleteEpisode(episodeId, getKnownEpisodeVersion(episodeId));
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyEpisodeDeletionState,
      getKnownEpisodeVersion,
      handleEditFailure,
      recordPresenceActivity,
      setErrorMessage,
      setIsMutatingEpisode,
    ],
  );

  const handleRestoreEpisode = useCallback(
    async (episodeId: string) => {
      recordPresenceActivity();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await restoreEpisode(episodeId, getKnownEpisodeVersion(episodeId));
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
        setIsMutatingEpisode(false);
      }
    },
    [
      allEpisodesRef,
      applyEpisodeDeletionState,
      getKnownEpisodeVersion,
      handleEditFailure,
      recordPresenceActivity,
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
    handleSplitEpisode,
    handleSplitAtLiveFrame,
    handleReorderClips,
    handleUnmergeClip,
    handleMergeSelected,
    handleBulkDeleteSelected,
    handleUndo,
    handleRedo,
    handleDeleteEpisode,
    handleRestoreEpisode,
  };
}
