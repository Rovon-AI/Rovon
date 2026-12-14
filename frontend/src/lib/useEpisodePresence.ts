import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  fetchDatasetPresence,
  forceReleaseEpisodeLock,
  getClientActorId,
  isAbortError,
  leaveDatasetPresenceBeacon,
  upsertDatasetPresence,
} from "@/lib/api";
import {
  buildScopedActorId,
  filterVisibleParticipants,
  findEpisodeLockHolder,
  groupParticipantsByEpisode,
  IDLE_LOCK_TIMEOUT_MS,
  IDLE_LOCK_WARNING_MS,
  PRESENCE_DEBOUNCE_MS,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
} from "@/lib/collaboration";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { PresenceParticipant } from "@/types/rovon";

export interface UseEpisodePresenceOptions {
  datasetId: string;
  selectedEpisodeId: string;
  currentUserId: string;
  canEdit: boolean;
  initialEpisodeAutoLock: boolean;
  showViewers: boolean;
  playbackStore: PlaybackStore;
}

export interface EpisodePresenceState {
  participants: PresenceParticipant[];
  visibleParticipants: PresenceParticipant[];
  presenceByEpisode: Map<string, PresenceParticipant[]>;
  selfPresence: PresenceParticipant | null;
  selfScopedActorId: string | null;
  episodeAutoLock: boolean;
  hasOwnLock: boolean;
  lockedByOther: PresenceParticipant | null;
  otherEditorsOnEpisode: PresenceParticipant[];
  isIdleReleased: boolean;
  idleWarningSecondsLeft: number | null;
  takenOverByOwnOtherTab: boolean;
  lockDeniedBy: PresenceParticipant | null;
  setEpisodeAutoLockFromServer: (enabled: boolean) => void;
  recordActivity: () => void;
  continueEditing: () => Promise<void>;
  resumeEditing: () => Promise<void>;
  forceReleaseLock: (episodeId: string, acquire?: boolean) => Promise<void>;
  refreshPresence: () => Promise<void>;
}

export function useEpisodePresence({
  datasetId,
  selectedEpisodeId,
  currentUserId,
  canEdit,
  initialEpisodeAutoLock,
  showViewers,
  playbackStore,
}: UseEpisodePresenceOptions): EpisodePresenceState {
  const [participants, setParticipants] = useState<PresenceParticipant[]>([]);
  const [episodeAutoLock, setEpisodeAutoLock] = useState<boolean>(initialEpisodeAutoLock);
  const [isIdleReleased, setIsIdleReleased] = useState<boolean>(false);
  const [idleWarningSecondsLeft, setIdleWarningSecondsLeft] = useState<number | null>(null);
  const [takenOverByOwnOtherTab, setTakenOverByOwnOtherTab] = useState<boolean>(false);
  const [lockDeniedBy, setLockDeniedBy] = useState<PresenceParticipant | null>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(() => playbackStore.getStatusSnapshot().isPlaying);

  const clientActorId = getClientActorId();
  const selfScopedActorId = useMemo(
    () => buildScopedActorId(currentUserId, clientActorId),
    [currentUserId, clientActorId],
  );

  const selectedEpisodeIdRef = useRef(selectedEpisodeId);
  selectedEpisodeIdRef.current = selectedEpisodeId;
  const datasetIdRef = useRef(datasetId);
  datasetIdRef.current = datasetId;
  const isIdleReleasedRef = useRef(isIdleReleased);
  isIdleReleasedRef.current = isIdleReleased;
  const takenOverRef = useRef(takenOverByOwnOtherTab);
  takenOverRef.current = takenOverByOwnOtherTab;
  const hadOwnLockRef = useRef<boolean>(false);
  const lastActivityAtRef = useRef<number>(0);
  const inFlightAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setEpisodeAutoLock(initialEpisodeAutoLock);
  }, [initialEpisodeAutoLock, datasetId]);

  // Reset idle/takeover flags when switching datasets or episodes.
  useEffect(() => {
    setIsIdleReleased(false);
    setIdleWarningSecondsLeft(null);
    setTakenOverByOwnOtherTab(false);
    setLockDeniedBy(null);
    hadOwnLockRef.current = false;
    lastActivityAtRef.current = Date.now();
  }, [datasetId, selectedEpisodeId]);

  useEffect(() => {
    return playbackStore.subscribeStatus((snapshot) => {
      setIsPlaying((prev) => (prev === snapshot.isPlaying ? prev : snapshot.isPlaying));
    });
  }, [playbackStore]);

  const applyPresenceSnapshot = useCallback(
    (
      nextParticipants: PresenceParticipant[],
      nextAutoLock: boolean,
      deniedBy?: PresenceParticipant | null,
    ) => {
      setParticipants(nextParticipants);
      setEpisodeAutoLock(nextAutoLock);
      if (deniedBy !== undefined) {
        setLockDeniedBy(deniedBy);
      }

      const activeEpId = selectedEpisodeIdRef.current;
      const own =
        selfScopedActorId !== null
          ? nextParticipants.find((p) => p.actor_id === selfScopedActorId) ?? null
          : null;
      const nowHasOwnLock = Boolean(
        nextAutoLock &&
          own &&
          own.has_lock &&
          (!activeEpId || own.episode_id === activeEpId),
      );

      if (nowHasOwnLock) {
        hadOwnLockRef.current = true;
        setTakenOverByOwnOtherTab(false);
        setLockDeniedBy(null);
      } else if (nextAutoLock && activeEpId) {
        const currentHolder = findEpisodeLockHolder(
          nextParticipants,
          activeEpId,
          selfScopedActorId,
        );
        if (
          hadOwnLockRef.current &&
          currentHolder &&
          currentHolder.user_id === currentUserId
        ) {
          setTakenOverByOwnOtherTab(true);
        }
        hadOwnLockRef.current = false;
      } else {
        hadOwnLockRef.current = false;
      }
    },
    [currentUserId, selfScopedActorId],
  );

  const sendPresenceUpsert = useCallback(
    async (
      targetDatasetId: string,
      targetEpisodeId: string,
      requestLock: boolean,
      signal?: AbortSignal,
    ) => {
      if (!targetDatasetId) {
        return;
      }
      const response = await upsertDatasetPresence(
        targetDatasetId,
        {
          episode_id: targetEpisodeId || null,
          request_lock: requestLock,
        },
        signal,
      );
      if (signal?.aborted || datasetIdRef.current !== targetDatasetId) {
        return;
      }
      applyPresenceSnapshot(
        response.participants,
        response.episode_auto_lock,
        response.lock_denied_by ?? null,
      );
    },
    [applyPresenceSnapshot],
  );

  const refreshPresence = useCallback(async () => {
    if (!datasetId) {
      setParticipants([]);
      return;
    }
    try {
      const response = await fetchDatasetPresence(datasetId);
      if (datasetIdRef.current !== datasetId) {
        return;
      }
      applyPresenceSnapshot(response.participants, response.episode_auto_lock);
    } catch {
      // Best-effort refresh; next heartbeat or SSE event will recover.
    }
  }, [applyPresenceSnapshot, datasetId]);

  // Debounce presence upsert on episode switch so arrow-key holds don't lock intermediate rows.
  useEffect(() => {
    if (!datasetId) {
      setParticipants([]);
      return;
    }

    inFlightAbortRef.current?.abort();
    const controller = new AbortController();
    inFlightAbortRef.current = controller;

    const timer = window.setTimeout(() => {
      const shouldRequestLock = !isIdleReleasedRef.current && !takenOverRef.current;
      void sendPresenceUpsert(
        datasetId,
        selectedEpisodeId,
        shouldRequestLock,
        controller.signal,
      ).catch((err) => {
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
    if (!datasetId) {
      return;
    }

    const heartbeatTimer = window.setInterval(() => {
      const shouldRequestLock = !isIdleReleasedRef.current && !takenOverRef.current;
      void sendPresenceUpsert(
        datasetId,
        selectedEpisodeIdRef.current,
        shouldRequestLock,
      ).catch(() => {
        // Ignore transient network failures; lease recovers on next beat.
      });
    }, PRESENCE_HEARTBEAT_INTERVAL_MS);

    const handlePageHide = () => {
      leaveDatasetPresenceBeacon(datasetId);
    };
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      window.clearInterval(heartbeatTimer);
      window.removeEventListener("pagehide", handlePageHide);
      leaveDatasetPresenceBeacon(datasetId);
    };
  }, [datasetId, sendPresenceUpsert]);

  const selfPresence = useMemo(
    () =>
      selfScopedActorId
        ? participants.find((p) => p.actor_id === selfScopedActorId) ?? null
        : null,
    [participants, selfScopedActorId],
  );

  const hasOwnLock = Boolean(
    episodeAutoLock &&
      selfPresence?.has_lock &&
      (!selectedEpisodeId || selfPresence.episode_id === selectedEpisodeId),
  );

  const lockedByOther = useMemo(() => {
    if (!episodeAutoLock || !selectedEpisodeId) {
      return null;
    }
    return findEpisodeLockHolder(participants, selectedEpisodeId, selfScopedActorId);
  }, [episodeAutoLock, participants, selectedEpisodeId, selfScopedActorId]);

  const recordActivity = useCallback(() => {
    lastActivityAtRef.current = Date.now();
    setIdleWarningSecondsLeft((prev) => (prev === null ? prev : null));
  }, []);

  // Paused-only idle timer: never counts down while video is actively playing.
  useEffect(() => {
    if (!datasetId || !episodeAutoLock || !hasOwnLock || isPlaying) {
      lastActivityAtRef.current = Date.now();
      setIdleWarningSecondsLeft(null);
      return;
    }

    lastActivityAtRef.current = Date.now();
    const activityEvents = ["pointerdown", "keydown", "input", "wheel"] as const;
    const onUserActivity = () => {
      lastActivityAtRef.current = Date.now();
      setIdleWarningSecondsLeft((prev) => (prev === null ? prev : null));
    };
    for (const eventName of activityEvents) {
      window.addEventListener(eventName, onUserActivity, { passive: true });
    }

    const totalBeforeReleaseMs = IDLE_LOCK_TIMEOUT_MS + IDLE_LOCK_WARNING_MS;
    const checkTimer = window.setInterval(() => {
      const idleMs = Date.now() - lastActivityAtRef.current;
      if (idleMs >= totalBeforeReleaseMs) {
        setIdleWarningSecondsLeft(null);
        setIsIdleReleased(true);
        isIdleReleasedRef.current = true;
        void sendPresenceUpsert(datasetId, selectedEpisodeIdRef.current, false).catch(() => {
          // Best-effort release on idle timeout.
        });
        return;
      }
      if (idleMs >= IDLE_LOCK_TIMEOUT_MS) {
        const remainingSeconds = Math.max(
          1,
          Math.ceil((totalBeforeReleaseMs - idleMs) / 1000),
        );
        setIdleWarningSecondsLeft(remainingSeconds);
      } else {
        setIdleWarningSecondsLeft((prev) => (prev === null ? prev : null));
      }
    }, 1000);

    return () => {
      window.clearInterval(checkTimer);
      for (const eventName of activityEvents) {
        window.removeEventListener(eventName, onUserActivity);
      }
    };
  }, [datasetId, episodeAutoLock, hasOwnLock, isPlaying, sendPresenceUpsert]);

  const continueEditing = useCallback(async () => {
    lastActivityAtRef.current = Date.now();
    setIdleWarningSecondsLeft(null);
    setIsIdleReleased(false);
    isIdleReleasedRef.current = false;
    if (datasetId) {
      await sendPresenceUpsert(datasetId, selectedEpisodeIdRef.current, true);
    }
  }, [datasetId, sendPresenceUpsert]);

  const resumeEditing = useCallback(async () => {
    lastActivityAtRef.current = Date.now();
    setIdleWarningSecondsLeft(null);
    setIsIdleReleased(false);
    isIdleReleasedRef.current = false;
    setTakenOverByOwnOtherTab(false);
    takenOverRef.current = false;
    setLockDeniedBy(null);
    if (datasetId) {
      await sendPresenceUpsert(datasetId, selectedEpisodeIdRef.current, true);
    }
  }, [datasetId, sendPresenceUpsert]);

  const forceReleaseLock = useCallback(
    async (episodeId: string, acquire: boolean = false) => {
      if (!datasetId || !episodeId) {
        return;
      }
      const response = await forceReleaseEpisodeLock(datasetId, episodeId, { acquire });
      if (datasetIdRef.current === datasetId) {
        applyPresenceSnapshot(response.participants, response.episode_auto_lock);
      }
    },
    [applyPresenceSnapshot, datasetId],
  );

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
      (participant) => participant.mode === "editing" || participant.has_lock,
    );
  }, [presenceByEpisode, selectedEpisodeId]);

  const setEpisodeAutoLockFromServer = useCallback((enabled: boolean) => {
    setEpisodeAutoLock(enabled);
    if (!enabled) {
      setIsIdleReleased(false);
      setIdleWarningSecondsLeft(null);
      setTakenOverByOwnOtherTab(false);
      setLockDeniedBy(null);
    }
  }, []);

  return {
    participants,
    visibleParticipants,
    presenceByEpisode,
    selfPresence,
    selfScopedActorId,
    episodeAutoLock,
    hasOwnLock,
    lockedByOther,
    otherEditorsOnEpisode,
    isIdleReleased,
    idleWarningSecondsLeft,
    takenOverByOwnOtherTab,
    lockDeniedBy,
    setEpisodeAutoLockFromServer,
    recordActivity,
    continueEditing,
    resumeEditing,
    forceReleaseLock,
    refreshPresence,
  };
}
