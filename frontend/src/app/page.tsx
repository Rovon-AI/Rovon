"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CameraGrid } from "@/components/CameraGrid";
import { EpisodeSidebar } from "@/components/EpisodeSidebar";
import { HeaderBar } from "@/components/HeaderBar";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { InspectorPane } from "@/components/InspectorPane";
import { TimelineControls } from "@/components/TimelineControls";
import {
  deleteEpisode,
  exportDatasetZip,
  fetchDatasets,
  fetchEpisodeDetail,
  fetchEpisodes,
  fetchHistoryState,
  isAbortError,
  mergeEpisodes,
  redoEdit,
  reorderEpisodeClips,
  resetEpisodeTrim,
  restoreEpisode,
  splitEpisode,
  triggerScan,
  trimEpisode,
  undoEdit,
  unmergeClip,
  updateEpisodeTask,
} from "@/lib/api";
import {
  areClipCamerasReady,
  buildVersionedStreamUrl,
  clampNumber,
  computeClipCameraTime,
  DEFAULT_FPS,
  DRIFT_CORRECTION_FRAMES,
  findActiveClip,
  pauseAllVideos,
  SEGMENT_END_GUARD_S,
  syncClipVideosToFrame,
} from "@/lib/clipPlayback";
import { LruCache } from "@/lib/lruCache";
import { useTickLabSettings } from "@/lib/settings";
import type {
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
  ImportDatasetResult,
  PlaybackRate,
  ResolvedClip,
} from "@/types/ticklab";

const EPISODE_DETAIL_CACHE_CAPACITY = 100;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

interface KeyboardShortcutHandlers {
  episodes: EpisodeSummary[];
  selectedEpisodeId: string;
  episodeDetail: EpisodeDetail | null;
  currentFrameRef: React.RefObject<number>;
  modalOpen: boolean;
  isMutating: boolean;
  onSelectEpisode: (episodeId: string) => void;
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
        if (h.episodes.length === 0) {
          return;
        }
        event.preventDefault();
        const currentIdx = h.episodes.findIndex((ep) => ep.id === h.selectedEpisodeId);
        const offset = event.key === "ArrowUp" ? -1 : 1;
        const nextIdx = clampNumber(currentIdx + offset, 0, h.episodes.length - 1);
        h.onSelectEpisode(h.episodes[nextIdx].id);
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

function useSyncedPlaybackLoop(
  isPlaying: boolean,
  isWaitingForSyncBarrier: boolean,
  episodeDetail: EpisodeDetail | null,
  activeClipIndex: number,
  playbackRate: PlaybackRate,
  videoRefs: React.RefObject<Map<string, HTMLVideoElement>>,
  currentFrameRef: React.RefObject<number>,
  onBeginSyncBarrier: () => void,
  setCurrentFrame: (frame: number) => void,
  setIsPlaying: (playing: boolean) => void,
): void {
  useEffect(() => {
    const videoMap = videoRefs.current;
    if (!isPlaying || isWaitingForSyncBarrier || !episodeDetail) {
      pauseAllVideos(videoMap);
      return;
    }

    const activeClip: ResolvedClip | undefined = episodeDetail.clips[activeClipIndex];
    if (!activeClip || activeClip.cameras.length === 0) {
      pauseAllVideos(videoMap);
      return;
    }

    const masterCam = activeClip.cameras[0];
    const masterVideo = videoMap.get(masterCam.camera_key);
    if (!masterVideo) {
      return;
    }

    const fps = activeClip.fps > 0 ? activeClip.fps : DEFAULT_FPS;
    const totalMaxFrame = Math.max(0, episodeDetail.length - 1);
    const maxEndTime = Math.max(
      masterCam.from_timestamp,
      masterCam.to_timestamp - SEGMENT_END_GUARD_S,
    );
    const driftToleranceS = DRIFT_CORRECTION_FRAMES / fps;

    if (currentFrameRef.current >= totalMaxFrame && activeClipIndex === episodeDetail.clips.length - 1) {
      if (totalMaxFrame <= 0) {
        setIsPlaying(false);
        return;
      }
      const firstClip = episodeDetail.clips[0];
      setCurrentFrame(0);
      currentFrameRef.current = 0;
      if (episodeDetail.clips.length > 1 && firstClip) {
        const allSameStreams = firstClip.cameras.every((firstCam) => {
          const prevCam = activeClip.cameras.find((c) => c.camera_key === firstCam.camera_key);
          return prevCam && prevCam.stream_url === firstCam.stream_url;
        });
        if (allSameStreams) {
          syncClipVideosToFrame(videoMap, firstClip, 0);
        } else {
          pauseAllVideos(videoMap);
          onBeginSyncBarrier();
        }
        return;
      }
      syncClipVideosToFrame(videoMap, activeClip, 0);
    }

    activeClip.cameras.forEach((cam) => {
      const vid = videoMap.get(cam.camera_key);
      if (!vid) {
        return;
      }
      vid.playbackRate = playbackRate;
      void vid.play().catch(() => {});
    });

    let rafId = 0;
    const tick = () => {
      const elapsedS = masterVideo.currentTime - masterCam.from_timestamp;
      const localFrame = clampNumber(
        Math.round(elapsedS * fps),
        0,
        Math.max(0, activeClip.frame_count - 1),
      );
      setCurrentFrame(activeClip.timeline_start_frame + localFrame);

      if (!masterVideo.seeking && (masterVideo.currentTime >= maxEndTime || masterVideo.ended)) {
        const nextClip = episodeDetail.clips[activeClipIndex + 1];
        if (nextClip) {
          const allSameStreams = nextClip.cameras.every((nextCam) => {
            const prevCam = activeClip.cameras.find((c) => c.camera_key === nextCam.camera_key);
            return prevCam && prevCam.stream_url === nextCam.stream_url;
          });
          if (allSameStreams) {
            syncClipVideosToFrame(videoMap, nextClip, 0);
            setCurrentFrame(nextClip.timeline_start_frame);
            return;
          }
          // Pause all cameras until every camera finishes loading the next MP4 shard.
          pauseAllVideos(videoMap);
          onBeginSyncBarrier();
          setCurrentFrame(nextClip.timeline_start_frame);
          return;
        }

        pauseAllVideos(videoMap);
        syncClipVideosToFrame(videoMap, activeClip, activeClip.frame_count - 1);
        setCurrentFrame(totalMaxFrame);
        setIsPlaying(false);
        return;
      }

      activeClip.cameras.slice(1).forEach((cam) => {
        const secondary = videoMap.get(cam.camera_key);
        if (!secondary || secondary.readyState < 1) {
          return;
        }
        const expected = clampNumber(
          cam.from_timestamp + elapsedS,
          cam.from_timestamp,
          Math.max(cam.from_timestamp, cam.to_timestamp - SEGMENT_END_GUARD_S),
        );
        if (Math.abs(secondary.currentTime - expected) > driftToleranceS) {
          secondary.currentTime = expected;
        }
      });

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [
    isPlaying,
    isWaitingForSyncBarrier,
    episodeDetail,
    activeClipIndex,
    playbackRate,
    videoRefs,
    currentFrameRef,
    onBeginSyncBarrier,
    setCurrentFrame,
    setIsPlaying,
  ]);
}

export default function TickLabWorkspacePage() {
  const { settings, setShowDeleted, setConfirmBeforeDelete, setAutoPlay } = useTickLabSettings();

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>("");
  const [episodes, setEpisodes] = useState<EpisodeSummary[]>([]);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>("");
  const [episodeDetail, setEpisodeDetail] = useState<EpisodeDetail | null>(null);
  const [historyState, setHistoryState] = useState<EditHistoryState | null>(null);
  const [selectedMergeIds, setSelectedMergeIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");

  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanRevision, setScanRevision] = useState<number>(0);
  const [detailRevision, setDetailRevision] = useState<number>(0);
  const [isLoadingEpisodes, setIsLoadingEpisodes] = useState<boolean>(false);
  const [isLoadingDetail, setIsLoadingDetail] = useState<boolean>(false);
  const [isMutatingEpisode, setIsMutatingEpisode] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState<boolean>(false);

  const [currentFrame, setCurrentFrame] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isWaitingForSyncBarrier, setIsWaitingForSyncBarrier] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<PlaybackRate>(1);
  const [showLeftPane, setShowLeftPane] = useState<boolean>(true);
  const [showRightPane, setShowRightPane] = useState<boolean>(true);

  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const episodeDetailCacheRef = useRef<LruCache<string, EpisodeDetail>>(
    new LruCache(EPISODE_DETAIL_CACHE_CAPACITY),
  );
  const currentFrameRef = useRef<number>(0);
  currentFrameRef.current = currentFrame;
  const pendingAutoPlayRef = useRef<boolean>(false);
  const pendingSyncBarrierRef = useRef<boolean>(false);
  const autoPlayRef = useRef<boolean>(settings.autoPlay);
  autoPlayRef.current = settings.autoPlay;

  const activeClipMatch = useMemo(
    () => (episodeDetail ? findActiveClip(episodeDetail.clips, currentFrame) : null),
    [episodeDetail, currentFrame],
  );
  const activeClip = activeClipMatch?.clip ?? null;
  const activeClipIndex = activeClipMatch?.clipIndex ?? 0;

  const selectedEpisodeSummary = useMemo(
    () => episodes.find((ep) => ep.id === selectedEpisodeId) ?? null,
    [episodes, selectedEpisodeId],
  );

  const visibleEpisodes = useMemo(
    () => (settings.showDeleted ? episodes : episodes.filter((ep) => !ep.is_deleted)),
    [episodes, settings.showDeleted],
  );

  const selectedEpisodeIndex = episodeDetail
    ? episodeDetail.episode_index
    : (selectedEpisodeSummary?.episode_index ?? null);

  const selectedEpisodeDeleted = episodeDetail
    ? episodeDetail.is_deleted
    : (selectedEpisodeSummary?.is_deleted ?? false);

  const registerVideoRef = useCallback(
    (cameraKey: string, element: HTMLVideoElement) => {
      videoRefs.current.set(cameraKey, element);
    },
    [],
  );

  const unregisterVideoRef = useCallback(
    (cameraKey: string, element: HTMLVideoElement) => {
      if (videoRefs.current.get(cameraKey) === element) {
        videoRefs.current.delete(cameraKey);
      }
    },
    [],
  );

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

  useEffect(() => {
    setSelectedMergeIds([]);
    if (!selectedDatasetId) {
      setEpisodes([]);
      setSelectedEpisodeId("");
      setHistoryState(null);
      return;
    }

    const controller = new AbortController();
    setIsLoadingEpisodes(true);
    Promise.all([
      fetchEpisodes(selectedDatasetId, searchQuery, controller.signal),
      fetchHistoryState(selectedDatasetId).catch(() => null),
    ])
      .then(([list, hist]) => {
        if (controller.signal.aborted) {
          return;
        }
        setEpisodes(list);
        if (hist) {
          setHistoryState(hist);
        }
        setSelectedEpisodeId((prev) =>
          prev && list.some((ep) => ep.id === prev) ? prev : (list[0]?.id ?? ""),
        );
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load episodes");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingEpisodes(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [selectedDatasetId, searchQuery, scanRevision]);

  useEffect(() => {
    setIsPlaying(false);
    pendingSyncBarrierRef.current = false;
    setIsWaitingForSyncBarrier(false);
    pauseAllVideos(videoRefs.current);
    setCurrentFrame(0);
    currentFrameRef.current = 0;

    if (!selectedEpisodeId) {
      pendingAutoPlayRef.current = false;
      setIsLoadingDetail(false);
      setEpisodeDetail(null);
      return;
    }

    const cached = episodeDetailCacheRef.current.get(selectedEpisodeId);
    if (cached) {
      setIsLoadingDetail(false);
      setEpisodeDetail(cached);
      setHistoryState(cached.history);
      pendingAutoPlayRef.current = autoPlayRef.current;
      return;
    }

    // Stage 1: Clear stale detail and fetch metadata before mounting <video> tags.
    pendingAutoPlayRef.current = autoPlayRef.current;
    setEpisodeDetail(null);
    const controller = new AbortController();
    setIsLoadingDetail(true);
    fetchEpisodeDetail(selectedEpisodeId, controller.signal)
      .then((detail) => {
        if (!controller.signal.aborted) {
          episodeDetailCacheRef.current.set(selectedEpisodeId, detail);
          setEpisodeDetail(detail);
          setHistoryState(detail.history);
          setCurrentFrame(0);
          currentFrameRef.current = 0;
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          pendingAutoPlayRef.current = false;
          setErrorMessage(err instanceof Error ? err.message : "Failed to load episode detail");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingDetail(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [selectedEpisodeId, scanRevision, detailRevision]);

  const handleVideoReady = useCallback(
    (cameraKey: string, streamUrl: string) => {
      if (!episodeDetail) {
        return;
      }
      const match = findActiveClip(episodeDetail.clips, currentFrameRef.current);
      if (!match) {
        return;
      }
      const camSpec = match.clip.cameras.find((c) => c.camera_key === cameraKey);
      const video = videoRefs.current.get(cameraKey);
      if (!camSpec || !video) {
        return;
      }

      const expectedUrl = buildVersionedStreamUrl(camSpec.stream_url, scanRevision);
      if (expectedUrl !== streamUrl) {
        return;
      }

      video.playbackRate = playbackRate;
      if (!isPlaying || pendingSyncBarrierRef.current || pendingAutoPlayRef.current) {
        const targetTime = computeClipCameraTime(camSpec, match.localFrame, match.clip.fps);
        if (Math.abs(video.currentTime - targetTime) > 0.002) {
          video.currentTime = targetTime;
        }
      }

      if (!areClipCamerasReady(videoRefs.current, match.clip, scanRevision)) {
        return;
      }

      if (pendingSyncBarrierRef.current) {
        syncClipVideosToFrame(videoRefs.current, match.clip, match.localFrame);
        pendingSyncBarrierRef.current = false;
        setIsWaitingForSyncBarrier(false);
        setIsPlaying(true);
        return;
      }

      if (pendingAutoPlayRef.current) {
        pendingAutoPlayRef.current = false;
        syncClipVideosToFrame(videoRefs.current, match.clip, 0);
        setIsPlaying(true);
      }
    },
    [episodeDetail, isPlaying, playbackRate, scanRevision],
  );

  useEffect(() => {
    videoRefs.current.forEach((video) => {
      video.playbackRate = playbackRate;
    });
  }, [playbackRate]);

  const handleBeginSyncBarrier = useCallback(() => {
    pendingSyncBarrierRef.current = true;
    setIsWaitingForSyncBarrier(true);
  }, []);

  useSyncedPlaybackLoop(
    isPlaying,
    isWaitingForSyncBarrier,
    episodeDetail,
    activeClipIndex,
    playbackRate,
    videoRefs,
    currentFrameRef,
    handleBeginSyncBarrier,
    setCurrentFrame,
    setIsPlaying,
  );

  const handleSeekFrame = useCallback(
    (frameIndex: number) => {
      if (!episodeDetail) {
        return;
      }
      pendingAutoPlayRef.current = false;
      pendingSyncBarrierRef.current = false;
      setIsWaitingForSyncBarrier(false);
      setIsPlaying(false);
      pauseAllVideos(videoRefs.current);

      const clamped = clampNumber(frameIndex, 0, Math.max(0, episodeDetail.length - 1));
      setCurrentFrame(clamped);
      const match = findActiveClip(episodeDetail.clips, clamped);
      if (match) {
        syncClipVideosToFrame(videoRefs.current, match.clip, match.localFrame);
      }
    },
    [episodeDetail],
  );

  const handleStepFrame = useCallback(
    (delta: number) => handleSeekFrame(currentFrameRef.current + delta),
    [handleSeekFrame],
  );

  const handleTogglePlay = useCallback(() => {
    if (episodeDetail) {
      pendingAutoPlayRef.current = false;
      setIsPlaying((prev) => !prev);
    }
  }, [episodeDetail]);

  const handleRescan = useCallback(async () => {
    setIsScanning(true);
    setErrorMessage("");
    try {
      const scanRes = await triggerScan();
      if (scanRes.errors.length > 0) {
        setErrorMessage(scanRes.errors[0]);
      }
      episodeDetailCacheRef.current.clear();
      await refreshDatasets();
      setScanRevision((prev) => prev + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setIsScanning(false);
    }
  }, [refreshDatasets]);

  const applyMutationRefresh = useCallback(
    async (result: EditMutationResult) => {
      episodeDetailCacheRef.current.clear();
      setHistoryState(result.history);

      const [updatedEpisodes] = await Promise.all([
        fetchEpisodes(result.dataset_id, searchQuery),
        refreshDatasets(result.dataset_id),
      ]);
      setEpisodes(updatedEpisodes);
      setSelectedMergeIds((prev) =>
        prev.filter((id) => updatedEpisodes.some((ep) => ep.id === id)),
      );

      const nextSelected =
        result.selected_episode_id &&
        updatedEpisodes.some((ep) => ep.id === result.selected_episode_id)
          ? result.selected_episode_id
          : updatedEpisodes.some((ep) => ep.id === selectedEpisodeId)
            ? selectedEpisodeId
            : (updatedEpisodes[0]?.id ?? "");

      setSelectedEpisodeId(nextSelected);
      setDetailRevision((prev) => prev + 1);
    },
    [refreshDatasets, searchQuery, selectedEpisodeId],
  );

  const runMutation = useCallback(
    async (action: () => Promise<EditMutationResult>, fallbackMessage: string) => {
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await action();
        await applyMutationRefresh(result);
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : fallbackMessage);
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyMutationRefresh],
  );

  const handleTrimEpisode = useCallback(
    (episodeId: string, startFrame: number, endFrame: number) =>
      void runMutation(
        () => trimEpisode(episodeId, startFrame, endFrame),
        "Failed to trim episode",
      ),
    [runMutation],
  );

  const handleResetTrim = useCallback(
    (episodeId: string) =>
      void runMutation(() => resetEpisodeTrim(episodeId), "Failed to reset trim"),
    [runMutation],
  );

  const handleUpdateTask = useCallback(
    (episodeId: string, taskText: string) =>
      void runMutation(() => updateEpisodeTask(episodeId, taskText), "Failed to update task"),
    [runMutation],
  );

  const handleSplitEpisode = useCallback(
    (episodeId: string, splitAtFrame: number) =>
      void runMutation(
        () => splitEpisode(episodeId, splitAtFrame),
        "Failed to split episode",
      ),
    [runMutation],
  );

  const handleReorderClips = useCallback(
    (episodeId: string, clipIndices: number[]) =>
      void runMutation(
        () => reorderEpisodeClips(episodeId, clipIndices),
        "Failed to reorder clips",
      ),
    [runMutation],
  );

  const handleUnmergeClip = useCallback(
    (episodeId: string, clipIndex: number) =>
      void runMutation(
        () => unmergeClip(episodeId, clipIndex),
        "Failed to unmerge clip",
      ),
    [runMutation],
  );

  const handleMergeSelected = useCallback(() => {
    if (!selectedDatasetId || selectedMergeIds.length < 2) {
      return;
    }
    const orderedIds = episodes
      .filter((ep) => selectedMergeIds.includes(ep.id))
      .map((ep) => ep.id);
    if (orderedIds.length < 2) {
      return;
    }
    setSelectedMergeIds([]);
    void runMutation(
      () => mergeEpisodes(selectedDatasetId, orderedIds),
      "Failed to merge episodes",
    );
  }, [episodes, runMutation, selectedDatasetId, selectedMergeIds]);

  const handleUndo = useCallback(() => {
    if (!selectedDatasetId || !historyState?.can_undo || isMutatingEpisode) {
      return;
    }
    setSelectedMergeIds([]);
    void runMutation(
      () => undoEdit(selectedDatasetId, selectedEpisodeId || undefined),
      "Failed to undo",
    );
  }, [historyState?.can_undo, isMutatingEpisode, runMutation, selectedDatasetId, selectedEpisodeId]);

  const handleRedo = useCallback(() => {
    if (!selectedDatasetId || !historyState?.can_redo || isMutatingEpisode) {
      return;
    }
    setSelectedMergeIds([]);
    void runMutation(
      () => redoEdit(selectedDatasetId, selectedEpisodeId || undefined),
      "Failed to redo",
    );
  }, [historyState?.can_redo, isMutatingEpisode, runMutation, selectedDatasetId, selectedEpisodeId]);

  const applyEpisodeDeletionState = useCallback(
    (episodeId: string, deleted: boolean, history?: EditHistoryState | null) => {
      episodeDetailCacheRef.current.update(episodeId, (prev) => ({
        ...prev,
        is_deleted: deleted,
        history: history ?? prev.history,
      }));
      setEpisodes((prev) =>
        prev.map((ep) => (ep.id === episodeId ? { ...ep, is_deleted: deleted } : ep)),
      );
      setEpisodeDetail((prev) =>
        prev && prev.id === episodeId
          ? { ...prev, is_deleted: deleted, history: history ?? prev.history }
          : prev,
      );
      if (history) {
        setHistoryState(history);
      }
      if (deleted && !settings.showDeleted) {
        const nextActive = episodes.find((ep) => ep.id !== episodeId && !ep.is_deleted);
        if (nextActive) {
          setSelectedEpisodeId(nextActive.id);
        }
      }
    },
    [episodes, settings.showDeleted],
  );

  const handleDeleteEpisode = useCallback(
    async (episodeId: string) => {
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await deleteEpisode(episodeId);
        applyEpisodeDeletionState(res.id, res.is_deleted, res.history);
        await refreshDatasets(res.dataset_id);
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
        await refreshDatasets(res.dataset_id);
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
      episodeDetailCacheRef.current.clear();
      await refreshDatasets(result.dataset_id);
      setSelectedEpisodeId("");
      setScanRevision((prev) => prev + 1);
    },
    [refreshDatasets],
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

  useKeyboardNavigation({
    episodes: visibleEpisodes,
    selectedEpisodeId,
    episodeDetail,
    currentFrameRef,
    modalOpen: isImportModalOpen,
    isMutating: isMutatingEpisode,
    onSelectEpisode: setSelectedEpisodeId,
    onTogglePlay: handleTogglePlay,
    onStepFrame: handleStepFrame,
    onTrimIn: () => {
      if (episodeDetail && !isMutatingEpisode) {
        handleTrimEpisode(
          episodeDetail.id,
          currentFrameRef.current,
          Math.max(currentFrameRef.current, episodeDetail.length - 1),
        );
      }
    },
    onTrimOut: () => {
      if (episodeDetail && !isMutatingEpisode) {
        handleTrimEpisode(episodeDetail.id, 0, currentFrameRef.current);
      }
    },
    onSplitCurrent: () => {
      if (
        episodeDetail &&
        !isMutatingEpisode &&
        currentFrameRef.current >= 1 &&
        currentFrameRef.current < episodeDetail.length
      ) {
        handleSplitEpisode(episodeDetail.id, currentFrameRef.current);
      }
    },
    onDeleteSelected: () => {
      if (selectedEpisodeId && !selectedEpisodeDeleted && !isMutatingEpisode) {
        void handleDeleteEpisode(selectedEpisodeId);
      }
    },
    onUndo: handleUndo,
    onRedo: handleRedo,
  });

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-50 text-slate-900">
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
        showDeleted={settings.showDeleted}
        confirmBeforeDelete={settings.confirmBeforeDelete}
        autoPlay={settings.autoPlay}
        onSelectDataset={(datasetId) => {
          setSelectedDatasetId(datasetId);
          setSelectedEpisodeId("");
        }}
        onRescan={handleRescan}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onToggleLeftPane={() => setShowLeftPane((prev) => !prev)}
        onToggleRightPane={() => setShowRightPane((prev) => !prev)}
        onToggleShowDeleted={setShowDeleted}
        onToggleConfirmBeforeDelete={setConfirmBeforeDelete}
        onToggleAutoPlay={setAutoPlay}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showLeftPane && (
          <EpisodeSidebar
            episodes={episodes}
            selectedEpisodeId={selectedEpisodeId}
            selectedDatasetId={selectedDatasetId}
            selectedMergeIds={selectedMergeIds}
            searchQuery={searchQuery}
            showDeleted={settings.showDeleted}
            isLoadingEpisodes={isLoadingEpisodes}
            isExporting={isExporting}
            isMutating={isMutatingEpisode}
            onSearchChange={setSearchQuery}
            onSelectEpisode={setSelectedEpisodeId}
            onToggleMergeId={handleToggleMergeId}
            onClearMergeSelection={() => setSelectedMergeIds([])}
            onMergeSelected={handleMergeSelected}
            onOpenImport={() => setIsImportModalOpen(true)}
            onExportZip={handleExportZip}
          />
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-slate-50">
          <CameraGrid
            cameras={activeClip?.cameras ?? []}
            isLoadingMetadata={isLoadingDetail}
            isWaitingForSyncBarrier={isWaitingForSyncBarrier}
            cacheVersion={scanRevision}
            registerVideoRef={registerVideoRef}
            unregisterVideoRef={unregisterVideoRef}
            onVideoReady={handleVideoReady}
          />

          <TimelineControls
            currentFrame={currentFrame}
            totalFrames={episodeDetail?.length ?? 0}
            fps={episodeDetail?.fps ?? DEFAULT_FPS}
            isPlaying={isPlaying}
            playbackRate={playbackRate}
            disabled={!episodeDetail}
            clipBoundaries={episodeDetail?.clip_boundaries ?? []}
            isTrimmed={episodeDetail?.is_trimmed ?? false}
            onTogglePlay={handleTogglePlay}
            onStepFrame={handleStepFrame}
            onSeekFrame={handleSeekFrame}
            onChangePlaybackRate={setPlaybackRate}
          />
        </main>

        {showRightPane && (
          <InspectorPane
            episode={episodeDetail}
            currentFrame={currentFrame}
            isLoading={isLoadingDetail}
            isMutating={isMutatingEpisode}
            confirmBeforeDelete={settings.confirmBeforeDelete}
            onDeleteEpisode={handleDeleteEpisode}
            onRestoreEpisode={handleRestoreEpisode}
            onTrimEpisode={handleTrimEpisode}
            onResetTrim={handleResetTrim}
            onUpdateTask={handleUpdateTask}
            onSplitEpisode={handleSplitEpisode}
            onReorderClips={handleReorderClips}
            onUnmergeClip={handleUnmergeClip}
          />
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
