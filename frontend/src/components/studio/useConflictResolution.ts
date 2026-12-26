import { useCallback, useState } from "react";
import type { EditConflictDialogState } from "@/components/ConflictResolutionDialog";
import {
  ApiError,
  deleteEpisode,
  fetchEpisodeDetail,
  reorderEpisodeClips,
  resetEpisodeTrim,
  restoreEpisode,
  skipHistoryConflict,
  splitEpisode,
  trimEpisode,
  unmergeClip,
  updateEpisodeSubtasks,
  updateEpisodeTask,
} from "@/lib/api";
import type { PendingConflictAction } from "@/lib/collaboration";
import { useLocale } from "@/lib/i18n";
import type { PlaybackStore } from "@/lib/playbackStore";
import type {
  EditConflictReason,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
} from "@/types/rovon";

interface UseConflictResolutionParams {
  selectedDatasetId: string;
  showConflictModal: boolean;
  playbackStore: PlaybackStore;
  refreshAfterConflict: (datasetId: string, affectedIds: string[]) => Promise<void>;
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
  setHistoryState: React.Dispatch<React.SetStateAction<EditHistoryState | null>>;
  setRemoteUpdatedNotice: React.Dispatch<React.SetStateAction<boolean>>;
  setDraftSyncRevision: React.Dispatch<React.SetStateAction<number>>;
  setErrorMessage: React.Dispatch<React.SetStateAction<string>>;
}

function parseConflictReason(err: ApiError): EditConflictReason | null {
  const raw = err.detailPayload?.reason;
  if (
    raw === "deleted" ||
    raw === "structure_changed" ||
    raw === "field_conflict" ||
    raw === "history_conflict"
  ) {
    return raw;
  }
  return null;
}

export function useConflictResolution({
  selectedDatasetId,
  showConflictModal,
  playbackStore,
  refreshAfterConflict,
  applyInPlaceEditResult,
  applyStructuralEditResult,
  applyEpisodeDeletionState,
  setHistoryState,
  setRemoteUpdatedNotice,
  setDraftSyncRevision,
  setErrorMessage,
}: UseConflictResolutionParams) {
  const { messages } = useLocale();
  const [conflictDialogState, setConflictDialogState] =
    useState<EditConflictDialogState | null>(null);
  const [isResolvingConflict, setIsResolvingConflict] = useState<boolean>(false);

  const handleEditFailure = useCallback(
    async (
      err: unknown,
      fallbackMessage: string,
      pendingAction: PendingConflictAction,
      affectedIds: string[],
    ) => {
      if (err instanceof ApiError && err.status === 409 && selectedDatasetId) {
        if (!showConflictModal) {
          void refreshAfterConflict(selectedDatasetId, affectedIds);
          setErrorMessage(messages.studio.collaboration.conflictAutoSyncedNotice);
          return;
        }
        const reason = parseConflictReason(err);
        const targetDetailId =
          "episodeId" in pendingAction && pendingAction.episodeId
            ? pendingAction.episodeId
            : affectedIds[0] ?? null;
        let serverEpisode: EpisodeDetail | null = null;
        if (targetDetailId) {
          try {
            serverEpisode = await fetchEpisodeDetail(targetDetailId, undefined, {
              includePreview: false,
            });
          } catch {
            serverEpisode = null;
          }
        }
        setConflictDialogState({ action: pendingAction, serverEpisode, reason });
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : fallbackMessage);
    },
    [
      messages.studio.collaboration.conflictAutoSyncedNotice,
      refreshAfterConflict,
      selectedDatasetId,
      setErrorMessage,
      showConflictModal,
    ],
  );

  const handleAdoptConflictLatest = useCallback(async () => {
    if (!conflictDialogState) {
      return;
    }
    const { action } = conflictDialogState;
    const affectedIds =
      "episodeId" in action && action.episodeId
        ? [action.episodeId]
        : action.kind === "merge" ||
            action.kind === "bulk_delete" ||
            action.kind === "bulk_restore"
          ? action.episodeIds
          : [];
    setIsResolvingConflict(true);
    try {
      if (selectedDatasetId) {
        await refreshAfterConflict(selectedDatasetId, affectedIds);
      }
      setDraftSyncRevision((prev) => prev + 1);
      setRemoteUpdatedNotice(false);
      setConflictDialogState(null);
      setErrorMessage("");
    } finally {
      setIsResolvingConflict(false);
    }
  }, [
    conflictDialogState,
    refreshAfterConflict,
    selectedDatasetId,
    setDraftSyncRevision,
    setErrorMessage,
    setRemoteUpdatedNotice,
  ]);

  const handleOverwriteConflict = useCallback(async () => {
    if (!conflictDialogState) {
      return;
    }
    const { action, serverEpisode } = conflictDialogState;
    if (!("episodeId" in action) || !serverEpisode || serverEpisode.version === undefined) {
      return;
    }
    const latestVersion = serverEpisode.version;
    const frameBeforeEdit = playbackStore.getLiveFrame();
    setIsResolvingConflict(true);
    setErrorMessage("");
    try {
      switch (action.kind) {
        case "task": {
          const result = await updateEpisodeTask(action.episodeId, action.taskText, latestVersion);
          await applyInPlaceEditResult(result, { preservePlayback: true, frameBeforeEdit });
          break;
        }
        case "subtasks": {
          const result = await updateEpisodeSubtasks(
            action.episodeId,
            action.subtasks,
            latestVersion,
          );
          await applyInPlaceEditResult(result, { preservePlayback: true, frameBeforeEdit });
          break;
        }
        case "trim": {
          const result = await trimEpisode(
            action.episodeId,
            action.startFrame,
            action.endFrame,
            latestVersion,
          );
          await applyInPlaceEditResult(result, {
            preservePlayback: true,
            frameBeforeEdit,
            trimStartOffset: action.startFrame,
          });
          break;
        }
        case "reset_trim": {
          const result = await resetEpisodeTrim(action.episodeId, latestVersion);
          await applyInPlaceEditResult(result, { preservePlayback: true, frameBeforeEdit });
          break;
        }
        case "split": {
          const result = await splitEpisode(action.episodeId, action.splitAtFrame, latestVersion);
          await applyStructuralEditResult(result, { pauseAtStart: true });
          break;
        }
        case "reorder_clips": {
          const result = await reorderEpisodeClips(
            action.episodeId,
            action.clipIndices,
            latestVersion,
          );
          await applyInPlaceEditResult(result, {
            preservePlayback: false,
            frameBeforeEdit,
            resetFrameToZero: true,
          });
          break;
        }
        case "unmerge": {
          const result = await unmergeClip(action.episodeId, action.clipIndex, latestVersion);
          await applyStructuralEditResult(result, { pauseAtStart: true });
          break;
        }
        case "delete": {
          const res = await deleteEpisode(action.episodeId, latestVersion);
          applyEpisodeDeletionState(res.id, res.is_deleted, res.history, res.version);
          break;
        }
        case "restore": {
          const res = await restoreEpisode(action.episodeId, latestVersion);
          applyEpisodeDeletionState(res.id, res.is_deleted, res.history, res.version);
          break;
        }
      }
      setConflictDialogState(null);
      setRemoteUpdatedNotice(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const nextReason = parseConflictReason(err);
        let fresh: EpisodeDetail | null;
        try {
          fresh = await fetchEpisodeDetail(action.episodeId, undefined, { includePreview: false });
        } catch {
          fresh = null;
        }
        setConflictDialogState({ action, serverEpisode: fresh, reason: nextReason });
      } else {
        setConflictDialogState(null);
        setErrorMessage(err instanceof Error ? err.message : "Failed to overwrite edit");
      }
    } finally {
      setIsResolvingConflict(false);
    }
  }, [
    applyEpisodeDeletionState,
    applyInPlaceEditResult,
    applyStructuralEditResult,
    conflictDialogState,
    playbackStore,
    setErrorMessage,
    setRemoteUpdatedNotice,
  ]);

  const handleSkipConflictHistory = useCallback(async () => {
    if (!conflictDialogState) {
      return;
    }
    const { action } = conflictDialogState;
    if (action.kind !== "undo" && action.kind !== "redo") {
      return;
    }
    setIsResolvingConflict(true);
    setErrorMessage("");
    try {
      const nextHistory = await skipHistoryConflict(action.datasetId, action.kind);
      setHistoryState(nextHistory);
      await refreshAfterConflict(action.datasetId, []);
      setDraftSyncRevision((prev) => prev + 1);
      setConflictDialogState(null);
    } catch (err) {
      setConflictDialogState(null);
      setErrorMessage(err instanceof Error ? err.message : "Failed to skip history conflict");
    } finally {
      setIsResolvingConflict(false);
    }
  }, [conflictDialogState, refreshAfterConflict, setDraftSyncRevision, setErrorMessage, setHistoryState]);

  return {
    conflictDialogState,
    setConflictDialogState,
    isResolvingConflict,
    handleEditFailure,
    handleAdoptConflictLatest,
    handleOverwriteConflict,
    handleSkipConflictHistory,
  };
}
