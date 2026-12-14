import { useEffect } from "react";
import { fetchEpisodeDetail, getClientActorId, getDatasetEventsUrl } from "@/lib/api";
import { detailToEpisodeSummary } from "@/lib/clipPlayback";
import type { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import type {
  DatasetMutationEvent,
  EpisodeDetail,
  EpisodeSummary,
  TeamSettingsChangedEvent,
  TeamSummary,
} from "@/types/rovon";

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
  setAutoLockFromServerRef: React.RefObject<(enabled: boolean) => void>;
  loadTeamWorkspace: (teamId?: string, datasetId?: string) => Promise<void>;
  silentlySyncDatasetWindow: (datasetId: string, preferredEpisodeId?: string) => Promise<void>;
  setAllEpisodes: React.Dispatch<React.SetStateAction<EpisodeSummary[]>>;
  setEpisodeDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setCommittedMediaDetail: React.Dispatch<React.SetStateAction<EpisodeDetail | null>>;
  setRemoteUpdatedNotice: React.Dispatch<React.SetStateAction<boolean>>;
  setTeams: React.Dispatch<React.SetStateAction<TeamSummary[]>>;
}

/**
 * Subscribe to real-time SSE dataset/presence/team-settings events from PostgreSQL LISTEN/NOTIFY.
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
  setAutoLockFromServerRef,
  loadTeamWorkspace,
  silentlySyncDatasetWindow,
  setAllEpisodes,
  setEpisodeDetail,
  setCommittedMediaDetail,
  setRemoteUpdatedNotice,
  setTeams,
}: UseStudioEventsParams): void {
  useEffect(() => {
    if (
      !selectedDatasetId ||
      typeof window === "undefined" ||
      typeof EventSource === "undefined"
    ) {
      return;
    }

    const source = new EventSource(getDatasetEventsUrl(selectedDatasetId), {
      withCredentials: true,
    });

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
      if (currentSelectedId && parsed.affected_episode_ids.includes(currentSelectedId)) {
        setRemoteUpdatedNotice(true);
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
              setAllEpisodes((prev) =>
                prev.map((ep) => (ep.id === fresh.id ? detailToEpisodeSummary(fresh) : ep)),
              );
              if (selectedEpisodeIdRef.current === fresh.id) {
                episodeDetailRef.current = fresh;
                setEpisodeDetail(fresh);
                setCommittedMediaDetail(fresh);
                playbackStoreRef.current.setEpisode(fresh, {
                  preservePlayback: true,
                  frameBeforeEdit: playbackStoreRef.current.getLiveFrame(),
                  cacheVersion: scanRevisionRef.current,
                });
              }
            } catch {
              // Ignore transient 404 if a follow-up structural mutation removed this row.
            }
          }),
        );
        return;
      }

      episodeDetailCacheRef.current.clear();
      void silentlySyncDatasetWindow(selectedDatasetId, currentSelectedId || undefined);
      if (currentSelectedId && parsed.affected_episode_ids.includes(currentSelectedId)) {
        void fetchEpisodeDetail(currentSelectedId, undefined, { includePreview: false })
          .then((fresh) => {
            if (selectedEpisodeIdRef.current !== fresh.id) {
              return;
            }
            episodeDetailCacheRef.current.set(fresh.id, fresh);
            episodeDetailRef.current = fresh;
            setEpisodeDetail(fresh);
            setCommittedMediaDetail(fresh);
            playbackStoreRef.current.setEpisode(fresh, {
              preservePlayback: true,
              frameBeforeEdit: playbackStoreRef.current.getLiveFrame(),
              cacheVersion: scanRevisionRef.current,
            });
          })
          .catch(() => {
            // Selection fallback is handled by silentlySyncDatasetWindow.
          });
      }
    };

    const handleAccessRevoked = () => {
      source.close();
      void loadTeamWorkspace(selectedTeamIdRef.current || undefined);
    };

    const handlePresenceChanged = () => {
      void refreshPresenceRef.current();
    };

    const handleTeamSettingsChanged = (rawEvent: MessageEvent<string>) => {
      let parsed: TeamSettingsChangedEvent;
      try {
        parsed = JSON.parse(rawEvent.data) as TeamSettingsChangedEvent;
      } catch {
        return;
      }
      if (!parsed || parsed.dataset_id !== selectedDatasetId) {
        return;
      }
      setTeams((prev) =>
        prev.map((team) =>
          team.id === parsed.team_id
            ? { ...team, episode_auto_lock: Boolean(parsed.episode_auto_lock) }
            : team,
        ),
      );
      setAutoLockFromServerRef.current(Boolean(parsed.episode_auto_lock));
      void refreshPresenceRef.current();
    };

    source.addEventListener("dataset_mutated", handleDatasetMutated as EventListener);
    source.addEventListener("access_revoked", handleAccessRevoked as EventListener);
    source.addEventListener("presence_changed", handlePresenceChanged as EventListener);
    source.addEventListener("team_settings_changed", handleTeamSettingsChanged as EventListener);
    return () => {
      source.removeEventListener("dataset_mutated", handleDatasetMutated as EventListener);
      source.removeEventListener("access_revoked", handleAccessRevoked as EventListener);
      source.removeEventListener("presence_changed", handlePresenceChanged as EventListener);
      source.removeEventListener("team_settings_changed", handleTeamSettingsChanged as EventListener);
      source.close();
    };
  }, [
    allEpisodesRef,
    currentUserId,
    episodeDetailCacheRef,
    episodeDetailRef,
    loadTeamWorkspace,
    playbackStoreRef,
    refreshPresenceRef,
    scanRevisionRef,
    selectedDatasetId,
    selectedEpisodeIdRef,
    selectedTeamIdRef,
    setAllEpisodes,
    setAutoLockFromServerRef,
    setCommittedMediaDetail,
    setEpisodeDetail,
    setRemoteUpdatedNotice,
    setTeams,
    silentlySyncDatasetWindow,
  ]);
}
