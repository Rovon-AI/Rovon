"use client";

import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AuthGate } from "@/components/AuthGate";
import { CameraGrid } from "@/components/CameraGrid";
import { EpisodeSidebar } from "@/components/EpisodeSidebar";
import { HeaderBar } from "@/components/HeaderBar";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { InspectorPane } from "@/components/InspectorPane";
import { TelemetryGraph } from "@/components/TelemetryGraph";
import { TimelineControls } from "@/components/TimelineControls";
import {
  deleteEpisode,
  exportDatasetZip,
  fetchAuthConfig,
  fetchCurrentSession,
  fetchDatasets,
  fetchEpisodeDetail,
  fetchResolvedDatasetEpisodes,
  isAbortError,
  logoutAccount,
  mergeEpisodes,
  redoEdit,
  reorderEpisodeClips,
  RequestTimeoutError,
  resetEpisodeTrim,
  restoreEpisode,
  setUnauthorizedHandler,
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
  hydrateResolvedDataset,
} from "@/lib/clipPlayback";
import { PlaybackStore } from "@/lib/playbackStore";
import { formatMessage, useLocale } from "@/lib/i18n";
import { useTickLabSettings } from "@/lib/settings";
import { useIsDesktop } from "@/lib/useViewport";
import type {
  AuthConfig,
  AuthSession,
  CameraInfo,
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
  ImportDatasetResult,
} from "@/types/ticklab";

type MobileDrawer = "none" | "episodes" | "inspector";

// Delay heavy <video> seeks, shard switches, and telemetry fetches during arrow-key long-press repeats.
const EPISODE_NAV_DEBOUNCE_MS = 80;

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

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const h = handlersRef.current;
      if (h.modalOpen || isEditableTarget(event.target)) {
        return;
      }

      const lowerKey = event.key.toLowerCase();
      if (event.metaKey || event.ctrlKey) {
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
        h.onStepFrame(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        h.onStepFrame(1);
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        const list = h.visibleEpisodesRef.current;
        if (list.length === 0) {
          return;
        }
        event.preventDefault();
        const currentId = h.selectedEpisodeIdRef.current;
        const currentIdx = list.findIndex((ep) => ep.id === currentId);
        const offset = event.key === "ArrowUp" ? -1 : 1;
        const nextIdx =
          currentIdx < 0 ? 0 : clampNumber(currentIdx + offset, 0, list.length - 1);
        const nextId = list[nextIdx]?.id;
        if (!nextId || nextId === currentId) {
          return;
        }
        h.onSelectEpisode(nextId, { debounceMedia: true });
      } else if (lowerKey === "i") {
        event.preventDefault();
        h.onTrimIn();
      } else if (lowerKey === "o") {
        event.preventDefault();
        h.onTrimOut();
      } else if (lowerKey === "s") {
        event.preventDefault();
        h.onSplitCurrent();
      } else if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        h.onDeleteSelected();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

const DEFAULT_AUTH_CONFIG: AuthConfig = {
  dev_mode_enabled: false,
  registration_enabled: true,
  password_min_length: 5,
  password_max_length: 20,
  username_min_length: 3,
  username_max_length: 32,
};

interface TickLabWorkspaceProps {
  authSession: AuthSession;
  isLoggingOut: boolean;
  onLogout: () => void;
}

function TickLabWorkspace({
  authSession,
  isLoggingOut,
  onLogout,
}: TickLabWorkspaceProps) {
  const { settings, setShowDeleted, setConfirmBeforeDelete, setAutoPlay } = useTickLabSettings();

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>("");
  const [datasetCameras, setDatasetCameras] = useState<CameraInfo[]>([]);
  const [allEpisodes, setAllEpisodes] = useState<EpisodeSummary[]>([]);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>("");
  const [episodeDetail, setEpisodeDetail] = useState<EpisodeDetail | null>(null);
  const [committedMediaDetail, setCommittedMediaDetail] = useState<EpisodeDetail | null>(null);
  const [historyState, setHistoryState] = useState<EditHistoryState | null>(null);
  const [selectedMergeIds, setSelectedMergeIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");

  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanRevision, setScanRevision] = useState<number>(0);
  const [isLoadingDataset, setIsLoadingDataset] = useState<boolean>(false);
  const [isMutatingEpisode, setIsMutatingEpisode] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState<boolean>(false);
  const [showTelemetryGraph, setShowTelemetryGraph] = useState<boolean>(true);

  const [showLeftPane, setShowLeftPane] = useState<boolean>(true);
  const [showRightPane, setShowRightPane] = useState<boolean>(true);
  const [mobileDrawer, setMobileDrawer] = useState<MobileDrawer>("none");

  const [activeClipIndex, setActiveClipIndex] = useState<number>(0);
  const [isWaitingForSyncBarrier, setIsWaitingForSyncBarrier] = useState<boolean>(false);

  const playbackStore = useMemo(() => new PlaybackStore(), []);
  const playbackStoreRef = useRef<PlaybackStore>(playbackStore);
  playbackStoreRef.current = playbackStore;

  const pendingMediaTimerRef = useRef<number | null>(null);
  const pendingFallbackAbortRef = useRef<AbortController | null>(null);

  const clearPendingNavigation = useCallback(() => {
    if (pendingMediaTimerRef.current !== null) {
      window.clearTimeout(pendingMediaTimerRef.current);
      pendingMediaTimerRef.current = null;
    }
    if (pendingFallbackAbortRef.current !== null) {
      pendingFallbackAbortRef.current.abort();
      pendingFallbackAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPendingNavigation();
      playbackStore.destroy();
    };
  }, [clearPendingNavigation, playbackStore]);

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

  const resolvedEpisodesMapRef = useRef<Map<string, EpisodeDetail>>(new Map());
  const episodeDetailRef = useRef<EpisodeDetail | null>(null);
  episodeDetailRef.current = episodeDetail;
  const selectedEpisodeIdRef = useRef<string>("");
  selectedEpisodeIdRef.current = selectedEpisodeId;
  const scanRevisionRef = useRef<number>(0);
  scanRevisionRef.current = scanRevision;

  // Client-side search across in-memory dataset summaries (0ms latency, zero network chatter).
  const filteredEpisodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return allEpisodes;
    }
    return allEpisodes.filter(
      (ep) =>
        ep.task_summary.toLowerCase().includes(q) ||
        String(ep.display_order).includes(q) ||
        String(ep.episode_index).includes(q),
    );
  }, [allEpisodes, searchQuery]);

  const visibleEpisodes = useMemo(
    () => (settings.showDeleted ? filteredEpisodes : filteredEpisodes.filter((ep) => !ep.is_deleted)),
    [filteredEpisodes, settings.showDeleted],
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

  const selectedEpisodeIndex = episodeDetail
    ? episodeDetail.episode_index
    : (selectedEpisodeSummary?.episode_index ?? null);

  const selectedEpisodeDeleted = episodeDetail
    ? episodeDetail.is_deleted
    : (selectedEpisodeSummary?.is_deleted ?? false);

  const refreshDatasets = useCallback(async (preferredId?: string) => {
    try {
      setErrorMessage("");
      const list = await fetchDatasets();
      setDatasets(list);
      setSelectedDatasetId((prev) => {
        if (preferredId && list.some((item) => item.id === preferredId)) {
          return preferredId;
        }
        return prev && list.some((item) => item.id === prev) ? prev : (list[0]?.id ?? "");
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to load datasets");
    }
  }, []);

  useEffect(() => {
    void refreshDatasets();
  }, [refreshDatasets]);

  // Ref-driven zero-dependency selector: immune to effect loops and safe during arrow-key holds.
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
        episodeDetailRef.current = null;
        setEpisodeDetail(null);
        setCommittedMediaDetail(null);
        store.setEpisode(null);
        return;
      }

      const commitResolvedDetail = (detail: EpisodeDetail) => {
        if (selectedEpisodeIdRef.current !== detail.id) {
          return;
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
      };

      const cached = resolvedEpisodesMapRef.current.get(episodeId);
      if (cached) {
        if (options?.debounceMedia) {
          // Highlight + metadata + counter update at 0ms; heavy <video> seek & telemetry wait 80ms.
          episodeDetailRef.current = cached;
          setEpisodeDetail(cached);
          setHistoryState(cached.history);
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
        fetchEpisodeDetail(episodeId, controller.signal)
          .then((detail) => {
            resolvedEpisodesMapRef.current.set(detail.id, detail);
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
    [],
  );

  // Bulk load all curated episodes & resolved clip shard coordinates once on dataset select / rescan.
  useEffect(() => {
    clearPendingNavigation();
    setSelectedMergeIds([]);
    if (!selectedDatasetId) {
      resolvedEpisodesMapRef.current.clear();
      selectedEpisodeIdRef.current = "";
      episodeDetailRef.current = null;
      setDatasetCameras([]);
      setAllEpisodes([]);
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

    fetchResolvedDatasetEpisodes(selectedDatasetId, controller.signal)
      .then((payload) => {
        if (controller.signal.aborted) {
          return;
        }
        const { summaries, detailsById, cameras } = hydrateResolvedDataset(payload);
        resolvedEpisodesMapRef.current = detailsById;
        setDatasetCameras(cameras);
        setAllEpisodes(summaries);
        setHistoryState(payload.history);

        const initialId =
          selectedEpisodeIdRef.current && detailsById.has(selectedEpisodeIdRef.current)
            ? selectedEpisodeIdRef.current
            : (summaries[0]?.id ?? "");
        if (initialId) {
          const initialDetail = detailsById.get(initialId) ?? null;
          selectedEpisodeIdRef.current = initialId;
          episodeDetailRef.current = initialDetail;
          setSelectedEpisodeId(initialId);
          setEpisodeDetail(initialDetail);
          setCommittedMediaDetail(initialDetail);
          playbackStoreRef.current.setEpisode(initialDetail, {
            resetFrame: true,
            cacheVersion: scanRevision,
          });
        } else {
          selectedEpisodeIdRef.current = "";
          episodeDetailRef.current = null;
          setSelectedEpisodeId("");
          setEpisodeDetail(null);
          setCommittedMediaDetail(null);
          playbackStoreRef.current.setEpisode(null);
        }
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
  }, [clearPendingNavigation, selectedDatasetId, scanRevision]);

  const silentlySyncResolvedDataset = useCallback(
    async (datasetId: string, preferredEpisodeId?: string) => {
      try {
        const [payload] = await Promise.all([
          fetchResolvedDatasetEpisodes(datasetId),
          refreshDatasets(datasetId),
        ]);
        const { summaries, detailsById, cameras } = hydrateResolvedDataset(payload);
        resolvedEpisodesMapRef.current = detailsById;
        setDatasetCameras(cameras);
        setAllEpisodes(summaries);
        setHistoryState(payload.history);
        setSelectedMergeIds((prev) => prev.filter((id) => detailsById.has(id)));

        const currentSelected = preferredEpisodeId ?? selectedEpisodeIdRef.current;
        if (currentSelected && detailsById.has(currentSelected)) {
          const updated = detailsById.get(currentSelected) ?? null;
          if (updated && episodeDetailRef.current?.id === currentSelected) {
            episodeDetailRef.current = updated;
            setEpisodeDetail(updated);
            setCommittedMediaDetail(updated);
          }
        } else if (summaries[0]) {
          selectEpisodeImmediate(summaries[0].id, { suppressAutoPlay: true });
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to sync episodes");
      }
    },
    [refreshDatasets, selectEpisodeImmediate],
  );

  const handleRescan = useCallback(async () => {
    setIsScanning(true);
    setErrorMessage("");
    try {
      const scanRes = await triggerScan();
      if (scanRes.errors.length > 0) {
        setErrorMessage(scanRes.errors[0]);
      }
      resolvedEpisodesMapRef.current.clear();
      await refreshDatasets();
      setScanRevision((prev) => prev + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setIsScanning(false);
    }
  }, [refreshDatasets]);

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
        result.episode_detail ?? (targetId ? await fetchEpisodeDetail(targetId) : null);
      setHistoryState(result.history);
      if (!detail) {
        return;
      }

      resolvedEpisodesMapRef.current.set(detail.id, detail);
      setAllEpisodes((prev) =>
        prev.map((ep) => (ep.id === detail.id ? detailToEpisodeSummary(detail) : ep)),
      );
      episodeDetailRef.current = detail;
      setEpisodeDetail(detail);
      setCommittedMediaDetail(detail);
      playbackStore.setEpisode(detail, {
        preservePlayback: options.preservePlayback,
        frameBeforeEdit: options.frameBeforeEdit,
        trimStartOffset: options.trimStartOffset,
        resetFrame: options.resetFrameToZero,
        cacheVersion: scanRevisionRef.current,
      });

      void refreshDatasets(result.dataset_id);
    },
    [clearPendingNavigation, playbackStore, refreshDatasets],
  );

  const applyStructuralEditResult = useCallback(
    async (result: EditMutationResult, options: { pauseAtStart: boolean }) => {
      clearPendingNavigation();
      setHistoryState(result.history);
      const nextId = result.selected_episode_id ?? "";
      const resolvedDetail =
        result.episode_detail ?? (nextId ? await fetchEpisodeDetail(nextId) : null);

      if (resolvedDetail) {
        resolvedEpisodesMapRef.current.set(resolvedDetail.id, resolvedDetail);
        selectedEpisodeIdRef.current = resolvedDetail.id;
        episodeDetailRef.current = resolvedDetail;
        setSelectedEpisodeId(resolvedDetail.id);
        setEpisodeDetail(resolvedDetail);
        setCommittedMediaDetail(resolvedDetail);
        playbackStore.setEpisode(resolvedDetail, {
          resetFrame: true,
          suppressAutoPlay: options.pauseAtStart,
          cacheVersion: scanRevisionRef.current,
        });
      }

      void silentlySyncResolvedDataset(result.dataset_id, nextId || undefined);
    },
    [clearPendingNavigation, playbackStore, silentlySyncResolvedDataset],
  );

  const handleTrimEpisode = useCallback(
    async (episodeId: string, startFrame: number, endFrame: number) => {
      if (isMutatingEpisode) {
        return;
      }
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await trimEpisode(episodeId, startFrame, endFrame);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit,
          trimStartOffset: startFrame,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to trim episode");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, isMutatingEpisode, playbackStore],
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
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await resetEpisodeTrim(episodeId);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to reset trim");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, isMutatingEpisode, playbackStore],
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
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await updateEpisodeTask(episodeId, taskText);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          frameBeforeEdit,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to update task");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, isMutatingEpisode, playbackStore],
  );

  const handleSplitEpisode = useCallback(
    async (episodeId: string, splitAtFrame: number) => {
      if (isMutatingEpisode) {
        return;
      }
      playbackStore.pause();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await splitEpisode(episodeId, splitAtFrame);
        await applyStructuralEditResult(result, { pauseAtStart: true });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to split episode");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyStructuralEditResult, isMutatingEpisode, playbackStore],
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
      const frameBeforeEdit = playbackStore.getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await reorderEpisodeClips(episodeId, clipIndices);
        await applyInPlaceEditResult(result, {
          preservePlayback: false,
          frameBeforeEdit,
          resetFrameToZero: true,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to reorder clips");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, isMutatingEpisode, playbackStore],
  );

  const handleUnmergeClip = useCallback(
    async (episodeId: string, clipIndex: number) => {
      if (isMutatingEpisode) {
        return;
      }
      playbackStore.pause();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await unmergeClip(episodeId, clipIndex);
        await applyStructuralEditResult(result, { pauseAtStart: true });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to unmerge clip");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyStructuralEditResult, isMutatingEpisode, playbackStore],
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
    playbackStore.pause();
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await mergeEpisodes(selectedDatasetId, orderedIds);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to merge episodes");
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    allEpisodes,
    applyStructuralEditResult,
    isMutatingEpisode,
    playbackStore,
    selectedDatasetId,
    selectedMergeIds,
  ]);

  const handleUndo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_undo || isMutatingEpisode) {
      return;
    }
    playbackStore.pause();
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await undoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to undo");
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    historyState?.can_undo,
    isMutatingEpisode,
    playbackStore,
    selectedDatasetId,
    selectedEpisodeId,
  ]);

  const handleRedo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_redo || isMutatingEpisode) {
      return;
    }
    playbackStore.pause();
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await redoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, { pauseAtStart: true });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to redo");
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    historyState?.can_redo,
    isMutatingEpisode,
    playbackStore,
    selectedDatasetId,
    selectedEpisodeId,
  ]);

  const applyEpisodeDeletionState = useCallback(
    (episodeId: string, deleted: boolean, history?: EditHistoryState | null) => {
      const existing = resolvedEpisodesMapRef.current.get(episodeId);
      if (existing) {
        resolvedEpisodesMapRef.current.set(episodeId, {
          ...existing,
          is_deleted: deleted,
          history: history ?? existing.history,
        });
      }
      setAllEpisodes((prev) =>
        prev.map((ep) => (ep.id === episodeId ? { ...ep, is_deleted: deleted } : ep)),
      );
      setEpisodeDetail((prev) => {
        if (!prev || prev.id !== episodeId) {
          return prev;
        }
        const updated = { ...prev, is_deleted: deleted, history: history ?? prev.history };
        episodeDetailRef.current = updated;
        return updated;
      });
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
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await deleteEpisode(episodeId);
        applyEpisodeDeletionState(res.id, res.is_deleted, res.history);
        void refreshDatasets(res.dataset_id);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to delete episode");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyEpisodeDeletionState, refreshDatasets],
  );

  const handleRestoreEpisode = useCallback(
    async (episodeId: string) => {
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await restoreEpisode(episodeId);
        applyEpisodeDeletionState(res.id, res.is_deleted, res.history);
        void refreshDatasets(res.dataset_id);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to restore episode");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyEpisodeDeletionState, refreshDatasets],
  );

  const handleImported = useCallback(
    async (result: ImportDatasetResult) => {
      clearPendingNavigation();
      resolvedEpisodesMapRef.current.clear();
      await refreshDatasets(result.dataset_id);
      selectedEpisodeIdRef.current = "";
      setSelectedEpisodeId("");
      setScanRevision((prev) => prev + 1);
    },
    [clearPendingNavigation, refreshDatasets],
  );

  const handleExportZip = useCallback(async () => {
    if (!selectedDatasetId) {
      return;
    }
    setIsExporting(true);
    setErrorMessage("");
    try {
      await exportDatasetZip(selectedDatasetId);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to export ZIP");
    } finally {
      setIsExporting(false);
    }
  }, [selectedDatasetId]);

  const handleToggleMergeId = useCallback((episodeId: string) => {
    setSelectedMergeIds((prev) =>
      prev.includes(episodeId) ? prev.filter((id) => id !== episodeId) : [...prev, episodeId],
    );
  }, []);

  const handleClearMergeSelection = useCallback(() => setSelectedMergeIds([]), []);
  const handleOpenImport = useCallback(() => setIsImportModalOpen(true), []);
  const handleCloseDrawer = useCallback(() => setMobileDrawer("none"), []);
  const handleToggleTelemetryGraph = useCallback(
    () => setShowTelemetryGraph((prev) => !prev),
    [],
  );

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
    setMobileDrawer("none");
    setIsImportModalOpen(true);
  }, []);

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
    modalOpen: isImportModalOpen,
    onSelectEpisode: selectEpisodeImmediate,
    onTogglePlay: playbackStore.togglePlay,
    onStepFrame: playbackStore.stepFrame,
    onTrimIn: handleTrimStartAtLiveFrame,
    onTrimOut: handleTrimEndAtLiveFrame,
    onSplitCurrent: handleSplitAtLiveFrame,
    onDeleteSelected: () => {
      const targetId = selectedEpisodeIdRef.current;
      if (targetId && !selectedEpisodeDeleted && !isMutatingEpisode) {
        void handleDeleteEpisode(targetId);
      }
    },
    onUndo: () => {
      void handleUndo();
    },
    onRedo: () => {
      void handleRedo();
    },
  });

  const sharedSidebarProps = {
    episodes: filteredEpisodes,
    selectedEpisodeId,
    selectedDatasetId,
    selectedMergeIds,
    searchQuery,
    showDeleted: settings.showDeleted,
    isLoadingEpisodes: isLoadingDataset,
    isExporting,
    isMutating: isMutatingEpisode,
    onSearchChange: setSearchQuery,
    onToggleMergeId: handleToggleMergeId,
    onClearMergeSelection: handleClearMergeSelection,
    onMergeSelected: handleMergeSelected,
    onExportZip: handleExportZip,
  };

  const sharedInspectorProps = {
    episode: episodeDetail,
    playbackStore,
    isLoading: isLoadingDataset,
    isMutating: isMutatingEpisode,
    confirmBeforeDelete: settings.confirmBeforeDelete,
    onDeleteEpisode: handleDeleteEpisode,
    onRestoreEpisode: handleRestoreEpisode,
    onTrimEpisode: handleTrimEpisodeStable,
    onResetTrim: handleResetTrimStable,
    onUpdateTask: handleUpdateTaskStable,
    onSplitEpisode: handleSplitEpisodeStable,
    onReorderClips: handleReorderClipsStable,
    onUnmergeClip: handleUnmergeClipStable,
  };

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-slate-50 text-slate-900">
      <HeaderBar
        datasets={datasets}
        selectedDatasetId={selectedDatasetId}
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
        authSession={authSession}
        isLoggingOut={isLoggingOut}
        onSelectDataset={(datasetId) => {
          setSelectedDatasetId(datasetId);
          selectedEpisodeIdRef.current = "";
          setSelectedEpisodeId("");
          setMobileDrawer("none");
        }}
        onRescan={handleRescan}
        onUndo={() => {
          void handleUndo();
        }}
        onRedo={() => {
          void handleRedo();
        }}
        onToggleLeftPane={() => setShowLeftPane((prev) => !prev)}
        onToggleRightPane={() => setShowRightPane((prev) => !prev)}
        onToggleLeftDrawer={() =>
          setMobileDrawer((prev) => (prev === "episodes" ? "none" : "episodes"))
        }
        onToggleRightDrawer={() =>
          setMobileDrawer((prev) => (prev === "inspector" ? "none" : "inspector"))
        }
        onToggleShowDeleted={setShowDeleted}
        onToggleConfirmBeforeDelete={setConfirmBeforeDelete}
        onToggleAutoPlay={setAutoPlay}
        onLogout={onLogout}
      />

      {errorMessage && (
        <div className="shrink-0 border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 md:hidden">
          {errorMessage}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {showLeftPane && (
          <div className="hidden lg:flex lg:shrink-0">
            <EpisodeSidebar
              {...sharedSidebarProps}
              onSelectEpisode={handleSelectEpisodeDesktop}
              onOpenImport={handleOpenImport}
            />
          </div>
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-slate-50">
          <CameraGrid
            datasetId={selectedDatasetId}
            datasetCameras={datasetCameras}
            activeClip={committedActiveClip}
            isLoadingMetadata={isLoadingDataset}
            isWaitingForSyncBarrier={isWaitingForSyncBarrier}
            cacheVersion={scanRevision}
            playbackStore={playbackStore}
          />

          <TelemetryGraph
            episodeId={committedMediaDetail?.id ?? ""}
            clipsSignature={committedClipsSignature}
            totalFrames={committedMediaDetail?.length ?? 0}
            clipBoundaries={committedMediaDetail?.clip_boundaries ?? []}
            playbackStore={playbackStore}
            visible={showTelemetryGraph}
          />

          <TimelineControls
            playbackStore={playbackStore}
            totalFrames={episodeDetail?.length ?? 0}
            fps={episodeDetail?.fps ?? DEFAULT_FPS}
            disabled={!episodeDetail}
            isMutating={isMutatingEpisode}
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
          <div className="hidden lg:flex lg:shrink-0">
            <InspectorPane {...sharedInspectorProps} />
          </div>
        )}

        {/* Mobile & tablet slide-over drawers (hidden automatically at desktop lg breakpoint) */}
        {mobileDrawer !== "none" && (
          <div className="lg:hidden">
            <div
              aria-hidden="true"
              onClick={handleCloseDrawer}
              className="fixed inset-0 z-40 bg-slate-900/35 backdrop-blur-[1px]"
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
        onOpenChange={setIsImportModalOpen}
        onImported={handleImported}
      />
    </div>
  );
}

type AuthNoticeState =
  | { kind: "session_expired" }
  | { kind: "timeout" }
  | { kind: "connection_failed"; detail: string }
  | null;

export default function TickLabApp() {
  const { locale, messages } = useLocale();
  const [authConfig, setAuthConfig] = useState<AuthConfig>(DEFAULT_AUTH_CONFIG);
  const [authSession, setAuthSession] = useState<AuthSession | null>(null);
  const [isCheckingAuth, setIsCheckingAuth] = useState<boolean>(true);
  const [isLoggingOut, setIsLoggingOut] = useState<boolean>(false);
  const [authNotice, setAuthNotice] = useState<AuthNoticeState>(null);
  const authAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const bootstrapAuth = useCallback(async () => {
    authAbortRef.current?.abort();
    const controller = new AbortController();
    authAbortRef.current = controller;

    setIsCheckingAuth(true);
    try {
      const [configResult, sessionResult] = await Promise.allSettled([
        fetchAuthConfig(controller.signal),
        fetchCurrentSession(controller.signal),
      ]);

      if (controller.signal.aborted) {
        return;
      }

      if (configResult.status === "fulfilled") {
        setAuthConfig(configResult.value);
      }

      if (sessionResult.status === "fulfilled") {
        setAuthSession(sessionResult.value);
      } else {
        setAuthSession(null);
      }

      const firstError =
        configResult.status === "rejected"
          ? configResult.reason
          : sessionResult.status === "rejected"
            ? sessionResult.reason
            : null;

      if (firstError) {
        if (firstError instanceof RequestTimeoutError) {
          setAuthNotice({ kind: "timeout" });
        } else if (!isAbortError(firstError)) {
          setAuthNotice({
            kind: "connection_failed",
            detail: firstError instanceof Error ? firstError.message : "",
          });
        }
      } else {
        setAuthNotice(null);
      }
    } finally {
      if (!controller.signal.aborted) {
        setIsCheckingAuth(false);
      }
    }
  }, []);

  useEffect(() => {
    void bootstrapAuth();
    return () => {
      authAbortRef.current?.abort();
    };
  }, [bootstrapAuth]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthSession(null);
      setAuthNotice({ kind: "session_expired" });
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const handleAuthenticated = useCallback((session: AuthSession) => {
    setAuthSession(session);
    setAuthNotice(null);
  }, []);

  const handleLogout = useCallback(async () => {
    if (isLoggingOut) {
      return;
    }
    setIsLoggingOut(true);
    try {
      await logoutAccount();
    } catch {
      // Clear local session state even if server session already expired.
    } finally {
      setAuthSession(null);
      setAuthNotice(null);
      setIsLoggingOut(false);
    }
  }, [isLoggingOut]);

  const resolvedNoticeMessage = authNotice
    ? authNotice.kind === "session_expired"
      ? messages.status.sessionExpired
      : authNotice.kind === "timeout"
        ? messages.status.authCheckTimeout
        : formatMessage(messages.status.connectionFailed, {
            detail: authNotice.detail,
          })
    : "";

  const canRetryAuthCheck =
    authNotice?.kind === "connection_failed" || authNotice?.kind === "timeout";

  if (isCheckingAuth) {
    return (
      <div className="flex min-h-dvh w-full items-center justify-center bg-slate-50 text-slate-600">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Loader2 className="h-4 w-4 animate-spin text-blue-600" />
          <span>{messages.status.checkingAuth}</span>
        </div>
      </div>
    );
  }

  if (!authSession) {
    return (
      <AuthGate
        config={authConfig}
        noticeMessage={resolvedNoticeMessage}
        onRetryConnection={
          canRetryAuthCheck
            ? () => {
                void bootstrapAuth();
              }
            : undefined
        }
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  return (
    <TickLabWorkspace
      key={authSession.user.id}
      authSession={authSession}
      isLoggingOut={isLoggingOut}
      onLogout={() => {
        void handleLogout();
      }}
    />
  );
}
