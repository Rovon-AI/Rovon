"use client";

import { useEffect, useMemo, useRef } from "react";
import { fetchEpisodeDetail, isAbortError } from "@/lib/api";
import type { LruCache } from "@/lib/lruCache";
import {
  ADJACENT_PRELOAD_DELAY_MS,
  SECONDARY_PRELOAD_DELAY_MS,
  type VideoPreloadPool,
} from "@/lib/videoPreloadPool";
import type { EpisodeDetail, EpisodeSummary } from "@/types/ticklab";

interface NeighborTiers {
  adjacentIds: string[];
  secondaryIds: string[];
}

function getNeighborTiers(
  visibleEpisodes: EpisodeSummary[],
  selectedEpisodeId: string,
): NeighborTiers {
  const currentIdx = visibleEpisodes.findIndex((ep) => ep.id === selectedEpisodeId);
  if (currentIdx < 0) {
    return { adjacentIds: [], secondaryIds: [] };
  }

  const seen = new Set<string>([selectedEpisodeId]);
  const pickAt = (offset: number): string | null => {
    const candidate = visibleEpisodes[currentIdx + offset];
    if (!candidate || seen.has(candidate.id)) {
      return null;
    }
    seen.add(candidate.id);
    return candidate.id;
  };

  const adjacentIds = [pickAt(1), pickAt(-1)].filter((id): id is string => id !== null);
  const secondaryIds = [pickAt(2), pickAt(-2)].filter((id): id is string => id !== null);
  return { adjacentIds, secondaryIds };
}

interface UseEpisodePrefetchOptions {
  visibleEpisodes: EpisodeSummary[];
  selectedEpisodeId: string;
  selectedDatasetId: string;
  scanRevision: number;
  hasCurrentDetail: boolean;
  isCurrentEpisodeVideosReady: boolean;
  episodeDetailCacheRef: React.RefObject<LruCache<string, EpisodeDetail>>;
  videoPool: VideoPreloadPool;
}

/**
 * Prefetches metadata and video buffers for surrounding episodes (i+1, i-1, i+2, i-2)
 * using a strict priority schedule so background preloads never starve the active player
 * under HTTP/1.1's 6-connection per-origin limit.
 */
export function useEpisodePrefetch({
  visibleEpisodes,
  selectedEpisodeId,
  selectedDatasetId,
  scanRevision,
  hasCurrentDetail,
  isCurrentEpisodeVideosReady,
  episodeDetailCacheRef,
  videoPool,
}: UseEpisodePrefetchOptions): void {
  const inFlightMetadataRef = useRef<Map<string, Promise<EpisodeDetail | null>>>(new Map());

  const { adjacentIds, secondaryIds } = useMemo(
    () => getNeighborTiers(visibleEpisodes, selectedEpisodeId),
    [visibleEpisodes, selectedEpisodeId],
  );
  const adjacentKey = adjacentIds.join(",");
  const secondaryKey = secondaryIds.join(",");

  const ensureEpisodeDetail = (
    episodeId: string,
    signal: AbortSignal,
  ): Promise<EpisodeDetail | null> => {
    const cached = episodeDetailCacheRef.current.get(episodeId);
    if (cached) {
      return Promise.resolve(cached);
    }

    const existingPromise = inFlightMetadataRef.current.get(episodeId);
    if (existingPromise) {
      return existingPromise;
    }

    const requestPromise = fetchEpisodeDetail(episodeId, signal)
      .then((detail) => {
        if (!signal.aborted) {
          episodeDetailCacheRef.current.set(episodeId, detail);
          return detail;
        }
        return null;
      })
      .catch((err) => {
        if (!isAbortError(err)) {
          // Non-fatal background prefetch error; episode will still load on explicit click.
        }
        return null;
      })
      .finally(() => {
        inFlightMetadataRef.current.delete(episodeId);
      });

    inFlightMetadataRef.current.set(episodeId, requestPromise);
    return requestPromise;
  };

  // 1. Metadata prefetch for [i+1, i-1, i+2, i-2] once the current episode's detail is resolved.
  useEffect(() => {
    if (!selectedDatasetId || !selectedEpisodeId || !hasCurrentDetail) {
      return;
    }
    const orderedIds = [...adjacentIds, ...secondaryIds];
    if (orderedIds.length === 0) {
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const runMetadataPrefetch = async () => {
      for (const episodeId of orderedIds) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        if (episodeDetailCacheRef.current.has(episodeId)) {
          continue;
        }
        await ensureEpisodeDetail(episodeId, controller.signal);
      }
    };

    void runMetadataPrefetch();
    return () => {
      cancelled = true;
      controller.abort();
    };
    // adjacentKey & secondaryKey capture ordered neighbor identity without re-running on unrelated list fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDatasetId, selectedEpisodeId, scanRevision, hasCurrentDetail, adjacentKey, secondaryKey]);

  // 2. Priority-gated video preloading: starts ONLY after Priority 1 (active episode cameras) is ready.
  useEffect(() => {
    if (!selectedDatasetId || !selectedEpisodeId || !isCurrentEpisodeVideosReady) {
      return;
    }
    if (adjacentIds.length === 0 && secondaryIds.length === 0) {
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const preloadTier = async (tierIds: string[]) => {
      for (const episodeId of tierIds) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        const detail = await ensureEpisodeDetail(episodeId, controller.signal);
        if (!detail || cancelled || controller.signal.aborted) {
          return;
        }
        videoPool.preloadEpisode(detail, scanRevision);
      }
    };

    // Priority 2: i+1, i-1 after 200ms
    const adjacentTimerId = window.setTimeout(() => {
      void preloadTier(adjacentIds);
    }, ADJACENT_PRELOAD_DELAY_MS);

    // Priority 3: i+2, i-2 after an additional 300ms (500ms total)
    const secondaryTimerId = window.setTimeout(() => {
      void preloadTier(secondaryIds);
    }, ADJACENT_PRELOAD_DELAY_MS + SECONDARY_PRELOAD_DELAY_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(adjacentTimerId);
      window.clearTimeout(secondaryTimerId);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedDatasetId,
    selectedEpisodeId,
    scanRevision,
    isCurrentEpisodeVideosReady,
    adjacentKey,
    secondaryKey,
    videoPool,
  ]);
}
