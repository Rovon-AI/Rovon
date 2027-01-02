import { useEffect, useRef } from "react";
import { IS_DEMO_MODE } from "@/demo/isDemoMode";
import { fetchEpisodeDetail, getClientActorId, getDatasetEventsUrl } from "@/lib/api";
import { detailToEpisodeSummary } from "@/lib/clipPlayback";
import type { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { DatasetMutationEvent, EpisodeDetail, EpisodeSummary } from "@/types/rovon";

export type SseConnectionState = "connected" | "reconnecting";

interface UseStudioEventsParams {
  selectedDatasetId: string;
  currentUserId: string;
  selectedTeamIdRef: React.RefObject<string>;
  selectedEpisodeIdRef: React.RefObject<string>;
  episodeDetailRef: React.RefObject<EpisodeDetail | null>;
  allEpisodesRef: React.RefObject<EpisodeSummary[]>;
  scanRevisionRef: React.RefObject<number>;
  episodeDetailCacheRef: React.RefObject<LruCache<string, EpisodeDetail>>;
  playbackStoreRef: React.RefObject<PlaybackStore>;
  refreshPresenceRef: React.RefObject<() => Promise<void>>;
  hasLocalEditIntentRef: React.RefObject<boolean>;
  canEditRef: React.RefObject<boolean>;
  loadTeamWorkspace: (teamId?: string, datasetId?: string) => Promise<void>;
  silentlySyncDatasetWindow: (datasetId: string, preferredEpisodeId?: string) => Promise<void>;
  setAllEpisodes: React.Dispatch<React.SetStateAction<EpisodeSummary[]>>;
  setActiveEpisodeCount?: React.Dispatch<React.SetStateAction<number>>;
  setDeletedEpisodeCount?: React.Dispatch<React.SetStateAction<number>>;
  setTotalMatchingCount?: React.Dispatch<React.SetStateAction<number>>;
  setEpisodeDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setCommittedMediaDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setRemoteUpdatedNotice: React.Dispatch<React.SetStateAction<boolean>>;
  setDraftSyncRevision: React.Dispatch<React.SetStateAction<number>>;
  setSseConnectionState: React.Dispatch<React.SetStateAction<SseConnectionState>>;
}

/**
 * Subscribe to real-time SSE dataset/presence/permission events from PostgreSQL LISTEN/NOTIFY.
 * Callbacks are read through refs so search/filter state changes never tear down SSE or presence.
 */
export function useStudioEvents({
  selectedDatasetId,
  currentUserId,
  selectedTeamIdRef,
  selectedEpisodeIdRef,
  episodeDetailRef,
  allEpisodesRef,
  scanRevisionRef,
  episodeDetailCacheRef,
  playbackStoreRef,
  refreshPresenceRef,
  hasLocalEditIntentRef,
  canEditRef,
  loadTeamWorkspace,
  silentlySyncDatasetWindow,
  setAllEpisodes,
  setActiveEpisodeCount,
  setDeletedEpisodeCount,
  setTotalMatchingCount,
  setEpisodeDetail,
  setCommittedMediaDetail,
  setRemoteUpdatedNotice,
  setDraftSyncRevision,
  setSseConnectionState,
}: UseStudioEventsParams): void {
  const loadTeamWorkspaceRef = useRef(loadTeamWorkspace);
  loadTeamWorkspaceRef.current = loadTeamWorkspace;
  const silentlySyncDatasetWindowRef = useRef(silentlySyncDatasetWindow);
  silentlySyncDatasetWindowRef.current = silentlySyncDatasetWindow;
  const setAllEpisodesRef = useRef(setAllEpisodes);
  setAllEpisodesRef.current = setAllEpisodes;
  const setActiveEpisodeCountRef = useRef(setActiveEpisodeCount);
  setActiveEpisodeCountRef.current = setActiveEpisodeCount;
  const setDeletedEpisodeCountRef = useRef(setDeletedEpisodeCount);
  setDeletedEpisodeCountRef.current = setDeletedEpisodeCount;
  const setTotalMatchingCountRef = useRef(setTotalMatchingCount);
  setTotalMatchingCountRef.current = setTotalMatchingCount;
  const setEpisodeDetailRef = useRef(setEpisodeDetail);
  setEpisodeDetailRef.current = setEpisodeDetail;
  const setCommittedMediaDetailRef = useRef(setCommittedMediaDetail);
  setCommittedMediaDetailRef.current = setCommittedMediaDetail;
  const setRemoteUpdatedNoticeRef = useRef(setRemoteUpdatedNotice);
  setRemoteUpdatedNoticeRef.current = setRemoteUpdatedNotice;
  const setDraftSyncRevisionRef = useRef(setDraftSyncRevision);
  setDraftSyncRevisionRef.current = setDraftSyncRevision;
  const setSseConnectionStateRef = useRef(setSseConnectionState);
  setSseConnectionStateRef.current = setSseConnectionState;

  useEffect(() => {
    if (
      IS_DEMO_MODE ||
      !selectedDatasetId ||
      typeof window === "undefined" ||
      typeof EventSource === "undefined"
    ) {
      return;
    }

    let hasOpenedOnce = false;
    setSseConnectionStateRef.current("connected");

    const source = new EventSource(getDatasetEventsUrl(selectedDatasetId), {
      withCredentials: true,
    });

    const syncCleanSelectedEpisode = async (targetEpisodeId: string) => {
      try {
        const fresh = await fetchEpisodeDetail(targetEpisodeId, undefined, {
          includePreview: false,
        });
        if (selectedEpisodeIdRef.current !== fresh.id) {
          return;
        }
        episodeDetailCacheRef.current.set(fresh.id, fresh);
        setAllEpisodesRef.current((prev) =>
          prev.map((ep) => (ep.id === fresh.id ? detailToEpisodeSummary(fresh) : ep)),
        );
        if (hasLocalEditIntentRef.current && canEditRef.current) {
          setRemoteUpdatedNoticeRef.current(true);
          return;
        }
        episodeDetailRef.current = fresh;
        setEpisodeDetailRef.current(fresh);
        setCommittedMediaDetailRef.current(fresh);
        setRemoteUpdatedNoticeRef.current(false);
        setDraftSyncRevisionRef.current((prev) => prev + 1);
        playbackStoreRef.current.setEpisode(fresh, {
          preservePlayback: true,
          frameBeforeEdit: playbackStoreRef.current.getLiveFrame(),
          cacheVersion: scanRevisionRef.current,
        });
      } catch {
        // Ignore transient 404 when a structural mutation removes the episode.
      }
    };

    const handleOpen = () => {
      setSseConnectionStateRef.current("connected");
      if (!hasOpenedOnce) {
        hasOpenedOnce = true;
        return;
      }
      // Resync missed events after an SSE reconnection.
      episodeDetailCacheRef.current.clear();
      const currentSelectedId = selectedEpisodeIdRef.current;
      void silentlySyncDatasetWindowRef.current(selectedDatasetId, currentSelectedId || undefined);
      if (currentSelectedId) {
        if (hasLocalEditIntentRef.current && canEditRef.current) {
          setRemoteUpdatedNoticeRef.current(true);
        } else {
          void syncCleanSelectedEpisode(currentSelectedId);
        }
      }
      void refreshPresenceRef.current();
    };

    const handleError = () => {
      setSseConnectionStateRef.current("reconnecting");
    };

    const handleDatasetMutated = (rawEvent: MessageEvent<string>) => {
      let parsed: DatasetMutationEvent;
      try {
        parsed = JSON.parse(rawEvent.data) as DatasetMutationEvent;
      } catch {
        return;
      }
      if (!parsed || parsed.dataset_id !== selectedDatasetId) {
        return;
      }
      const localActorId = getClientActorId();
      const scopedLocalActorId = localActorId ? `${currentUserId}:${localActorId}` : null;
      if (
        localActorId &&
        (parsed.actor_id === localActorId || parsed.actor_id === scopedLocalActorId)
      ) {
        return;
      }

      for (const epId of parsed.affected_episode_ids) {
        episodeDetailCacheRef.current.delete(epId);
      }

      const currentSelectedId = selectedEpisodeIdRef.current;
      // Treat dataset-wide or truncated (>7.5 KB) sync events as affecting the selected episode
      // so in-place resets and large bulk updates always refresh EpisodeDetail for collaborators.
      const affectsSelected = Boolean(
        currentSelectedId &&
          (parsed.affected_episode_ids.includes(currentSelectedId) ||
            (parsed.requires_window_sync && parsed.affected_episode_ids.length === 0)),
      );
      const keepLocalDrafts = hasLocalEditIntentRef.current && canEditRef.current;

      if (affectsSelected && keepLocalDrafts) {
        setRemoteUpdatedNoticeRef.current(true);
      }

      if (!parsed.requires_window_sync && parsed.affected_episode_ids.length > 0) {
        const loadedSet = new Set(allEpisodesRef.current.map((ep) => ep.id));
        const targetsToFetch = parsed.affected_episode_ids.filter(
          (id) => id === currentSelectedId || loadedSet.has(id),
        );
        void Promise.all(
          targetsToFetch.map(async (epId) => {
            try {
              const fresh = await fetchEpisodeDetail(epId, undefined, { includePreview: false });
              episodeDetailCacheRef.current.set(fresh.id, fresh);
              const existingSummary = allEpisodesRef.current.find((ep) => ep.id === fresh.id);
              const wasDeleted = existingSummary?.is_deleted;
              const nowDeleted = Boolean(fresh.is_deleted);
              if (wasDeleted !== undefined && wasDeleted !== nowDeleted) {
                const delta = nowDeleted ? 1 : -1;
                setActiveEpisodeCountRef.current?.((prev) => Math.max(0, prev - delta));
                setDeletedEpisodeCountRef.current?.((prev) => Math.max(0, prev + delta));
                if (parsed.op_type === "delete" || parsed.op_type === "restore" || parsed.op_type === "bulk_delete" || parsed.op_type === "bulk_restore") {
                  setTotalMatchingCountRef.current?.((prev) => Math.max(0, prev));
                }
              }
              setAllEpisodesRef.current((prev) =>
                prev.map((ep) => (ep.id === fresh.id ? detailToEpisodeSummary(fresh) : ep)),
              );
              if (selectedEpisodeIdRef.current === fresh.id) {
                if (hasLocalEditIntentRef.current && canEditRef.current) {
                  // Keep baseVersion & EpisodeDetail fixed while user has dirty form edits.
                  setRemoteUpdatedNoticeRef.current(true);
                } else {
                  episodeDetailRef.current = fresh;
                  setEpisodeDetailRef.current(fresh);
                  setCommittedMediaDetailRef.current(fresh);
                  setRemoteUpdatedNoticeRef.current(false);
                  setDraftSyncRevisionRef.current((prev) => prev + 1);
                  playbackStoreRef.current.setEpisode(fresh, {
                    preservePlayback: true,
                    frameBeforeEdit: playbackStoreRef.current.getLiveFrame(),
                    cacheVersion: scanRevisionRef.current,
                  });
                }
              }
            } catch {
              // Ignore transient 404 if a follow-up structural mutation removed this row.
            }
          }),
        );
        return;
      }

      episodeDetailCacheRef.current.clear();
      void silentlySyncDatasetWindowRef.current(selectedDatasetId, currentSelectedId || undefined);
      if (affectsSelected && !keepLocalDrafts && currentSelectedId) {
        void syncCleanSelectedEpisode(currentSelectedId);
      }
    };

    const handleAccessRevoked = () => {
      source.close();
      void loadTeamWorkspaceRef.current(selectedTeamIdRef.current || undefined);
    };

    const handlePresenceChanged = () => {
      void refreshPresenceRef.current();
    };

    const handlePermissionsChanged = () => {
      void loadTeamWorkspaceRef.current(
        selectedTeamIdRef.current || undefined,
        selectedDatasetId,
      );
      void refreshPresenceRef.current();
    };

    source.addEventListener("open", handleOpen);
    source.addEventListener("error", handleError);
    source.addEventListener("dataset_mutated", handleDatasetMutated as EventListener);
    source.addEventListener("access_revoked", handleAccessRevoked as EventListener);
    source.addEventListener("presence_changed", handlePresenceChanged as EventListener);
    source.addEventListener("permissions_changed", handlePermissionsChanged as EventListener);
    return () => {
      source.removeEventListener("open", handleOpen);
      source.removeEventListener("error", handleError);
      source.removeEventListener("dataset_mutated", handleDatasetMutated as EventListener);
      source.removeEventListener("access_revoked", handleAccessRevoked as EventListener);
      source.removeEventListener("presence_changed", handlePresenceChanged as EventListener);
      source.removeEventListener("permissions_changed", handlePermissionsChanged as EventListener);
      source.close();
    };
  }, [
    allEpisodesRef,
    canEditRef,
    currentUserId,
    episodeDetailCacheRef,
    episodeDetailRef,
    hasLocalEditIntentRef,
    playbackStoreRef,
    refreshPresenceRef,
    scanRevisionRef,
    selectedDatasetId,
    selectedEpisodeIdRef,
    selectedTeamIdRef,
  ]);
}
