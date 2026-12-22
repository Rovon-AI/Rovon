import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { IS_DEMO_MODE } from "@/demo/isDemoMode";
import {
  fetchDatasetPresence,
  getClientActorId,
  isAbortError,
  leaveDatasetPresenceBeacon,
  upsertDatasetPresence,
} from "@/lib/api";
import {
  buildScopedActorId,
  filterVisibleParticipants,
  groupParticipantsByEpisode,
  PRESENCE_DEBOUNCE_MS,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
} from "@/lib/collaboration";
import type { PresenceParticipant } from "@/types/rovon";

export interface UseEpisodePresenceOptions {
  datasetId: string;
  selectedEpisodeId: string;
  currentUserId: string;
  canEdit: boolean;
  showViewers: boolean;
}

export interface EpisodePresenceState {
  participants: PresenceParticipant[];
  visibleParticipants: PresenceParticipant[];
  presenceByEpisode: Map<string, PresenceParticipant[]>;
  selfPresence: PresenceParticipant | null;
  selfScopedActorId: string | null;
  otherEditorsOnEpisode: PresenceParticipant[];
  refreshPresence: () => Promise<void>;
}

export function useEpisodePresence({
  datasetId,
  selectedEpisodeId,
  currentUserId,
  canEdit,
  showViewers,
}: UseEpisodePresenceOptions): EpisodePresenceState {
  const [participants, setParticipants] = useState<PresenceParticipant[]>([]);

  const clientActorId = getClientActorId();
  const selfScopedActorId = useMemo(
    () => buildScopedActorId(currentUserId, clientActorId),
    [currentUserId, clientActorId],
  );

  const selectedEpisodeIdRef = useRef(selectedEpisodeId);
  selectedEpisodeIdRef.current = selectedEpisodeId;
  const datasetIdRef = useRef(datasetId);
  datasetIdRef.current = datasetId;
  const inFlightAbortRef = useRef<AbortController | null>(null);

  const sendPresenceUpsert = useCallback(
    async (
      targetDatasetId: string,
      targetEpisodeId: string,
      signal?: AbortSignal,
    ) => {
      if (!targetDatasetId) {
        return;
      }
      const response = await upsertDatasetPresence(
        targetDatasetId,
        { episode_id: targetEpisodeId || null },
        signal,
      );
      if (signal?.aborted || datasetIdRef.current !== targetDatasetId) {
        return;
      }
      setParticipants(response.participants);
    },
    [],
  );

  const refreshPresence = useCallback(async () => {
    if (IS_DEMO_MODE || !datasetId) {
      setParticipants([]);
      return;
    }
    try {
      const response = await fetchDatasetPresence(datasetId);
      if (datasetIdRef.current !== datasetId) {
        return;
      }
      setParticipants(response.participants);
    } catch {
      // Best-effort refresh; next heartbeat or SSE event will recover.
    }
  }, [datasetId]);

  // Debounce presence upsert on episode switch to avoid spamming the server during rapid arrow-key navigation.
  useEffect(() => {
    if (IS_DEMO_MODE || !datasetId) {
      setParticipants([]);
      return;
    }

    inFlightAbortRef.current?.abort();
    const controller = new AbortController();
    inFlightAbortRef.current = controller;

    const timer = window.setTimeout(() => {
      void sendPresenceUpsert(datasetId, selectedEpisodeId, controller.signal).catch((err) => {
        if (!isAbortError(err)) {
          // Transient presence errors recover on next heartbeat.
        }
      });
    }, PRESENCE_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [datasetId, selectedEpisodeId, canEdit, sendPresenceUpsert]);

  // Periodic heartbeat (15s = 1/3 of 45s lease TTL) + unload beacon cleanup.
  useEffect(() => {
    if (IS_DEMO_MODE || !datasetId) {
      return;
    }

    const heartbeatTimer = window.setInterval(() => {
      void sendPresenceUpsert(datasetId, selectedEpisodeIdRef.current).catch(() => {
        // Ignore transient network errors; TTL prunes truly offline tabs.
      });
    }, PRESENCE_HEARTBEAT_INTERVAL_MS);

    const onPageHide = () => {
      leaveDatasetPresenceBeacon(datasetId);
    };
    window.addEventListener("pagehide", onPageHide);

    return () => {
      window.clearInterval(heartbeatTimer);
      window.removeEventListener("pagehide", onPageHide);
      leaveDatasetPresenceBeacon(datasetId);
    };
  }, [datasetId, sendPresenceUpsert]);

  const selfPresence = useMemo(() => {
    if (!selfScopedActorId) {
      return null;
    }
    return participants.find((participant) => participant.actor_id === selfScopedActorId) ?? null;
  }, [participants, selfScopedActorId]);

  const visibleParticipants = useMemo(
    () => filterVisibleParticipants(participants, showViewers, selfScopedActorId),
    [participants, showViewers, selfScopedActorId],
  );

  const presenceByEpisode = useMemo(
    () => groupParticipantsByEpisode(visibleParticipants, selfScopedActorId),
    [visibleParticipants, selfScopedActorId],
  );

  const otherEditorsOnEpisode = useMemo(() => {
    if (!selectedEpisodeId) {
      return [];
    }
    return (presenceByEpisode.get(selectedEpisodeId) ?? []).filter(
      (participant) => participant.mode === "editing",
    );
  }, [presenceByEpisode, selectedEpisodeId]);

  return {
    participants,
    visibleParticipants,
    presenceByEpisode,
    selfPresence,
    selfScopedActorId,
    otherEditorsOnEpisode,
    refreshPresence,
  };
}
