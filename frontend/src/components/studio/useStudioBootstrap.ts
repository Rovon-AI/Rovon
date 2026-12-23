import { useCallback, useEffect, useRef } from "react";
import {
  ApiError,
  fetchEpisodeDetail,
  fetchPaginatedDatasetEpisodes,
  fetchWorkspaceBootstrap,
  isAbortError,
} from "@/lib/api";
import type { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { SpritePreviewStore } from "@/lib/spritePreviewStore";
import type { TelemetryBlockStore } from "@/lib/telemetryBlockStore";
import { recordRecentDataset } from "@/lib/workspacePreferences";
import type {
  CameraInfo,
  DatasetSummary,
  EditHistoryState,
  EpisodeDetail,
  EpisodeSummary,
  PaginatedDatasetEpisodesResponse,
  TeamPermissions,
  TeamSummary,
} from "@/types/rovon";

const SELECTED_TEAM_STORAGE_KEY = "rovon.selected_team_id";
const EPISODE_PAGE_SIZE = 200;

interface UseStudioBootstrapParams {
  initialDatasetId: string;
  initialEpisodeId?: string;
  currentUserId: string;
  selectedDatasetId: string;
  debouncedSearchQuery: string;
  showDeleted: boolean;
  scanRevision: number;
  hasMoreEpisodes: boolean;
  isLoadingDataset: boolean;
  selectedTeamIdRef: React.RefObject<string>;
  selectedEpisodeIdRef: React.RefObject<string>;
  episodeDetailRef: React.RefObject<EpisodeDetail | null>;
  allEpisodesLengthRef: React.RefObject<number>;
  isLoadingMoreRef: React.RefObject<boolean>;
  scanRevisionRef: React.RefObject<number>;
  episodeDetailCacheRef: React.RefObject<LruCache<string, EpisodeDetail>>;
  playbackStoreRef: React.RefObject<PlaybackStore>;
  spritePreviewStore: SpritePreviewStore;
  telemetryBlockStore: TelemetryBlockStore;
  clearPendingNavigation: () => void;
  scheduleNeighborPrefetch: (centerId: string) => void;
  selectEpisodeImmediate: (
    episodeId: string,
    options?: { suppressAutoPlay?: boolean; debounceMedia?: boolean },
  ) => void;
  setTeams: React.Dispatch<React.SetStateAction<TeamSummary[]>>;
  setSelectedTeamId: React.Dispatch<React.SetStateAction<string>>;
  setSelectedTeamPermissions: React.Dispatch<React.SetStateAction<TeamPermissions | null>>;
  setDatasetNotFound: React.Dispatch<React.SetStateAction<boolean>>;
  setDatasets: React.Dispatch<React.SetStateAction<DatasetSummary[]>>;
  setSelectedDatasetId: React.Dispatch<React.SetStateAction<string>>;
  setDatasetCameras: React.Dispatch<React.SetStateAction<CameraInfo[]>>;
  setAllEpisodes: React.Dispatch<React.SetStateAction<EpisodeSummary[]>>;
  setTotalMatchingCount: React.Dispatch<React.SetStateAction<number>>;
  setActiveEpisodeCount: React.Dispatch<React.SetStateAction<number>>;
  setDeletedEpisodeCount: React.Dispatch<React.SetStateAction<number>>;
  setHasMoreEpisodes: React.Dispatch<React.SetStateAction<boolean>>;
  setIsLoadingMoreEpisodes: React.Dispatch<React.SetStateAction<boolean>>;
  setSelectedEpisodeId: React.Dispatch<React.SetStateAction<string>>;
  setEpisodeDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setCommittedMediaDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setHistoryState: React.Dispatch<React.SetStateAction<EditHistoryState | null>>;
  setSelectedMergeIds: React.Dispatch<React.SetStateAction<string[]>>;
  setIsLoadingDataset: React.Dispatch<React.SetStateAction<boolean>>;
  setErrorMessage: React.Dispatch<React.SetStateAction<string>>;
}

export function useStudioBootstrap({
  initialDatasetId,
  initialEpisodeId,
  currentUserId,
  selectedDatasetId,
  debouncedSearchQuery,
  showDeleted,
  scanRevision,
  hasMoreEpisodes,
  isLoadingDataset,
  selectedTeamIdRef,
  selectedEpisodeIdRef,
  episodeDetailRef,
  allEpisodesLengthRef,
  isLoadingMoreRef,
  scanRevisionRef,
  episodeDetailCacheRef,
  playbackStoreRef,
  spritePreviewStore,
  telemetryBlockStore,
  clearPendingNavigation,
  scheduleNeighborPrefetch,
  selectEpisodeImmediate,
  setTeams,
  setSelectedTeamId,
  setSelectedTeamPermissions,
  setDatasetNotFound,
  setDatasets,
  setSelectedDatasetId,
  setDatasetCameras,
  setAllEpisodes,
  setTotalMatchingCount,
  setActiveEpisodeCount,
  setDeletedEpisodeCount,
  setHasMoreEpisodes,
  setIsLoadingMoreEpisodes,
  setSelectedEpisodeId,
  setEpisodeDetail,
  setCommittedMediaDetail,
  setHistoryState,
  setSelectedMergeIds,
  setIsLoadingDataset,
  setErrorMessage,
}: UseStudioBootstrapParams) {
  const teamBootstrapAbortRef = useRef<AbortController | null>(null);
  const loadMoreAbortRef = useRef<AbortController | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  const bootstrapCompletedRef = useRef<boolean>(false);
  const skipNextPageFetchKeyRef = useRef<string | null>(null);

  const teamStorageKey = `${SELECTED_TEAM_STORAGE_KEY}.${currentUserId}`;

  useEffect(() => {
    return () => {
      loadMoreAbortRef.current?.abort();
      teamBootstrapAbortRef.current?.abort();
    };
  }, []);

  const applyPagePayload = useCallback(
    (
      payload: PaginatedDatasetEpisodesResponse,
      options?: {
        preferredEpisodeId?: string;
        suppressAutoPlay?: boolean;
        cacheVersion?: number;
      },
    ) => {
      setDatasetCameras(payload.cameras);
      setAllEpisodes(payload.episodes);
      setTotalMatchingCount(payload.total_count);
      setActiveEpisodeCount(payload.active_count);
      setDeletedEpisodeCount(payload.deleted_count);
      setHasMoreEpisodes(payload.has_more);
      nextCursorRef.current = payload.next_cursor ?? null;
      setHistoryState(payload.history);
      setSelectedMergeIds([]);

      if (payload.initial_episode_detail) {
        episodeDetailCacheRef.current.set(
          payload.initial_episode_detail.id,
          payload.initial_episode_detail,
        );
      }

      const preferredId = options?.preferredEpisodeId;
      const initialId =
        preferredId && payload.episodes.some((ep) => ep.id === preferredId)
          ? preferredId
          : selectedEpisodeIdRef.current &&
              payload.episodes.some((ep) => ep.id === selectedEpisodeIdRef.current)
            ? selectedEpisodeIdRef.current
            : (payload.episodes[0]?.id ?? "");

      if (!initialId) {
        selectedEpisodeIdRef.current = "";
        episodeDetailRef.current = null;
        setSelectedEpisodeId("");
        setEpisodeDetail(null);
        setCommittedMediaDetail(null);
        playbackStoreRef.current.setEpisode(null);
        return;
      }

      const initialDetail =
        payload.initial_episode_detail?.id === initialId
          ? payload.initial_episode_detail
          : episodeDetailCacheRef.current.get(initialId);

      if (initialDetail) {
        selectedEpisodeIdRef.current = initialId;
        episodeDetailRef.current = initialDetail;
        setSelectedEpisodeId(initialId);
        setEpisodeDetail(initialDetail);
        setCommittedMediaDetail(initialDetail);
        playbackStoreRef.current.setEpisode(initialDetail, {
          resetFrame: true,
          suppressAutoPlay: options?.suppressAutoPlay,
          cacheVersion: options?.cacheVersion ?? scanRevisionRef.current,
        });
        scheduleNeighborPrefetch(initialId);
      } else {
        selectEpisodeImmediate(initialId, { suppressAutoPlay: options?.suppressAutoPlay });
      }
    },
    [
      episodeDetailCacheRef,
      episodeDetailRef,
      playbackStoreRef,
      scanRevisionRef,
      scheduleNeighborPrefetch,
      selectEpisodeImmediate,
      selectedEpisodeIdRef,
      setActiveEpisodeCount,
      setAllEpisodes,
      setCommittedMediaDetail,
      setDatasetCameras,
      setDeletedEpisodeCount,
      setEpisodeDetail,
      setHasMoreEpisodes,
      setHistoryState,
      setSelectedEpisodeId,
      setSelectedMergeIds,
      setTotalMatchingCount,
    ],
  );

  const applyBootstrapPayload = useCallback(
    (
      bootstrap: {
        teams: TeamSummary[];
        selected_team_id: string | null;
        selected_team_permissions: TeamPermissions | null;
        datasets: DatasetSummary[];
        selected_dataset_id: string | null;
        initial_page: PaginatedDatasetEpisodesResponse | null;
      },
      includeDeletedFlag: boolean,
      cacheVersion: number,
      preferredEpisodeId?: string,
    ) => {
      setTeams(bootstrap.teams);
      const nextTeamId = bootstrap.selected_team_id ?? "";
      selectedTeamIdRef.current = nextTeamId;
      setSelectedTeamId(nextTeamId);
      setSelectedTeamPermissions(bootstrap.selected_team_permissions);
      if (typeof window !== "undefined") {
        try {
          if (nextTeamId) {
            window.localStorage.setItem(teamStorageKey, nextTeamId);
          } else {
            window.localStorage.removeItem(teamStorageKey);
          }
        } catch {
          // Ignore storage errors in restricted environments.
        }
      }

      setDatasets(bootstrap.datasets);
      const chosenId = bootstrap.selected_dataset_id ?? "";
      if (chosenId && bootstrap.initial_page) {
        skipNextPageFetchKeyRef.current = `${chosenId}|${includeDeletedFlag}|${debouncedSearchQuery}|${cacheVersion}`;
        setSelectedDatasetId(chosenId);
        applyPagePayload(bootstrap.initial_page, { cacheVersion, preferredEpisodeId });
      } else {
        setSelectedDatasetId(chosenId);
        selectedEpisodeIdRef.current = "";
        episodeDetailRef.current = null;
        setSelectedEpisodeId("");
        setEpisodeDetail(null);
        setCommittedMediaDetail(null);
        setHistoryState(null);
        setDatasetCameras([]);
        setAllEpisodes([]);
        setTotalMatchingCount(0);
        setActiveEpisodeCount(0);
        setDeletedEpisodeCount(0);
        setHasMoreEpisodes(false);
        playbackStoreRef.current.setEpisode(null);
      }
    },
    [
      applyPagePayload,
      debouncedSearchQuery,
      episodeDetailRef,
      playbackStoreRef,
      selectedEpisodeIdRef,
      selectedTeamIdRef,
      setActiveEpisodeCount,
      setAllEpisodes,
      setCommittedMediaDetail,
      setDatasetCameras,
      setDatasets,
      setDeletedEpisodeCount,
      setEpisodeDetail,
      setHasMoreEpisodes,
      setHistoryState,
      setSelectedDatasetId,
      setSelectedEpisodeId,
      setSelectedTeamId,
      setSelectedTeamPermissions,
      setTeams,
      setTotalMatchingCount,
      teamStorageKey,
    ],
  );

  const loadTeamWorkspace = useCallback(
    async (nextTeamId?: string, preferredDatasetId?: string) => {
      teamBootstrapAbortRef.current?.abort();
      const controller = new AbortController();
      teamBootstrapAbortRef.current = controller;

      clearPendingNavigation();
      loadMoreAbortRef.current?.abort();
      episodeDetailCacheRef.current.clear();
      spritePreviewStore.reset();
      telemetryBlockStore.reset();
      setSelectedMergeIds([]);
      setIsLoadingDataset(true);
      setErrorMessage("");

      try {
        let bootstrap;
        try {
          bootstrap = await fetchWorkspaceBootstrap({
            teamId: nextTeamId || undefined,
            datasetId: preferredDatasetId,
            limit: EPISODE_PAGE_SIZE,
            includeDeleted: showDeleted,
            signal: controller.signal,
          });
        } catch (err) {
          if (err instanceof ApiError && err.status === 404 && nextTeamId) {
            if (typeof window !== "undefined") {
              try {
                window.localStorage.removeItem(teamStorageKey);
              } catch {
                // Ignore storage errors.
              }
            }
            bootstrap = await fetchWorkspaceBootstrap({
              limit: EPISODE_PAGE_SIZE,
              includeDeleted: showDeleted,
              signal: controller.signal,
            });
          } else {
            throw err;
          }
        }
        if (controller.signal.aborted) {
          return;
        }
        applyBootstrapPayload(bootstrap, showDeleted, scanRevisionRef.current);
      } catch (err) {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to switch team workspace");
        }
      } finally {
        if (!controller.signal.aborted) {
          setIsLoadingDataset(false);
        }
      }
    },
    [
      applyBootstrapPayload,
      clearPendingNavigation,
      episodeDetailCacheRef,
      scanRevisionRef,
      setErrorMessage,
      setIsLoadingDataset,
      setSelectedMergeIds,
      showDeleted,
      spritePreviewStore,
      teamStorageKey,
      telemetryBlockStore,
    ],
  );

  // Single-roundtrip startup bootstrap scoped to the requested datasetId.
  useEffect(() => {
    const controller = new AbortController();
    const initialIncludeDeleted = showDeleted;
    setIsLoadingDataset(true);
    setDatasetNotFound(false);
    setErrorMessage("");

    const runBootstrap = async () => {
      try {
        const bootstrap = await fetchWorkspaceBootstrap({
          datasetId: initialDatasetId,
          limit: EPISODE_PAGE_SIZE,
          includeDeleted: initialIncludeDeleted,
          signal: controller.signal,
        });
        if (controller.signal.aborted) {
          return;
        }
        if (bootstrap.selected_dataset_id !== initialDatasetId) {
          setDatasetNotFound(true);
          bootstrapCompletedRef.current = true;
          setIsLoadingDataset(false);
          return;
        }
        applyBootstrapPayload(bootstrap, initialIncludeDeleted, 0, initialEpisodeId);
        if (bootstrap.selected_team_id && bootstrap.selected_dataset_id) {
          recordRecentDataset(
            currentUserId,
            bootstrap.selected_team_id,
            bootstrap.selected_dataset_id,
          );
        }
        bootstrapCompletedRef.current = true;
        setIsLoadingDataset(false);
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
          setDatasetNotFound(true);
        } else if (!isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load dataset");
        }
        bootstrapCompletedRef.current = true;
        setIsLoadingDataset(false);
      }
    };

    void runBootstrap();

    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDatasetId]);

  // Load page 0 when dataset, showDeleted, search query, or scanRevision changes after bootstrap.
  useEffect(() => {
    if (!bootstrapCompletedRef.current && !selectedDatasetId) {
      return;
    }

    const pageKey = `${selectedDatasetId}|${showDeleted}|${debouncedSearchQuery}|${scanRevision}`;
    if (skipNextPageFetchKeyRef.current === pageKey) {
      skipNextPageFetchKeyRef.current = null;
      return;
    }

    clearPendingNavigation();
    loadMoreAbortRef.current?.abort();
    nextCursorRef.current = null;
    setIsLoadingMoreEpisodes(false);
    setSelectedMergeIds([]);

    if (!selectedDatasetId) {
      episodeDetailCacheRef.current.clear();
      selectedEpisodeIdRef.current = "";
      episodeDetailRef.current = null;
      setDatasetCameras([]);
      setAllEpisodes([]);
      setTotalMatchingCount(0);
      setActiveEpisodeCount(0);
      setDeletedEpisodeCount(0);
      setHasMoreEpisodes(false);
      setSelectedEpisodeId("");
      setEpisodeDetail(null);
      setCommittedMediaDetail(null);
      setHistoryState(null);
      playbackStoreRef.current.setEpisode(null);
      return;
    }

    const controller = new AbortController();
    setIsLoadingDataset(true);
    playbackStoreRef.current.setEpisode(null);
    episodeDetailRef.current = null;
    setEpisodeDetail(null);
    setCommittedMediaDetail(null);

    fetchPaginatedDatasetEpisodes(selectedDatasetId, {
      offset: 0,
      limit: EPISODE_PAGE_SIZE,
      query: debouncedSearchQuery || undefined,
      includeDeleted: showDeleted,
      includeFirstPlayback: true,
      signal: controller.signal,
    })
      .then((payload) => {
        if (controller.signal.aborted) {
          return;
        }
        applyPagePayload(payload, { cacheVersion: scanRevision });
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load dataset episodes");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingDataset(false);
        }
      });

    return () => {
      controller.abort();
      clearPendingNavigation();
    };
  }, [
    applyPagePayload,
    clearPendingNavigation,
    debouncedSearchQuery,
    episodeDetailCacheRef,
    episodeDetailRef,
    playbackStoreRef,
    scanRevision,
    selectedDatasetId,
    selectedEpisodeIdRef,
    setActiveEpisodeCount,
    setAllEpisodes,
    setCommittedMediaDetail,
    setDatasetCameras,
    setDeletedEpisodeCount,
    setEpisodeDetail,
    setErrorMessage,
    setHasMoreEpisodes,
    setHistoryState,
    setIsLoadingDataset,
    setIsLoadingMoreEpisodes,
    setSelectedEpisodeId,
    setSelectedMergeIds,
    setTotalMatchingCount,
    showDeleted,
  ]);

  const handleLoadMoreEpisodes = useCallback(() => {
    if (
      !selectedDatasetId ||
      !hasMoreEpisodes ||
      isLoadingMoreRef.current ||
      isLoadingDataset
    ) {
      return;
    }

    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setIsLoadingMoreEpisodes(true);

    fetchPaginatedDatasetEpisodes(selectedDatasetId, {
      offset: nextCursorRef.current ? undefined : allEpisodesLengthRef.current,
      afterSortKey: nextCursorRef.current ?? undefined,
      limit: EPISODE_PAGE_SIZE,
      query: debouncedSearchQuery || undefined,
      includeDeleted: showDeleted,
      includeFirstPlayback: false,
      signal: controller.signal,
    })
      .then((payload) => {
        if (controller.signal.aborted) {
          return;
        }
        setAllEpisodes((prev) => {
          const seen = new Set(prev.map((ep) => ep.id));
          const next = [...prev];
          for (const item of payload.episodes) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              next.push(item);
            }
          }
          return next;
        });
        setTotalMatchingCount(payload.total_count);
        setActiveEpisodeCount(payload.active_count);
        setDeletedEpisodeCount(payload.deleted_count);
        setHasMoreEpisodes(payload.has_more);
        nextCursorRef.current = payload.next_cursor ?? null;
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load more episodes");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingMoreEpisodes(false);
        }
      });
  }, [
    allEpisodesLengthRef,
    debouncedSearchQuery,
    hasMoreEpisodes,
    isLoadingDataset,
    isLoadingMoreRef,
    selectedDatasetId,
    setActiveEpisodeCount,
    setAllEpisodes,
    setDeletedEpisodeCount,
    setErrorMessage,
    setHasMoreEpisodes,
    setIsLoadingMoreEpisodes,
    setTotalMatchingCount,
    showDeleted,
  ]);

  const silentlySyncDatasetWindow = useCallback(
    async (datasetId: string, preferredEpisodeId?: string) => {
      try {
        const windowLimit = Math.max(EPISODE_PAGE_SIZE, allEpisodesLengthRef.current);
        const payload = await fetchPaginatedDatasetEpisodes(datasetId, {
          offset: 0,
          limit: windowLimit,
          query: debouncedSearchQuery || undefined,
          includeDeleted: showDeleted,
          includeFirstPlayback: false,
        });
        const loadedIdSet = new Set(payload.episodes.map((ep) => ep.id));
        setDatasetCameras(payload.cameras);
        setAllEpisodes(payload.episodes);
        setTotalMatchingCount(payload.total_count);
        setActiveEpisodeCount(payload.active_count);
        setDeletedEpisodeCount(payload.deleted_count);
        setHasMoreEpisodes(payload.has_more);
        nextCursorRef.current = payload.next_cursor ?? null;
        setHistoryState(payload.history);
        setSelectedMergeIds((prev) => prev.filter((id) => loadedIdSet.has(id)));

        const currentSelected = preferredEpisodeId ?? selectedEpisodeIdRef.current;
        if (!currentSelected || !loadedIdSet.has(currentSelected)) {
          if (payload.episodes[0]) {
            selectEpisodeImmediate(payload.episodes[0].id, { suppressAutoPlay: true });
          } else {
            selectEpisodeImmediate("", { suppressAutoPlay: true });
          }
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to sync episodes");
      }
    },
    [
      allEpisodesLengthRef,
      debouncedSearchQuery,
      selectEpisodeImmediate,
      selectedEpisodeIdRef,
      setActiveEpisodeCount,
      setAllEpisodes,
      setDatasetCameras,
      setDeletedEpisodeCount,
      setErrorMessage,
      setHasMoreEpisodes,
      setHistoryState,
      setSelectedMergeIds,
      setTotalMatchingCount,
      showDeleted,
    ],
  );

  const refreshAfterConflict = useCallback(
    async (datasetId: string, affectedIds: string[]) => {
      for (const epId of affectedIds) {
        episodeDetailCacheRef.current.delete(epId);
      }
      if (datasetId) {
        await silentlySyncDatasetWindow(datasetId, selectedEpisodeIdRef.current || undefined);
      }
      const currentId = selectedEpisodeIdRef.current;
      if (currentId && (affectedIds.includes(currentId) || affectedIds.length === 0)) {
        try {
          const fresh = await fetchEpisodeDetail(currentId, undefined, { includePreview: false });
          episodeDetailCacheRef.current.set(fresh.id, fresh);
          if (selectedEpisodeIdRef.current === fresh.id) {
            episodeDetailRef.current = fresh;
            setEpisodeDetail(fresh);
            setCommittedMediaDetail(fresh);
            setHistoryState(fresh.history);
            playbackStoreRef.current.setEpisode(fresh, {
              preservePlayback: true,
              frameBeforeEdit: playbackStoreRef.current.getLiveFrame(),
              cacheVersion: scanRevisionRef.current,
            });
          }
        } catch {
          // Episode may have been deleted or merged away; silentlySyncDatasetWindow already updated selection.
        }
      }
    },
    [
      episodeDetailCacheRef,
      episodeDetailRef,
      playbackStoreRef,
      scanRevisionRef,
      selectedEpisodeIdRef,
      setCommittedMediaDetail,
      setEpisodeDetail,
      setHistoryState,
      silentlySyncDatasetWindow,
    ],
  );

  return {
    loadTeamWorkspace,
    handleLoadMoreEpisodes,
    silentlySyncDatasetWindow,
    refreshAfterConflict,
  };
}
