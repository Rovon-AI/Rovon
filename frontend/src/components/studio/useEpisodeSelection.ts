import { useCallback, useRef } from "react";
import { fetchEpisodeDetail, isAbortError } from "@/lib/api";
import { getClipsSignature } from "@/lib/clipPlayback";
import type { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { SpritePreviewStore } from "@/lib/spritePreviewStore";
import type { TelemetryBlockStore } from "@/lib/telemetryBlockStore";
import type {
  CameraInfo,
  EditHistoryState,
  EpisodeDetail,
  EpisodeSummary,
} from "@/types/rovon";

const EPISODE_NAV_DEBOUNCE_MS = 80;
const PREFETCH_NEIGHBOR_OFFSETS = [-1, 1, 2] as const;

interface UseEpisodeSelectionParams {
  selectedDatasetIdRef: React.RefObject<string>;
  datasetCamerasRef: React.RefObject<CameraInfo[]>;
  selectedEpisodeIdRef: React.RefObject<string>;
  episodeDetailRef: React.RefObject<EpisodeDetail | null>;
  committedMediaDetailRef: React.RefObject<EpisodeDetail | null>;
  visibleEpisodesRef: React.RefObject<EpisodeSummary[]>;
  allEpisodesRef: React.RefObject<EpisodeSummary[]>;
  scanRevisionRef: React.RefObject<number>;
  episodeDetailCacheRef: React.RefObject<LruCache<string, EpisodeDetail>>;
  playbackStoreRef: React.RefObject<PlaybackStore>;
  spritePreviewStore: SpritePreviewStore;
  telemetryBlockStore: TelemetryBlockStore;
  setSelectedEpisodeId: React.Dispatch<React.SetStateAction<string>>;
  setEpisodeDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setCommittedMediaDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setHistoryState: React.Dispatch<React.SetStateAction<EditHistoryState | null>>;
  setErrorMessage: React.Dispatch<React.SetStateAction<string>>;
}

export function useEpisodeSelection({
  selectedDatasetIdRef,
  datasetCamerasRef,
  selectedEpisodeIdRef,
  episodeDetailRef,
  committedMediaDetailRef,
  visibleEpisodesRef,
  allEpisodesRef,
  scanRevisionRef,
  episodeDetailCacheRef,
  playbackStoreRef,
  spritePreviewStore,
  telemetryBlockStore,
  setSelectedEpisodeId,
  setEpisodeDetail,
  setCommittedMediaDetail,
  setHistoryState,
  setErrorMessage,
}: UseEpisodeSelectionParams) {
  const pendingMediaTimerRef = useRef<number | null>(null);
  const pendingFallbackAbortRef = useRef<AbortController | null>(null);
  const prefetchControllersRef = useRef<AbortController[]>([]);

  const cancelNeighborPrefetch = useCallback(() => {
    for (const controller of prefetchControllersRef.current) {
      controller.abort();
    }
    prefetchControllersRef.current = [];
  }, []);

  const clearPendingNavigation = useCallback(() => {
    if (pendingMediaTimerRef.current !== null) {
      window.clearTimeout(pendingMediaTimerRef.current);
      pendingMediaTimerRef.current = null;
    }
    if (pendingFallbackAbortRef.current !== null) {
      pendingFallbackAbortRef.current.abort();
      pendingFallbackAbortRef.current = null;
    }
    cancelNeighborPrefetch();
  }, [cancelNeighborPrefetch]);

  const scheduleNeighborPrefetch = useCallback(
    (centerId: string) => {
      cancelNeighborPrefetch();
      const list = visibleEpisodesRef.current;
      const centerIdx = list.findIndex((ep) => ep.id === centerId);
      if (centerIdx < 0) {
        return;
      }

      for (const offset of PREFETCH_NEIGHBOR_OFFSETS) {
        const neighbor = list[centerIdx + offset];
        if (!neighbor || episodeDetailCacheRef.current.get(neighbor.id)) {
          continue;
        }
        const controller = new AbortController();
        prefetchControllersRef.current.push(controller);
        fetchEpisodeDetail(neighbor.id, controller.signal, { includePreview: false })
          .then((detail) => {
            if (!controller.signal.aborted) {
              episodeDetailCacheRef.current.set(detail.id, detail);
            }
          })
          .catch(() => {
            // Neighbor prefetch is best-effort; ignore aborts and transient errors.
          });
      }
    },
    [cancelNeighborPrefetch, episodeDetailCacheRef, visibleEpisodesRef],
  );

  // Ref-driven selector: during arrow-key holds only the sidebar highlight updates synchronously;
  // heavy inspector/media/prefetch state waits until navigation pauses.
  const selectEpisodeImmediate = useCallback(
    (episodeId: string, options?: { suppressAutoPlay?: boolean; debounceMedia?: boolean }) => {
      const alreadySettled =
        episodeId === selectedEpisodeIdRef.current &&
        episodeDetailRef.current?.id === episodeId &&
        pendingMediaTimerRef.current === null;
      if (alreadySettled) {
        return;
      }

      clearPendingNavigation();
      const store = playbackStoreRef.current;
      store.pauseForEpisodeSwitch();

      selectedEpisodeIdRef.current = episodeId;
      setSelectedEpisodeId(episodeId);

      if (!episodeId) {
        spritePreviewStore.clearAllScrubPreviews();
        telemetryBlockStore.clearScrubTelemetry();
        episodeDetailRef.current = null;
        setEpisodeDetail(null);
        setCommittedMediaDetail(null);
        store.setEpisode(null);
        return;
      }

      if (options?.debounceMedia) {
        const targetSummary =
          visibleEpisodesRef.current.find((ep) => ep.id === episodeId) ??
          allEpisodesRef.current.find((ep) => ep.id === episodeId);
        if (targetSummary) {
          spritePreviewStore.showScrubPreview(
            selectedDatasetIdRef.current,
            datasetCamerasRef.current,
            targetSummary,
            scanRevisionRef.current,
          );
          telemetryBlockStore.showScrubTelemetry(
            selectedDatasetIdRef.current,
            targetSummary,
            scanRevisionRef.current,
          );
        }
      } else {
        spritePreviewStore.clearAllScrubPreviews();
        telemetryBlockStore.clearScrubTelemetry();
      }

      const commitResolvedDetail = (detail: EpisodeDetail) => {
        if (selectedEpisodeIdRef.current !== detail.id) {
          return;
        }
        const prevMedia = committedMediaDetailRef.current;
        const isSameMediaEpisode =
          prevMedia !== null &&
          prevMedia.id === detail.id &&
          getClipsSignature(prevMedia.clips) === getClipsSignature(detail.clips);
        if (isSameMediaEpisode) {
          spritePreviewStore.clearAllScrubPreviews();
          telemetryBlockStore.clearScrubTelemetry();
        } else {
          spritePreviewStore.endScrubbing();
          telemetryBlockStore.endScrubbing();
        }
        episodeDetailRef.current = detail;
        setEpisodeDetail(detail);
        setHistoryState(detail.history);
        setCommittedMediaDetail(detail);
        playbackStoreRef.current.setEpisode(detail, {
          resetFrame: true,
          suppressAutoPlay: options?.suppressAutoPlay,
          cacheVersion: scanRevisionRef.current,
        });
        scheduleNeighborPrefetch(detail.id);
      };

      const cached = episodeDetailCacheRef.current.get(episodeId);
      if (cached) {
        if (options?.debounceMedia) {
          store.previewEpisodeMeta(cached);
          pendingMediaTimerRef.current = window.setTimeout(() => {
            pendingMediaTimerRef.current = null;
            commitResolvedDetail(cached);
          }, EPISODE_NAV_DEBOUNCE_MS);
          return;
        }
        commitResolvedDetail(cached);
        return;
      }

      const controller = new AbortController();
      pendingFallbackAbortRef.current = controller;
      const loadFallback = () => {
        fetchEpisodeDetail(episodeId, controller.signal, { includePreview: false })
          .then((detail) => {
            if (!controller.signal.aborted) {
              episodeDetailCacheRef.current.set(detail.id, detail);
              commitResolvedDetail(detail);
            }
          })
          .catch((err) => {
            if (!controller.signal.aborted && !isAbortError(err)) {
              setErrorMessage(err instanceof Error ? err.message : "Failed to load episode");
            }
          });
      };

      if (options?.debounceMedia) {
        store.previewEpisodeMeta(null);
        pendingMediaTimerRef.current = window.setTimeout(() => {
          pendingMediaTimerRef.current = null;
          if (!controller.signal.aborted && selectedEpisodeIdRef.current === episodeId) {
            loadFallback();
          }
        }, EPISODE_NAV_DEBOUNCE_MS);
      } else {
        loadFallback();
      }
    },
    [
      allEpisodesRef,
      clearPendingNavigation,
      committedMediaDetailRef,
      datasetCamerasRef,
      episodeDetailCacheRef,
      episodeDetailRef,
      playbackStoreRef,
      scanRevisionRef,
      scheduleNeighborPrefetch,
      selectedDatasetIdRef,
      selectedEpisodeIdRef,
      setCommittedMediaDetail,
      setEpisodeDetail,
      setErrorMessage,
      setHistoryState,
      setSelectedEpisodeId,
      spritePreviewStore,
      telemetryBlockStore,
      visibleEpisodesRef,
    ],
  );

  return {
    clearPendingNavigation,
    scheduleNeighborPrefetch,
    selectEpisodeImmediate,
  };
}
