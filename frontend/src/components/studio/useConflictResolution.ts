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
  updateEpisodeTask,
} from "@/lib/api";
import type { PendingConflictAction } from "@/lib/collaboration";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { PlaybackStore } from "@/lib/playbackStore";
import type {
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  PresenceParticipant,
} from "@/types/rovon";

interface UseConflictResolutionParams {
  selectedDatasetId: string;
  showConflictModal: boolean;
  playbackStore: PlaybackStore;
  refreshPresence: () => Promise<void>;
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

export function useConflictResolution({
  selectedDatasetId,
  showConflictModal,
  playbackStore,
  refreshPresence,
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

  const formatLockedError = useCallback(
    (err: ApiError): string => {
      const lockedBy = err.detailPayload?.locked_by as PresenceParticipant | undefined;
      if (lockedBy && lockedBy.display_name && lockedBy.username) {
        return formatMessage(messages.studio.collaboration.lockedApiError, {
          name: lockedBy.display_name,
          username: lockedBy.username,
        });
      }
      return err.message;
    },
    [messages.studio.collaboration.lockedApiError],
  );

  const handleEditFailure = useCallback(
    async (
      err: unknown,
      fallbackMessage: string,
      pendingAction: PendingConflictAction,
      affectedIds: string[],
    ) => {
      if (err instanceof ApiError && err.status === 423) {
        void refreshPresence();
        setErrorMessage(formatLockedError(err));
        return;
      }
      if (err instanceof ApiError && err.status === 409 && selectedDatasetId) {
        if (!showConflictModal) {
          void refreshAfterConflict(selectedDatasetId, affectedIds);
          setErrorMessage(messages.studio.collaboration.conflictAutoSyncedNotice);
          return;
        }
        let serverEpisode: EpisodeDetail | null = null;
        if ("episodeId" in pendingAction && pendingAction.episodeId) {
          try {
            serverEpisode = await fetchEpisodeDetail(pendingAction.episodeId, undefined, {
              includePreview: false,
            });
          } catch {
            serverEpisode = null;
          }
        }
        setConflictDialogState({ action: pendingAction, serverEpisode });
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : fallbackMessage);
    },
    [
      formatLockedError,
      messages.studio.collaboration.conflictAutoSyncedNotice,
      refreshAfterConflict,
      refreshPresence,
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
        : action.kind === "merge" || action.kind === "bulk_delete"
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
    if (!("episodeId" in action) || !serverEpisode) {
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
        let fresh: EpisodeDetail | null = null;
        try {
          fresh = await fetchEpisodeDetail(action.episodeId, undefined, { includePreview: false });
        } catch {
          fresh = null;
        }
        setConflictDialogState({ action, serverEpisode: fresh });
      } else if (err instanceof ApiError && err.status === 423) {
        setConflictDialogState(null);
        void refreshPresence();
        setErrorMessage(formatLockedError(err));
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
    formatLockedError,
    playbackStore,
    refreshPresence,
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
      setConflictDialogState(null);
    } catch (err) {
      setConflictDialogState(null);
      setErrorMessage(err instanceof Error ? err.message : "Failed to skip history conflict");
    } finally {
      setIsResolvingConflict(false);
    }
  }, [conflictDialogState, refreshAfterConflict, setErrorMessage, setHistoryState]);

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
