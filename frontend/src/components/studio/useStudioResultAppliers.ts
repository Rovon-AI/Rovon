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
import { getEpisodeIdAfterDeletion } from "./episodeDeleteNavigation";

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

  const applyEpisodeDeletionState = useCallback(
    (
      episodeId: string,
      deleted: boolean,
      history?: EditHistoryState | null,
      version?: number,
    ) => {
      const prevSummary = allEpisodes.find((ep) => ep.id === episodeId);
      const wasDeleted =
        prevSummary?.is_deleted ??
        (episodeDetailRef.current?.id === episodeId ? episodeDetailRef.current.is_deleted : undefined);

      const existing = episodeDetailCacheRef.current.get(episodeId);
      if (existing) {
        episodeDetailCacheRef.current.set(episodeId, {
          ...existing,
          is_deleted: deleted,
          version: version ?? existing.version,
          history: history ?? existing.history,
        });
      }

      if (wasDeleted !== undefined && wasDeleted !== deleted) {
        setActiveEpisodeCount((count) => Math.max(0, count + (deleted ? -1 : 1)));
        setDeletedEpisodeCount((count) => Math.max(0, count + (deleted ? 1 : -1)));
        if (!showDeleted) {
          setTotalMatchingCount((count) => Math.max(0, count + (deleted ? -1 : 1)));
        }
      }

      setAllEpisodes((prev) =>
        prev.map((ep) =>
          ep.id === episodeId ? { ...ep, is_deleted: deleted, version: version ?? ep.version } : ep,
        ),
      );
      setEpisodeDetail((prev) => {
        if (!prev || prev.id !== episodeId) return prev;
        const updated = {
          ...prev,
          is_deleted: deleted,
          version: version ?? prev.version,
          history: history ?? prev.history,
        };
        episodeDetailRef.current = updated;
        return updated;
      });
      if (selectedEpisodeIdRef.current === episodeId) setRemoteUpdatedNotice(false);
      if (history) setHistoryState(history);
      if (deleted && selectedEpisodeIdRef.current === episodeId) {
        const nextEpisodeId = getEpisodeIdAfterDeletion(allEpisodes, episodeId);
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

  return {
    applyInPlaceEditResult,
    applyStructuralEditResult,
    applyEpisodeDeletionState,
  };
}
