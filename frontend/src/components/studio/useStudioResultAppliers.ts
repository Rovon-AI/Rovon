import { useCallback } from "react";
import { fetchEpisodeDetail } from "@/lib/api";
import { detailToEpisodeSummary } from "@/lib/clipPlayback";
import type { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import type {
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
} from "@/types/rovon";
import {
  getEpisodeIdAfterBulkDeletion,
} from "./episodeDeleteNavigation";

interface UseStudioResultAppliersParams {
  allEpisodes: EpisodeSummary[];
  showDeleted: boolean;
  playbackStore: PlaybackStore;
  selectedEpisodeIdRef: React.RefObject<string>;
  episodeDetailRef: React.RefObject<EpisodeDetail | null>;
  scanRevisionRef: React.RefObject<number>;
  episodeDetailCacheRef: React.RefObject<LruCache<string, EpisodeDetail>>;
  clearPendingNavigation: () => void;
  selectEpisodeImmediate: (
    episodeId: string,
    options?: { suppressAutoPlay?: boolean; debounceMedia?: boolean },
  ) => void;
  silentlySyncDatasetWindow: (datasetId: string, preferredEpisodeId?: string) => Promise<void>;
  setAllEpisodes: React.Dispatch<React.SetStateAction<EpisodeSummary[]>>;
  setSelectedEpisodeId: React.Dispatch<React.SetStateAction<string>>;
  setEpisodeDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setCommittedMediaDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setHistoryState: React.Dispatch<React.SetStateAction<EditHistoryState | null>>;
  setRemoteUpdatedNotice: React.Dispatch<React.SetStateAction<boolean>>;
  setActiveEpisodeCount: React.Dispatch<React.SetStateAction<number>>;
  setDeletedEpisodeCount: React.Dispatch<React.SetStateAction<number>>;
  setTotalMatchingCount: React.Dispatch<React.SetStateAction<number>>;
}

export function useStudioResultAppliers({
  allEpisodes,
  showDeleted,
  playbackStore,
  selectedEpisodeIdRef,
  episodeDetailRef,
  scanRevisionRef,
  episodeDetailCacheRef,
  clearPendingNavigation,
  selectEpisodeImmediate,
  silentlySyncDatasetWindow,
  setAllEpisodes,
  setSelectedEpisodeId,
  setEpisodeDetail,
  setCommittedMediaDetail,
  setHistoryState,
  setRemoteUpdatedNotice,
  setActiveEpisodeCount,
  setDeletedEpisodeCount,
  setTotalMatchingCount,
}: UseStudioResultAppliersParams) {
  const applyInPlaceEditResult = useCallback(
    async (
      result: EditMutationResult,
      options: {
        preservePlayback: boolean;
        frameBeforeEdit: number;
        trimStartOffset?: number;
        resetFrameToZero?: boolean;
      },
    ) => {
      clearPendingNavigation();
      const targetId = result.selected_episode_id ?? episodeDetailRef.current?.id ?? "";
      const detail =
        result.episode_detail ??
        (targetId ? await fetchEpisodeDetail(targetId, undefined, { includePreview: false }) : null);
      setHistoryState(result.history);
      if (!detail) return;

      episodeDetailCacheRef.current.set(detail.id, detail);
      setAllEpisodes((prev) =>
        prev.map((ep) => (ep.id === detail.id ? detailToEpisodeSummary(detail) : ep)),
      );
      episodeDetailRef.current = detail;
      setRemoteUpdatedNotice(false);
      setEpisodeDetail(detail);
      setCommittedMediaDetail(detail);
      playbackStore.setEpisode(detail, {
        preservePlayback: options.preservePlayback,
        frameBeforeEdit: options.frameBeforeEdit,
        trimStartOffset: options.trimStartOffset,
        resetFrame: options.resetFrameToZero,
        cacheVersion: scanRevisionRef.current,
      });
    },
    [
      clearPendingNavigation,
      episodeDetailCacheRef,
      episodeDetailRef,
      playbackStore,
      scanRevisionRef,
      setAllEpisodes,
      setCommittedMediaDetail,
      setEpisodeDetail,
      setHistoryState,
      setRemoteUpdatedNotice,
    ],
  );

  const applyStructuralEditResult = useCallback(
    async (result: EditMutationResult, options: { pauseAtStart: boolean }) => {
      clearPendingNavigation();
      episodeDetailCacheRef.current.clear();
      setHistoryState(result.history);
      const nextId = result.selected_episode_id ?? "";
      const resolvedDetail =
        result.episode_detail ??
        (nextId ? await fetchEpisodeDetail(nextId, undefined, { includePreview: false }) : null);

      if (resolvedDetail) {
        episodeDetailCacheRef.current.set(resolvedDetail.id, resolvedDetail);
        selectedEpisodeIdRef.current = resolvedDetail.id;
        episodeDetailRef.current = resolvedDetail;
        setRemoteUpdatedNotice(false);
        setSelectedEpisodeId(resolvedDetail.id);
        setEpisodeDetail(resolvedDetail);
        setCommittedMediaDetail(resolvedDetail);
        playbackStore.setEpisode(resolvedDetail, {
          resetFrame: true,
          suppressAutoPlay: options.pauseAtStart,
          cacheVersion: scanRevisionRef.current,
        });
      }

      void silentlySyncDatasetWindow(result.dataset_id, nextId || undefined);
    },
    [
      clearPendingNavigation,
      episodeDetailCacheRef,
      episodeDetailRef,
      playbackStore,
      scanRevisionRef,
      selectedEpisodeIdRef,
      setCommittedMediaDetail,
      setEpisodeDetail,
      setHistoryState,
      setRemoteUpdatedNotice,
      setSelectedEpisodeId,
      silentlySyncDatasetWindow,
    ],
  );

  const applyBulkEpisodeDeletionState = useCallback(
    (
      episodeIds: readonly string[],
      deleted: boolean,
      history?: EditHistoryState | null,
      versionsById?: ReadonlyMap<string, number>,
    ) => {
      if (episodeIds.length === 0) return;
      const targetSet = new Set(episodeIds);

      let toggledCount = 0;
      const summaryById = new Map(allEpisodes.map((ep) => [ep.id, ep]));
      for (const episodeId of targetSet) {
        const prevSummary = summaryById.get(episodeId);
        const wasDeleted =
          prevSummary?.is_deleted ??
          (episodeDetailRef.current?.id === episodeId
            ? episodeDetailRef.current.is_deleted
            : undefined);
        if (wasDeleted !== undefined && wasDeleted !== deleted) {
          toggledCount += 1;
        }

        const existing = episodeDetailCacheRef.current.get(episodeId);
        if (existing) {
          episodeDetailCacheRef.current.set(episodeId, {
            ...existing,
            is_deleted: deleted,
            version:
              versionsById?.get(episodeId) ??
              (existing.version !== undefined ? existing.version + 1 : undefined),
            history: history ?? existing.history,
          });
        }
      }

      if (toggledCount > 0) {
        setActiveEpisodeCount((count) => Math.max(0, count + (deleted ? -toggledCount : toggledCount)));
        setDeletedEpisodeCount((count) => Math.max(0, count + (deleted ? toggledCount : -toggledCount)));
        if (!showDeleted) {
          setTotalMatchingCount((count) => Math.max(0, count + (deleted ? -toggledCount : toggledCount)));
        }
      }

      setAllEpisodes((prev) =>
        prev.map((ep) =>
          targetSet.has(ep.id)
            ? {
                ...ep,
                is_deleted: deleted,
                version:
                  versionsById?.get(ep.id) ??
                  (ep.version !== undefined ? ep.version + 1 : undefined),
              }
            : ep,
        ),
      );
      setEpisodeDetail((prev) => {
        if (!prev || !targetSet.has(prev.id)) return prev;
        const updated = {
          ...prev,
          is_deleted: deleted,
          version:
            versionsById?.get(prev.id) ??
            (prev.version !== undefined ? prev.version + 1 : undefined),
          history: history ?? prev.history,
        };
        episodeDetailRef.current = updated;
        return updated;
      });
      if (targetSet.has(selectedEpisodeIdRef.current)) setRemoteUpdatedNotice(false);
      if (history) setHistoryState(history);
      if (deleted && targetSet.has(selectedEpisodeIdRef.current)) {
        const nextEpisodeId = getEpisodeIdAfterBulkDeletion(
          allEpisodes,
          selectedEpisodeIdRef.current,
          targetSet,
        );
        if (nextEpisodeId) selectEpisodeImmediate(nextEpisodeId);
      }
    },
    [
      allEpisodes,
      episodeDetailCacheRef,
      episodeDetailRef,
      selectEpisodeImmediate,
      selectedEpisodeIdRef,
      setActiveEpisodeCount,
      setAllEpisodes,
      setDeletedEpisodeCount,
      setEpisodeDetail,
      setHistoryState,
      setRemoteUpdatedNotice,
      setTotalMatchingCount,
      showDeleted,
    ],
  );

  const applyEpisodeDeletionState = useCallback(
    (
      episodeId: string,
      deleted: boolean,
      history?: EditHistoryState | null,
      version?: number,
    ) => {
      applyBulkEpisodeDeletionState(
        [episodeId],
        deleted,
        history,
        version !== undefined ? new Map([[episodeId, version]]) : undefined,
      );
    },
    [applyBulkEpisodeDeletionState],
  );

  return {
    applyInPlaceEditResult,
    applyStructuralEditResult,
    applyEpisodeDeletionState,
    applyBulkEpisodeDeletionState,
  };
}
