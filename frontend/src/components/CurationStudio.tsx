import { ArrowLeft, Database } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { CameraGrid } from "@/components/CameraGrid";
import {
  ConflictResolutionDialog,
  type EditConflictDialogState,
} from "@/components/ConflictResolutionDialog";
import { EpisodeSidebar } from "@/components/EpisodeSidebar";
import { HeaderBar } from "@/components/HeaderBar";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { InspectorPane } from "@/components/InspectorPane";
import { TelemetryGraph } from "@/components/TelemetryGraph";
import { TimelineControls } from "@/components/TimelineControls";
import { Button } from "@/components/ui/button";
import {
  ApiError,
  deleteEpisode,
  exportDatasetZip,
  fetchEpisodeDetail,
  fetchPaginatedDatasetEpisodes,
  fetchWorkspaceBootstrap,
  getClientActorId,
  getDatasetEventsUrl,
  isAbortError,
  mergeEpisodes,
  redoEdit,
  reorderEpisodeClips,
  resetEpisodeTrim,
  restoreEpisode,
  skipHistoryConflict,
  splitEpisode,
  triggerScan,
  trimEpisode,
  undoEdit,
  unmergeClip,
  updateEpisodeTask,
} from "@/lib/api";
import {
  clampNumber,
  DEFAULT_FPS,
  detailToEpisodeSummary,
  getClipsSignature,
} from "@/lib/clipPlayback";
import type { PendingConflictAction } from "@/lib/collaboration";
import { formatMessage, useLocale } from "@/lib/i18n";
import { LruCache } from "@/lib/lruCache";
import { PlaybackStore } from "@/lib/playbackStore";
import { SpritePreviewStore } from "@/lib/spritePreviewStore";
import { TelemetryBlockStore } from "@/lib/telemetryBlockStore";
import { useRovonSettings } from "@/lib/settings";
import { useEpisodePresence } from "@/lib/useEpisodePresence";
import { useIsDesktop } from "@/lib/useViewport";
import { recordRecentDataset } from "@/lib/workspacePreferences";
import type {
  AuthSession,
  CameraInfo,
  DatasetMutationEvent,
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
  ImportDatasetResult,
  PaginatedDatasetEpisodesResponse,
  PresenceParticipant,
  TeamPermissions,
  TeamSettingsChangedEvent,
  TeamSummary,
} from "@/types/rovon";

type MobileDrawer = "none" | "episodes" | "inspector";

const SELECTED_TEAM_STORAGE_KEY = "rovon.selected_team_id";
const EPISODE_PAGE_SIZE = 200;
const EPISODE_DETAIL_CACHE_CAPACITY = 256;
const SEARCH_DEBOUNCE_MS = 200;
// Delay heavy <video> seeks, shard switches, and telemetry fetches during arrow-key long-press repeats.
const EPISODE_NAV_DEBOUNCE_MS = 80;
const PREFETCH_NEIGHBOR_OFFSETS = [-1, 1, 2] as const;
const SPRITE_WARM_DELAY_MS = 50;
const TELEMETRY_WARM_DELAY_MS = 120;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

interface KeyboardShortcutHandlers {
  visibleEpisodesRef: React.RefObject<EpisodeSummary[]>;
  selectedEpisodeIdRef: React.RefObject<string>;
  modalOpen: boolean;
  canEdit: boolean;
  frameSkipStep: number;
  onSelectEpisode: (episodeId: string, options?: { debounceMedia?: boolean }) => void;
  onTogglePlay: () => void;
  onStepFrame: (delta: number) => void;
  onTrimIn: () => void;
  onTrimOut: () => void;
  onSplitCurrent: () => void;
  onDeleteSelected: () => void;
  onUndo: () => void;
  onRedo: () => void;
}

function useKeyboardNavigation(handlers: KeyboardShortcutHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const pendingArrowDeltaRef = useRef<number>(0);
  const arrowRafIdRef = useRef<number | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const h = handlersRef.current;
      if (h.modalOpen || isEditableTarget(event.target)) {
        return;
      }

      const lowerKey = event.key.toLowerCase();
      if (event.metaKey || event.ctrlKey) {
        if (!h.canEdit) {
          return;
        }
        if (lowerKey === "z") {
          event.preventDefault();
          if (event.shiftKey) {
            h.onRedo();
          } else {
            h.onUndo();
          }
        } else if (lowerKey === "y" && event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          h.onRedo();
        }
        return;
      }

      if (event.code === "Space") {
        event.preventDefault();
        h.onTogglePlay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        h.onStepFrame(event.shiftKey ? -h.frameSkipStep : -1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        h.onStepFrame(event.shiftKey ? h.frameSkipStep : 1);
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const list = h.visibleEpisodesRef.current;
        if (list.length === 0) {
          return;
        }
        event.preventDefault();
        // Coalesce OS key-repeat events into a single move per animation frame to prevent UI lockups.
        pendingArrowDeltaRef.current += event.key === "ArrowUp" ? -1 : 1;
        if (arrowRafIdRef.current !== null || typeof window === "undefined") {
          return;
        }
        arrowRafIdRef.current = window.requestAnimationFrame(() => {
          arrowRafIdRef.current = null;
          const delta = pendingArrowDeltaRef.current;
          pendingArrowDeltaRef.current = 0;
          if (delta === 0) {
            return;
          }
          const latest = handlersRef.current;
          const episodes = latest.visibleEpisodesRef.current;
          if (episodes.length === 0) {
            return;
          }
          const currentId = latest.selectedEpisodeIdRef.current;
          const currentIdx = episodes.findIndex((ep) => ep.id === currentId);
          const nextIdx =
            currentIdx < 0 ? 0 : clampNumber(currentIdx + delta, 0, episodes.length - 1);
          const nextId = episodes[nextIdx]?.id;
          if (!nextId || nextId === currentId) {
            return;
          }
          latest.onSelectEpisode(nextId, { debounceMedia: true });
        });
      } else if (lowerKey === "i") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onTrimIn();
      } else if (lowerKey === "o") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onTrimOut();
      } else if (lowerKey === "s") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onSplitCurrent();
      } else if (event.key === "Delete" || event.key === "Backspace") {
        if (!h.canEdit) return;
        event.preventDefault();
        h.onDeleteSelected();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (arrowRafIdRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(arrowRafIdRef.current);
        arrowRafIdRef.current = null;
      }
      pendingArrowDeltaRef.current = 0;
    };
  }, []);
}

export interface CurationStudioProps {
  initialDatasetId: string;
  authSession: AuthSession;
  isLoggingOut: boolean;
  logoutError?: string;
  onLogout: () => void;
}

export function CurationStudio({
  initialDatasetId,
  authSession,
  isLoggingOut,
  logoutError = "",
  onLogout,
}: CurationStudioProps) {
  const navigate = useNavigate();
  const { messages } = useLocale();
  const {
    settings,
    setShowDeleted,
    setConfirmBeforeDelete,
    setAutoPlay,
    setShowPresenceViewers,
    setShowConflictModal,
  } = useRovonSettings();

  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [selectedTeamId, setSelectedTeamId] = useState<string>("");
  const [selectedTeamPermissions, setSelectedTeamPermissions] = useState<TeamPermissions | null>(null);
  const [datasetNotFound, setDatasetNotFound] = useState<boolean>(false);

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>(initialDatasetId);
  const [datasetCameras, setDatasetCameras] = useState<CameraInfo[]>([]);
  const [allEpisodes, setAllEpisodes] = useState<EpisodeSummary[]>([]);
  const [totalMatchingCount, setTotalMatchingCount] = useState<number>(0);
  const [activeEpisodeCount, setActiveEpisodeCount] = useState<number>(0);
  const [deletedEpisodeCount, setDeletedEpisodeCount] = useState<number>(0);
  const [hasMoreEpisodes, setHasMoreEpisodes] = useState<boolean>(false);
  const [isLoadingMoreEpisodes, setIsLoadingMoreEpisodes] = useState<boolean>(false);

  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>("");
  const [episodeDetail, setEpisodeDetail] = useState<EpisodeDetail | null>(null);
  const [committedMediaDetail, setCommittedMediaDetail] = useState<EpisodeDetail | null>(null);
  const [historyState, setHistoryState] = useState<EditHistoryState | null>(null);
  const [selectedMergeIds, setSelectedMergeIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");

  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanRevision, setScanRevision] = useState<number>(0);
  const [isLoadingDataset, setIsLoadingDataset] = useState<boolean>(true);
  const [isMutatingEpisode, setIsMutatingEpisode] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [isImportModalOpen, setIsImportModalOpen] = useState<boolean>(false);
  const [showTelemetryGraph, setShowTelemetryGraph] = useState<boolean>(
    () => settings.defaultTelemetryExpanded,
  );

  const [showLeftPane, setShowLeftPane] = useState<boolean>(true);
  const [showRightPane, setShowRightPane] = useState<boolean>(false);
  const [mobileDrawer, setMobileDrawer] = useState<MobileDrawer>("none");

  const [activeClipIndex, setActiveClipIndex] = useState<number>(0);
  const [isWaitingForSyncBarrier, setIsWaitingForSyncBarrier] = useState<boolean>(false);
  const [remoteUpdatedNotice, setRemoteUpdatedNotice] = useState<boolean>(false);
  const [draftSyncRevision, setDraftSyncRevision] = useState<number>(0);
  const [conflictDialogState, setConflictDialogState] =
    useState<EditConflictDialogState | null>(null);
  const [isResolvingConflict, setIsResolvingConflict] = useState<boolean>(false);

  const playbackStore = useMemo(() => new PlaybackStore(), []);
  const playbackStoreRef = useRef<PlaybackStore>(playbackStore);
  playbackStoreRef.current = playbackStore;

  useEffect(() => {
    playbackStore.setPlaybackRate(settings.defaultPlaybackRate);
  }, [playbackStore, settings.defaultPlaybackRate]);
  const spritePreviewStore = useMemo(() => new SpritePreviewStore(), []);
  const telemetryBlockStore = useMemo(() => new TelemetryBlockStore(), []);

  const selectedDatasetIdRef = useRef<string>("");
  selectedDatasetIdRef.current = selectedDatasetId;
  const selectedTeamIdRef = useRef<string>("");
  selectedTeamIdRef.current = selectedTeamId;
  const teamBootstrapAbortRef = useRef<AbortController | null>(null);
  const datasetCamerasRef = useRef<CameraInfo[]>([]);
  datasetCamerasRef.current = datasetCameras;

  const pendingMediaTimerRef = useRef<number | null>(null);
  const pendingFallbackAbortRef = useRef<AbortController | null>(null);
  const prefetchControllersRef = useRef<AbortController[]>([]);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  const episodeDetailCacheRef = useRef<LruCache<string, EpisodeDetail>>(
    new LruCache<string, EpisodeDetail>(EPISODE_DETAIL_CACHE_CAPACITY),
  );
  const episodeDetailRef = useRef<EpisodeDetail | null>(null);
  episodeDetailRef.current = episodeDetail;
  const committedMediaDetailRef = useRef<EpisodeDetail | null>(null);
  committedMediaDetailRef.current = committedMediaDetail;
  const selectedEpisodeIdRef = useRef<string>("");
  selectedEpisodeIdRef.current = selectedEpisodeId;
  const scanRevisionRef = useRef<number>(0);
  scanRevisionRef.current = scanRevision;
  const allEpisodesRef = useRef<EpisodeSummary[]>([]);
  allEpisodesRef.current = allEpisodes;
  const allEpisodesLengthRef = useRef<number>(0);
  allEpisodesLengthRef.current = allEpisodes.length;
  const nextCursorRef = useRef<string | null>(null);
  const isLoadingMoreRef = useRef<boolean>(false);
  isLoadingMoreRef.current = isLoadingMoreEpisodes;

  const bootstrapCompletedRef = useRef<boolean>(false);
  const skipNextPageFetchKeyRef = useRef<string | null>(null);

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

  useEffect(() => {
    return () => {
      clearPendingNavigation();
      loadMoreAbortRef.current?.abort();
      teamBootstrapAbortRef.current?.abort();
      spritePreviewStore.destroy();
      telemetryBlockStore.destroy();
      playbackStore.destroy();
    };
  }, [clearPendingNavigation, playbackStore, spritePreviewStore, telemetryBlockStore]);

  // Deferred background warming of 100-episode WebP sprite sheets without competing with initial LCP.
  useEffect(() => {
    if (!selectedDatasetId || datasetCameras.length === 0 || allEpisodes.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      spritePreviewStore.warmBlocksForEpisodes(
        selectedDatasetId,
        datasetCameras,
        allEpisodes,
        scanRevision,
        2,
      );
    }, SPRITE_WARM_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [allEpisodes, datasetCameras, scanRevision, selectedDatasetId, spritePreviewStore]);

  // Deferred background warming of 100-episode TLB1 binary telemetry blocks for instant graph scrubbing.
  useEffect(() => {
    if (!selectedDatasetId || allEpisodes.length === 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      telemetryBlockStore.warmBlocksForEpisodes(
        selectedDatasetId,
        allEpisodes,
        scanRevision,
        2,
      );
    }, TELEMETRY_WARM_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [allEpisodes, scanRevision, selectedDatasetId, telemetryBlockStore]);

  useEffect(() => {
    playbackStore.setAutoPlayEnabled(settings.autoPlay);
  }, [playbackStore, settings.autoPlay]);

  // Only re-render page when discrete clip boundary or sync-barrier changes (NOT on play/pause/RAF frames).
  useEffect(() => {
    return playbackStore.subscribeStatus((snapshot) => {
      setActiveClipIndex((prev) =>
        prev === snapshot.activeClipIndex ? prev : snapshot.activeClipIndex,
      );
      setIsWaitingForSyncBarrier((prev) =>
        prev === snapshot.isWaitingForSyncBarrier ? prev : snapshot.isWaitingForSyncBarrier,
      );
    });
  }, [playbackStore]);

  const isDesktop = useIsDesktop();
  useEffect(() => {
    if (isDesktop) {
      setMobileDrawer("none");
    }
  }, [isDesktop]);

  useEffect(() => {
    if (mobileDrawer === "none") {
      return;
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileDrawer("none");
      }
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [mobileDrawer]);

  const visibleEpisodes = useMemo(
    () => (settings.showDeleted ? allEpisodes : allEpisodes.filter((ep) => !ep.is_deleted)),
    [allEpisodes, settings.showDeleted],
  );
  const visibleEpisodesRef = useRef<EpisodeSummary[]>([]);
  visibleEpisodesRef.current = visibleEpisodes;

  const committedActiveClip = useMemo(() => {
    if (!committedMediaDetail || committedMediaDetail.clips.length === 0) {
      return null;
    }
    return committedMediaDetail.clips[activeClipIndex] ?? committedMediaDetail.clips[0] ?? null;
  }, [committedMediaDetail, activeClipIndex]);

  const committedClipsSignature = useMemo(
    () => (committedMediaDetail ? getClipsSignature(committedMediaDetail.clips) : ""),
    [committedMediaDetail],
  );

  const selectedEpisodeSummary = useMemo(
    () => allEpisodes.find((ep) => ep.id === selectedEpisodeId) ?? null,
    [allEpisodes, selectedEpisodeId],
  );

  const selectedEpisodeIndex =
    selectedEpisodeSummary?.episode_index ??
    (episodeDetail?.id === selectedEpisodeId ? episodeDetail.episode_index : null);

  const selectedEpisodeDeleted =
    selectedEpisodeSummary?.is_deleted ??
    (episodeDetail?.id === selectedEpisodeId ? episodeDetail.is_deleted : false);

  const selectedTeamSummary = useMemo(
    () => teams.find((team) => team.id === selectedTeamId) ?? null,
    [teams, selectedTeamId],
  );
  const activePermissions = selectedTeamPermissions ?? selectedTeamSummary?.my_permissions ?? null;
  const canEdit = Boolean(activePermissions?.can_edit);
  const canImport = Boolean(activePermissions?.can_import);
  const canExport = Boolean(activePermissions?.can_export);
  const canForceRelease = Boolean(activePermissions?.can_manage_members);
  const initialTeamAutoLock = Boolean(
    selectedTeamSummary?.episode_auto_lock && !selectedTeamSummary?.is_personal,
  );

  const presence = useEpisodePresence({
    datasetId: selectedDatasetId,
    selectedEpisodeId,
    currentUserId: authSession.user.id,
    canEdit,
    initialEpisodeAutoLock: initialTeamAutoLock,
    showViewers: settings.showPresenceViewers,
    playbackStore,
  });

  const canEditCurrentEpisode =
    canEdit &&
    !presence.lockedByOther &&
    !presence.isIdleReleased &&
    !presence.takenOverByOwnOtherTab;

  const refreshPresenceRef = useRef(presence.refreshPresence);
  refreshPresenceRef.current = presence.refreshPresence;
  const setAutoLockFromServerRef = useRef(presence.setEpisodeAutoLockFromServer);
  setAutoLockFromServerRef.current = presence.setEpisodeAutoLockFromServer;

  useEffect(() => {
    setRemoteUpdatedNotice(false);
  }, [selectedDatasetId, selectedEpisodeId]);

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
    [cancelNeighborPrefetch],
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
          // Only update external PlaybackStore counters at 0ms; defer React Inspector/Media updates.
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
            episodeDetailCacheRef.current.set(detail.id, detail);
            if (!controller.signal.aborted) {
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
    [clearPendingNavigation, scheduleNeighborPrefetch, spritePreviewStore, telemetryBlockStore],
  );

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
    [scheduleNeighborPrefetch, selectEpisodeImmediate],
  );

  // Debounce server-side episode search to avoid redundant queries while typing.
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (trimmed === debouncedSearchQuery) {
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearchQuery(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery, debouncedSearchQuery]);

  const teamStorageKey = `${SELECTED_TEAM_STORAGE_KEY}.${authSession.user.id}`;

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
        applyPagePayload(bootstrap.initial_page, { cacheVersion });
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
    [applyPagePayload, debouncedSearchQuery, teamStorageKey],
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
            includeDeleted: settings.showDeleted,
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
              includeDeleted: settings.showDeleted,
              signal: controller.signal,
            });
          } else {
            throw err;
          }
        }
        if (controller.signal.aborted) {
          return;
        }
        applyBootstrapPayload(bootstrap, settings.showDeleted, scanRevisionRef.current);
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
      settings.showDeleted,
      spritePreviewStore,
      teamStorageKey,
      telemetryBlockStore,
    ],
  );

  // Single-roundtrip startup bootstrap scoped to the requested datasetId.
  useEffect(() => {
    const controller = new AbortController();
    const initialIncludeDeleted = settings.showDeleted;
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
        applyBootstrapPayload(bootstrap, initialIncludeDeleted, 0);
        if (bootstrap.selected_team_id && bootstrap.selected_dataset_id) {
          recordRecentDataset(
            authSession.user.id,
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

    const pageKey = `${selectedDatasetId}|${settings.showDeleted}|${debouncedSearchQuery}|${scanRevision}`;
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
      includeDeleted: settings.showDeleted,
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
    scanRevision,
    selectedDatasetId,
    settings.showDeleted,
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
      includeDeleted: settings.showDeleted,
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
    debouncedSearchQuery,
    hasMoreEpisodes,
    isLoadingDataset,
    selectedDatasetId,
    settings.showDeleted,
  ]);

  const silentlySyncDatasetWindow = useCallback(
    async (datasetId: string, preferredEpisodeId?: string) => {
      try {
        const windowLimit = Math.max(EPISODE_PAGE_SIZE, allEpisodesLengthRef.current);
        const payload = await fetchPaginatedDatasetEpisodes(datasetId, {
          offset: 0,
          limit: windowLimit,
          query: debouncedSearchQuery || undefined,
          includeDeleted: settings.showDeleted,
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
    [debouncedSearchQuery, selectEpisodeImmediate, settings.showDeleted],
  );

  const getKnownEpisodeVersion = useCallback((episodeId: string): number | undefined => {
    if (episodeDetailRef.current?.id === episodeId && episodeDetailRef.current.version !== undefined) {
      return episodeDetailRef.current.version;
    }
    const cached = episodeDetailCacheRef.current.get(episodeId);
    if (cached?.version !== undefined) {
      return cached.version;
    }
    return allEpisodesRef.current.find((ep) => ep.id === episodeId)?.version;
  }, []);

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
            playbackStore.setEpisode(fresh, {
              preservePlayback: true,
              frameBeforeEdit: playbackStore.getLiveFrame(),
              cacheVersion: scanRevisionRef.current,
            });
          }
        } catch {
          // Episode may have been deleted or merged away; silentlySyncDatasetWindow already updated selection.
        }
      }
    },
    [playbackStore, silentlySyncDatasetWindow],
  );

  // Real-time SSE delta sync from PostgreSQL LISTEN/NOTIFY across concurrent editors.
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
      const scopedLocalActorId = localActorId
        ? `${authSession.user.id}:${localActorId}`
        : null;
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
  }, [authSession.user.id, loadTeamWorkspace, selectedDatasetId, silentlySyncDatasetWindow]);

  const handleRescan = useCallback(async () => {
    setIsScanning(true);
    setErrorMessage("");
    try {
      const scanRes = await triggerScan(selectedTeamIdRef.current || undefined);
      if (scanRes.errors.length > 0) {
        setErrorMessage(scanRes.errors[0]);
      }
      episodeDetailCacheRef.current.clear();
      await loadTeamWorkspace(selectedTeamIdRef.current || undefined, selectedDatasetIdRef.current || undefined);
      setScanRevision((prev) => prev + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setIsScanning(false);
    }
  }, [loadTeamWorkspace]);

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
      if (!detail) {
        return;
      }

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
    [clearPendingNavigation, playbackStore],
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
    [clearPendingNavigation, playbackStore, silentlySyncDatasetWindow],
  );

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
        void presence.refreshPresence();
        setErrorMessage(formatLockedError(err));
        return;
      }
      if (err instanceof ApiError && err.status === 409 && selectedDatasetId) {
        if (!settings.showConflictModal) {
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
      presence,
      refreshAfterConflict,
      selectedDatasetId,
      settings.showConflictModal,
    ],
  );

  const handleTrimEpisode = useCallback(
    async (episodeId: string, startFrame: number, endFrame: number) => {
      if (isMutatingEpisode) {
        return;
      }
      presence.recordActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await trimEpisode(
          episodeId,
          startFrame,
          endFrame,
          getKnownEpisodeVersion(episodeId),
        );
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit,
          trimStartOffset: startFrame,
        });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to trim episode",
          {
            kind: "trim",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            startFrame,
            endFrame,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      presence,
    ],
  );

  const handleTrimStartAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode || detail.length <= 1) {
      return;
    }
    const liveFrame = playbackStore.getLiveFrame();
    if (liveFrame <= 0) {
      return;
    }
    void handleTrimEpisode(detail.id, liveFrame, Math.max(liveFrame, detail.length - 1));
  }, [handleTrimEpisode, isMutatingEpisode, playbackStore]);

  const handleTrimEndAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode || detail.length <= 1) {
      return;
    }
    const liveFrame = playbackStore.getLiveFrame();
    if (liveFrame >= detail.length - 1) {
      return;
    }
    void handleTrimEpisode(detail.id, 0, liveFrame);
  }, [handleTrimEpisode, isMutatingEpisode, playbackStore]);

  const handleResetTrim = useCallback(
    async (episodeId: string) => {
      if (isMutatingEpisode) {
        return;
      }
      presence.recordActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await resetEpisodeTrim(episodeId, getKnownEpisodeVersion(episodeId));
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit,
        });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to reset trim",
          {
            kind: "reset_trim",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      presence,
    ],
  );

  const handleResetTrimCurrent = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (detail) {
      void handleResetTrim(detail.id);
    }
  }, [handleResetTrim]);

  const handleUpdateTask = useCallback(
    async (episodeId: string, taskText: string) => {
      if (isMutatingEpisode) {
        return;
      }
      presence.recordActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await updateEpisodeTask(
          episodeId,
          taskText,
          getKnownEpisodeVersion(episodeId),
        );
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit,
        });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to update task",
          {
            kind: "task",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            taskText,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      presence,
    ],
  );

  const handleSplitEpisode = useCallback(
    async (episodeId: string, splitAtFrame: number) => {
      if (isMutatingEpisode) {
        return;
      }
      presence.recordActivity();
      playbackStore.pause();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await splitEpisode(
          episodeId,
          splitAtFrame,
          getKnownEpisodeVersion(episodeId),
        );
        await applyStructuralEditResult(result, { pauseAtStart: true });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to split episode",
          {
            kind: "split",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            splitAtFrame,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [
      applyStructuralEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      presence,
    ],
  );

  const handleSplitAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode) {
      return;
    }
    const liveFrame = playbackStore.getLiveFrame();
    if (liveFrame <= 0 || liveFrame >= detail.length - 1) {
      return;
    }
    void handleSplitEpisode(detail.id, liveFrame);
  }, [handleSplitEpisode, isMutatingEpisode, playbackStore]);

  const handleReorderClips = useCallback(
    async (episodeId: string, clipIndices: number[]) => {
      if (isMutatingEpisode) {
        return;
      }
      presence.recordActivity();
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await reorderEpisodeClips(
          episodeId,
          clipIndices,
          getKnownEpisodeVersion(episodeId),
        );
        await applyInPlaceEditResult(result, {
          preservePlayback: false,
          frameBeforeEdit,
          resetFrameToZero: true,
        });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to reorder clips",
          {
            kind: "reorder_clips",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            clipIndices,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [
      applyInPlaceEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      presence,
    ],
  );

  const handleUnmergeClip = useCallback(
    async (episodeId: string, clipIndex: number) => {
      if (isMutatingEpisode) {
        return;
      }
      presence.recordActivity();
      playbackStore.pause();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await unmergeClip(
          episodeId,
          clipIndex,
          getKnownEpisodeVersion(episodeId),
        );
        await applyStructuralEditResult(result, { pauseAtStart: true });
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to unmerge clip",
          {
            kind: "unmerge",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
            clipIndex,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [
      applyStructuralEditResult,
      getKnownEpisodeVersion,
      handleEditFailure,
      isMutatingEpisode,
      playbackStore,
      presence,
    ],
  );

  const handleMergeSelected = useCallback(async () => {
    if (!selectedDatasetId || selectedMergeIds.length < 2 || isMutatingEpisode) {
      return;
    }
    const orderedIds = allEpisodes
      .filter((ep) => selectedMergeIds.includes(ep.id))
      .map((ep) => ep.id);
    if (orderedIds.length < 2) {
      return;
    }
    const expectedVersions: Record<string, number> = {};
    let hasAllVersions = true;
    for (const id of orderedIds) {
      const ver = getKnownEpisodeVersion(id);
      if (ver === undefined) {
        hasAllVersions = false;
        break;
      }
      expectedVersions[id] = ver;
    }
    presence.recordActivity();
    playbackStore.pause();
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await mergeEpisodes(
        selectedDatasetId,
        orderedIds,
        hasAllVersions ? expectedVersions : undefined,
      );
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to merge episodes",
        { kind: "merge", datasetId: selectedDatasetId, episodeIds: orderedIds },
        orderedIds,
      );
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    allEpisodes,
    applyStructuralEditResult,
    getKnownEpisodeVersion,
    handleEditFailure,
    isMutatingEpisode,
    playbackStore,
    presence,
    selectedDatasetId,
    selectedMergeIds,
  ]);

  const handleUndo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_undo || isMutatingEpisode) {
      return;
    }
    presence.recordActivity();
    playbackStore.pause();
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await undoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to undo",
        { kind: "undo", datasetId: selectedDatasetId, actionLabel: historyState.undo_label },
        [],
      );
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    handleEditFailure,
    historyState,
    isMutatingEpisode,
    playbackStore,
    presence,
    selectedDatasetId,
    selectedEpisodeId,
  ]);

  const handleRedo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_redo || isMutatingEpisode) {
      return;
    }
    presence.recordActivity();
    playbackStore.pause();
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await redoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      await handleEditFailure(
        err,
        "Failed to redo",
        { kind: "redo", datasetId: selectedDatasetId, actionLabel: historyState.redo_label },
        [],
      );
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    handleEditFailure,
    historyState,
    isMutatingEpisode,
    playbackStore,
    presence,
    selectedDatasetId,
    selectedEpisodeId,
  ]);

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
        if (!settings.showDeleted) {
          setTotalMatchingCount((count) => Math.max(0, count + (deleted ? -1 : 1)));
        }
      }

      setAllEpisodes((prev) =>
        prev.map((ep) =>
          ep.id === episodeId
            ? { ...ep, is_deleted: deleted, version: version ?? ep.version }
            : ep,
        ),
      );
      setEpisodeDetail((prev) => {
        if (!prev || prev.id !== episodeId) {
          return prev;
        }
        const updated = {
          ...prev,
          is_deleted: deleted,
          version: version ?? prev.version,
          history: history ?? prev.history,
        };
        episodeDetailRef.current = updated;
        return updated;
      });
      if (selectedEpisodeIdRef.current === episodeId) {
        setRemoteUpdatedNotice(false);
      }
      if (history) {
        setHistoryState(history);
      }
      if (deleted && !settings.showDeleted && selectedEpisodeIdRef.current === episodeId) {
        const nextActive = allEpisodes.find((ep) => ep.id !== episodeId && !ep.is_deleted);
        if (nextActive) {
          selectEpisodeImmediate(nextActive.id);
        }
      }
    },
    [allEpisodes, selectEpisodeImmediate, settings.showDeleted],
  );

  const handleDeleteEpisode = useCallback(
    async (episodeId: string) => {
      presence.recordActivity();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await deleteEpisode(episodeId, getKnownEpisodeVersion(episodeId));
        applyEpisodeDeletionState(res.id, res.is_deleted, res.history, res.version);
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to delete episode",
          {
            kind: "delete",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyEpisodeDeletionState, getKnownEpisodeVersion, handleEditFailure, presence],
  );

  const handleRestoreEpisode = useCallback(
    async (episodeId: string) => {
      presence.recordActivity();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await restoreEpisode(episodeId, getKnownEpisodeVersion(episodeId));
        applyEpisodeDeletionState(res.id, res.is_deleted, res.history, res.version);
      } catch (err) {
        await handleEditFailure(
          err,
          "Failed to restore episode",
          {
            kind: "restore",
            episodeId,
            episodeIndex:
              allEpisodesRef.current.find((ep) => ep.id === episodeId)?.episode_index ?? null,
          },
          [episodeId],
        );
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyEpisodeDeletionState, getKnownEpisodeVersion, handleEditFailure, presence],
  );

  const handleAdoptConflictLatest = useCallback(async () => {
    if (!conflictDialogState) {
      return;
    }
    const { action } = conflictDialogState;
    const affectedIds =
      "episodeId" in action && action.episodeId
        ? [action.episodeId]
        : action.kind === "merge"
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
  }, [conflictDialogState, refreshAfterConflict, selectedDatasetId]);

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
          const result = await updateEpisodeTask(
            action.episodeId,
            action.taskText,
            latestVersion,
          );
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
          const result = await splitEpisode(
            action.episodeId,
            action.splitAtFrame,
            latestVersion,
          );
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
          const result = await unmergeClip(
            action.episodeId,
            action.clipIndex,
            latestVersion,
          );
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
        void presence.refreshPresence();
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
    presence,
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
  }, [conflictDialogState, refreshAfterConflict]);

  const handleImported = useCallback(
    async (result: ImportDatasetResult) => {
      clearPendingNavigation();
      episodeDetailCacheRef.current.clear();
      if (result.dataset_id && result.dataset_id !== selectedDatasetIdRef.current) {
        navigate(`/datasets/${encodeURIComponent(result.dataset_id)}`);
        return;
      }
      await loadTeamWorkspace(
        result.team_id ?? (selectedTeamIdRef.current || undefined),
        result.dataset_id,
      );
      setScanRevision((prev) => prev + 1);
    },
    [clearPendingNavigation, loadTeamWorkspace, navigate],
  );

  const handleExportZip = useCallback(async () => {
    if (!selectedDatasetId) {
      return;
    }
    setIsExporting(true);
    setExportProgress(0);
    setErrorMessage("");
    try {
      await exportDatasetZip(selectedDatasetId, {
        onProgress: (job) => {
          setExportProgress(job.progress_percent);
        },
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to export ZIP");
    } finally {
      setIsExporting(false);
      setExportProgress(null);
    }
  }, [selectedDatasetId]);

  const handleToggleMergeId = useCallback((episodeId: string) => {
    setSelectedMergeIds((prev) =>
      prev.includes(episodeId) ? prev.filter((id) => id !== episodeId) : [...prev, episodeId],
    );
  }, []);

  const handleClearMergeSelection = useCallback(() => setSelectedMergeIds([]), []);
  const handleOpenImport = useCallback(() => {
    playbackStore.pause();
    setIsImportModalOpen(true);
  }, [playbackStore]);
  const handleCloseDrawer = useCallback(() => setMobileDrawer("none"), []);
  const handleToggleTelemetryGraph = useCallback(
    () => setShowTelemetryGraph((prev) => !prev),
    [],
  );

  const handleToggleLeftPane = useCallback(() => setShowLeftPane((prev) => !prev), []);
  const handleToggleRightPane = useCallback(() => setShowRightPane((prev) => !prev), []);
  const handleToggleLeftDrawer = useCallback(
    () => setMobileDrawer((prev) => (prev === "episodes" ? "none" : "episodes")),
    [],
  );
  const handleToggleRightDrawer = useCallback(
    () => setMobileDrawer((prev) => (prev === "inspector" ? "none" : "inspector")),
    [],
  );
  const handleUndoClick = useCallback(() => {
    void handleUndo();
  }, [handleUndo]);
  const handleRedoClick = useCallback(() => {
    void handleRedo();
  }, [handleRedo]);

  const handleSelectEpisodeDesktop = useCallback(
    (episodeId: string) => selectEpisodeImmediate(episodeId),
    [selectEpisodeImmediate],
  );
  const handleSelectEpisodeMobile = useCallback(
    (episodeId: string) => {
      selectEpisodeImmediate(episodeId);
      setMobileDrawer("none");
    },
    [selectEpisodeImmediate],
  );
  const handleOpenImportMobile = useCallback(() => {
    playbackStore.pause();
    setMobileDrawer("none");
    setIsImportModalOpen(true);
  }, [playbackStore]);

  const handleTrimEpisodeStable = useCallback(
    (episodeId: string, startFrame: number, endFrame: number) => {
      void handleTrimEpisode(episodeId, startFrame, endFrame);
    },
    [handleTrimEpisode],
  );
  const handleResetTrimStable = useCallback(
    (episodeId: string) => {
      void handleResetTrim(episodeId);
    },
    [handleResetTrim],
  );
  const handleUpdateTaskStable = useCallback(
    (episodeId: string, taskText: string) => {
      void handleUpdateTask(episodeId, taskText);
    },
    [handleUpdateTask],
  );
  const handleSplitEpisodeStable = useCallback(
    (episodeId: string, splitAtFrame: number) => {
      void handleSplitEpisode(episodeId, splitAtFrame);
    },
    [handleSplitEpisode],
  );
  const handleReorderClipsStable = useCallback(
    (episodeId: string, clipIndices: number[]) => {
      void handleReorderClips(episodeId, clipIndices);
    },
    [handleReorderClips],
  );
  const handleUnmergeClipStable = useCallback(
    (episodeId: string, clipIndex: number) => {
      void handleUnmergeClip(episodeId, clipIndex);
    },
    [handleUnmergeClip],
  );

  useKeyboardNavigation({
    visibleEpisodesRef,
    selectedEpisodeIdRef,
    modalOpen: isImportModalOpen || Boolean(conflictDialogState),
    canEdit: canEditCurrentEpisode,
    frameSkipStep: settings.frameSkipStep,
    onSelectEpisode: selectEpisodeImmediate,
    onTogglePlay: playbackStore.togglePlay,
    onStepFrame: playbackStore.stepFrame,
    onTrimIn: handleTrimStartAtLiveFrame,
    onTrimOut: handleTrimEndAtLiveFrame,
    onSplitCurrent: handleSplitAtLiveFrame,
    onDeleteSelected: () => {
      const targetId = selectedEpisodeIdRef.current;
      const currentSummary = visibleEpisodesRef.current.find((ep) => ep.id === targetId);
      const isDeleted =
        currentSummary?.is_deleted ??
        (episodeDetailRef.current?.id === targetId ? episodeDetailRef.current.is_deleted : false);
      if (targetId && !isDeleted && !isMutatingEpisode) {
        void handleDeleteEpisode(targetId);
      }
    },
    onUndo: handleUndoClick,
    onRedo: handleRedoClick,
  });

  const sharedSidebarProps = {
    episodes: allEpisodes,
    selectedEpisodeId,
    selectedDatasetId,
    selectedMergeIds,
    searchQuery,
    showDeleted: settings.showDeleted,
    exportableCount: activeEpisodeCount,
    totalMatchingCount,
    deletedCount: deletedEpisodeCount,
    hasMore: hasMoreEpisodes,
    isLoadingMore: isLoadingMoreEpisodes,
    isLoadingEpisodes: isLoadingDataset,
    isExporting,
    exportProgress,
    isMutating: isMutatingEpisode,
    canEdit,
    canImport,
    canExport,
    presenceByEpisode: presence.presenceByEpisode,
    episodeAutoLock: presence.episodeAutoLock,
    onSearchChange: setSearchQuery,
    onToggleMergeId: handleToggleMergeId,
    onClearMergeSelection: handleClearMergeSelection,
    onMergeSelected: handleMergeSelected,
    onExportZip: handleExportZip,
    onLoadMore: handleLoadMoreEpisodes,
  };

  const sharedInspectorProps = {
    episode: episodeDetail,
    selectedSummary: selectedEpisodeSummary,
    playbackStore,
    isLoading: isLoadingDataset,
    isMutating: isMutatingEpisode,
    canEdit: canEditCurrentEpisode,
    hasBaseEditPermission: canEdit,
    confirmBeforeDelete: settings.confirmBeforeDelete,
    lockedByOther: presence.lockedByOther,
    otherEditorsOnEpisode: presence.otherEditorsOnEpisode,
    isIdleReleased: presence.isIdleReleased,
    idleWarningSecondsLeft: presence.idleWarningSecondsLeft,
    takenOverByOwnOtherTab: presence.takenOverByOwnOtherTab,
    canForceRelease,
    episodeAutoLock: presence.episodeAutoLock,
    remoteUpdatedNotice,
    draftSyncRevision,
    onContinueEditing: () => {
      void presence.continueEditing();
    },
    onResumeEditing: () => {
      void presence.resumeEditing();
    },
    onForceReleaseLock: (epId: string) => {
      void presence.forceReleaseLock(epId, false);
    },
    onApplyRemoteUpdate: () => {
      setRemoteUpdatedNotice(false);
    },
    onDeleteEpisode: handleDeleteEpisode,
    onRestoreEpisode: handleRestoreEpisode,
    onTrimEpisode: handleTrimEpisodeStable,
    onResetTrim: handleResetTrimStable,
    onUpdateTask: handleUpdateTaskStable,
    onSplitEpisode: handleSplitEpisodeStable,
    onReorderClips: handleReorderClipsStable,
    onUnmergeClip: handleUnmergeClipStable,
  };

  const activeDatasetSummary = useMemo(
    () => datasets.find((ds) => ds.id === selectedDatasetId) ?? null,
    [datasets, selectedDatasetId],
  );
  const displayDatasetName = activeDatasetSummary?.name || selectedDatasetId;

  if (datasetNotFound) {
    return (
      <div className="flex h-dvh w-full flex-col items-center justify-center bg-zinc-50 px-6 text-center text-zinc-900 dark:bg-neutral-950 dark:text-neutral-100">
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg border border-zinc-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <Database className="h-5 w-5 text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
        </div>
        <h1 className="text-base font-semibold text-zinc-900 dark:text-neutral-100">
          {messages.studio.datasetNotFoundTitle}
        </h1>
        <p className="mt-1 max-w-sm text-xs text-zinc-500 dark:text-neutral-400">
          {messages.studio.datasetNotFoundDescription}
        </p>
        <Link to="/datasets" className="mt-5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 gap-1.5 rounded-md border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>{messages.studio.returnHome}</span>
          </Button>
        </Link>
      </div>
    );
  }

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-zinc-50 text-zinc-900 dark:bg-neutral-950 dark:text-neutral-100">
      <HeaderBar
        teamId={selectedTeamId || undefined}
        teamName={selectedTeamSummary?.name}
        datasetName={displayDatasetName}
        canEdit={canEdit}
        canImport={canImport}
        selectedEpisodeIndex={selectedEpisodeIndex}
        selectedEpisodeDeleted={selectedEpisodeDeleted}
        errorMessage={errorMessage}
        isScanning={isScanning}
        isMutating={isMutatingEpisode}
        history={historyState}
        showLeftPane={showLeftPane}
        showRightPane={showRightPane}
        isLeftDrawerOpen={mobileDrawer === "episodes"}
        isRightDrawerOpen={mobileDrawer === "inspector"}
        showDeleted={settings.showDeleted}
        confirmBeforeDelete={settings.confirmBeforeDelete}
        autoPlay={settings.autoPlay}
        showPresenceViewers={settings.showPresenceViewers}
        showConflictModal={settings.showConflictModal}
        collaborators={presence.visibleParticipants}
        selfScopedActorId={presence.selfScopedActorId}
        episodeAutoLock={presence.episodeAutoLock}
        authSession={authSession}
        isLoggingOut={isLoggingOut}
        logoutError={logoutError}
        onRescan={handleRescan}
        onUndo={handleUndoClick}
        onRedo={handleRedoClick}
        onToggleLeftPane={handleToggleLeftPane}
        onToggleRightPane={handleToggleRightPane}
        onToggleLeftDrawer={handleToggleLeftDrawer}
        onToggleRightDrawer={handleToggleRightDrawer}
        onToggleShowDeleted={setShowDeleted}
        onToggleConfirmBeforeDelete={setConfirmBeforeDelete}
        onToggleAutoPlay={setAutoPlay}
        onToggleShowPresenceViewers={setShowPresenceViewers}
        onToggleShowConflictModal={setShowConflictModal}
        onJumpToEpisode={handleSelectEpisodeDesktop}
        onLogout={onLogout}
      />

      {errorMessage && (
        <div className="shrink-0 border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 md:hidden dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          {errorMessage}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {showLeftPane && (
          <div className="hidden lg:flex lg:w-64 lg:shrink-0">
            <EpisodeSidebar
              {...sharedSidebarProps}
              onSelectEpisode={handleSelectEpisodeDesktop}
              onOpenImport={handleOpenImport}
            />
          </div>
        )}

        <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-zinc-50 dark:bg-neutral-950">
          <CameraGrid
            datasetId={selectedDatasetId}
            datasetCameras={datasetCameras}
            activeClip={committedActiveClip}
            isLoadingMetadata={isLoadingDataset}
            isWaitingForSyncBarrier={isWaitingForSyncBarrier}
            cacheVersion={scanRevision}
            playbackStore={playbackStore}
            spritePreviewStore={spritePreviewStore}
          />

          <TelemetryGraph
            episodeId={committedMediaDetail?.id ?? ""}
            clipsSignature={committedClipsSignature}
            totalFrames={committedMediaDetail?.length ?? 0}
            clipBoundaries={committedMediaDetail?.clip_boundaries ?? []}
            playbackStore={playbackStore}
            telemetryBlockStore={telemetryBlockStore}
            visible={showTelemetryGraph}
          />

          <TimelineControls
            playbackStore={playbackStore}
            totalFrames={episodeDetail?.length ?? 0}
            fps={episodeDetail?.fps ?? DEFAULT_FPS}
            disabled={!episodeDetail}
            isMutating={isMutatingEpisode}
            canEdit={canEditCurrentEpisode}
            clipBoundaries={episodeDetail?.clip_boundaries ?? []}
            isTrimmed={episodeDetail?.is_trimmed ?? false}
            showTelemetryGraph={showTelemetryGraph}
            onToggleTelemetryGraph={handleToggleTelemetryGraph}
            onTrimStart={handleTrimStartAtLiveFrame}
            onTrimEnd={handleTrimEndAtLiveFrame}
            onSplit={handleSplitAtLiveFrame}
            onResetTrim={handleResetTrimCurrent}
          />
        </main>

        {showRightPane && (
          <div className="hidden lg:flex lg:w-80 lg:shrink-0">
            <InspectorPane {...sharedInspectorProps} />
          </div>
        )}

        {/* Mobile & tablet slide-over drawers (hidden automatically at desktop lg breakpoint) */}
        {mobileDrawer !== "none" && (
          <div className="lg:hidden">
            <div
              aria-hidden="true"
              onClick={handleCloseDrawer}
              className="fixed inset-0 z-40 bg-slate-900/35 backdrop-blur-[1px] dark:bg-black/60"
            />

            {mobileDrawer === "episodes" && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Episodes drawer"
                className="fixed inset-y-0 left-0 z-50 flex w-[min(88vw,320px)] shadow-xl"
              >
                <EpisodeSidebar
                  {...sharedSidebarProps}
                  onSelectEpisode={handleSelectEpisodeMobile}
                  onOpenImport={handleOpenImportMobile}
                  onClose={handleCloseDrawer}
                />
              </div>
            )}

            {mobileDrawer === "inspector" && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Inspector drawer"
                className="fixed inset-y-0 right-0 z-50 flex w-[min(92vw,360px)] shadow-xl"
              >
                <InspectorPane {...sharedInspectorProps} onClose={handleCloseDrawer} />
              </div>
            )}
          </div>
        )}
      </div>

      <ImportDatasetModal
        open={isImportModalOpen}
        teamId={selectedTeamId || undefined}
        teamName={selectedTeamSummary?.name}
        onOpenChange={setIsImportModalOpen}
        onImportStart={playbackStore.pause}
        onImported={handleImported}
      />

      <ConflictResolutionDialog
        conflict={conflictDialogState}
        isResolving={isResolvingConflict}
        onAdoptLatest={() => void handleAdoptConflictLatest()}
        onOverwriteWithMine={() => void handleOverwriteConflict()}
        onSkipHistoryConflict={() => void handleSkipConflictHistory()}
      />
    </div>
  );
}
