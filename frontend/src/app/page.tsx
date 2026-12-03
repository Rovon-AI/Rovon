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
  applyAutoplayVideoAttributes,
  areClipCamerasReady,
  buildVersionedStreamUrl,
  clampNumber,
  computeClipCameraTime,
  computeLiveFrameFromVideo,
  DEFAULT_FPS,
  detailToEpisodeSummary,
  DRIFT_CORRECTION_FRAMES,
  findActiveClip,
  mapPhysicalTimeToClipsFrame,
  pauseAllVideos,
  playClipVideos,
  SEEK_SYNC_TOLERANCE_S,
  SEGMENT_END_GUARD_S,
  syncClipVideosToFrame,
  VIDEO_READY_STATE_METADATA,
} from "@/lib/clipPlayback";
import { LruCache } from "@/lib/lruCache";
import { useTickLabSettings } from "@/lib/settings";
import { useEpisodePrefetch } from "@/lib/useEpisodePrefetch";
import { useIsDesktop } from "@/lib/useViewport";
import { VideoPreloadPool } from "@/lib/videoPreloadPool";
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

type MobileDrawer = "none" | "episodes" | "inspector";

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
  modalOpen: boolean;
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

    if (
      currentFrameRef.current >= totalMaxFrame &&
      activeClipIndex === episodeDetail.clips.length - 1
    ) {
      if (totalMaxFrame <= 0) {
        setIsPlaying(false);
        return;
      }
      const firstClip = episodeDetail.clips[0];
      currentFrameRef.current = 0;
      setCurrentFrame(0);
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

    playClipVideos(videoMap, activeClip, playbackRate);

    let rafId = 0;
    const tick = () => {
      const elapsedS = masterVideo.currentTime - masterCam.from_timestamp;
      const localFrame = clampNumber(
        Math.round(elapsedS * fps),
        0,
        Math.max(0, activeClip.frame_count - 1),
      );
      const liveGlobalFrame = activeClip.timeline_start_frame + localFrame;
      // Write currentFrameRef synchronously before React state commit so real-time Cut/Split
      // always observes the exact displayed frame with zero closure or render lag.
      currentFrameRef.current = liveGlobalFrame;
      setCurrentFrame(liveGlobalFrame);

      if (!masterVideo.seeking && (masterVideo.currentTime >= maxEndTime || masterVideo.ended)) {
        const nextClip = episodeDetail.clips[activeClipIndex + 1];
        if (nextClip) {
          const allSameStreams = nextClip.cameras.every((nextCam) => {
            const prevCam = activeClip.cameras.find((c) => c.camera_key === nextCam.camera_key);
            return prevCam && prevCam.stream_url === nextCam.stream_url;
          });
          currentFrameRef.current = nextClip.timeline_start_frame;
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
        currentFrameRef.current = totalMaxFrame;
        setCurrentFrame(totalMaxFrame);
        setIsPlaying(false);
        return;
      }

      activeClip.cameras.slice(1).forEach((cam) => {
        const secondary = videoMap.get(cam.camera_key);
        if (!secondary || secondary.readyState < VIDEO_READY_STATE_METADATA) {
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
  const [isLoadingEpisodes, setIsLoadingEpisodes] = useState<boolean>(false);
  const [isLoadingDetail, setIsLoadingDetail] = useState<boolean>(false);
  const [isMutatingEpisode, setIsMutatingEpisode] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState<boolean>(false);
  const [isCurrentEpisodeVideosReady, setIsCurrentEpisodeVideosReady] = useState<boolean>(false);

  const [currentFrame, setCurrentFrame] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isWaitingForSyncBarrier, setIsWaitingForSyncBarrier] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<PlaybackRate>(1);
  const [showLeftPane, setShowLeftPane] = useState<boolean>(true);
  const [showRightPane, setShowRightPane] = useState<boolean>(true);
  const [mobileDrawer, setMobileDrawer] = useState<MobileDrawer>("none");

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

  const videoPool = useMemo(() => new VideoPreloadPool(), []);
  useEffect(() => () => videoPool.dispose(), [videoPool]);

  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const episodeDetailCacheRef = useRef<LruCache<string, EpisodeDetail>>(
    new LruCache(EPISODE_DETAIL_CACHE_CAPACITY),
  );
  const episodeDetailRef = useRef<EpisodeDetail | null>(null);
  episodeDetailRef.current = episodeDetail;
  const selectedEpisodeIdRef = useRef<string>("");
  selectedEpisodeIdRef.current = selectedEpisodeId;
  const currentFrameRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(false);
  isPlayingRef.current = isPlaying;
  const playbackRateRef = useRef<PlaybackRate>(1);
  playbackRateRef.current = playbackRate;
  const autoPlayRef = useRef<boolean>(settings.autoPlay);
  autoPlayRef.current = settings.autoPlay;

  const pendingAutoPlayRef = useRef<boolean>(false);
  const suppressNextAutoPlayRef = useRef<boolean>(false);
  const pendingSyncBarrierRef = useRef<boolean>(false);
  const skipNextSelectedLoadRef = useRef<string | null>(null);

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

  const getLiveFrame = useCallback((): number => {
    const detail = episodeDetailRef.current;
    if (!detail || detail.clips.length === 0) {
      return currentFrameRef.current;
    }
    const liveFrame = computeLiveFrameFromVideo(
      videoRefs.current,
      detail.clips,
      currentFrameRef.current,
      isPlayingRef.current,
    );
    currentFrameRef.current = liveFrame;
    return liveFrame;
  }, []);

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

  const silentlySyncDatasetList = useCallback(
    async (datasetId: string) => {
      try {
        const [updatedEpisodes] = await Promise.all([
          fetchEpisodes(datasetId, searchQuery),
          refreshDatasets(datasetId),
        ]);
        setEpisodes(updatedEpisodes);
        setSelectedMergeIds((prev) =>
          prev.filter((id) => updatedEpisodes.some((ep) => ep.id === id)),
        );
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to sync episodes");
      }
    },
    [refreshDatasets, searchQuery],
  );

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

  const completeClipReadiness = useCallback(
    (detail: EpisodeDetail, clipIndex: number, localFrame: number) => {
      const clip = detail.clips[clipIndex];
      if (!clip || !areClipCamerasReady(videoRefs.current, clip, scanRevision)) {
        return;
      }

      setIsCurrentEpisodeVideosReady(true);

      if (pendingSyncBarrierRef.current) {
        syncClipVideosToFrame(videoRefs.current, clip, localFrame);
        pendingSyncBarrierRef.current = false;
        setIsWaitingForSyncBarrier(false);
        playClipVideos(videoRefs.current, clip, playbackRateRef.current);
        isPlayingRef.current = true;
        setIsPlaying(true);
        return;
      }

      if (pendingAutoPlayRef.current) {
        pendingAutoPlayRef.current = false;
        syncClipVideosToFrame(videoRefs.current, clip, 0);
        playClipVideos(videoRefs.current, clip, playbackRateRef.current);
        isPlayingRef.current = true;
        setIsPlaying(true);
      }
    },
    [scanRevision],
  );

  // Episode switch loader: serves cached metadata instantly with zero skeleton and
  // triggers Autoplay cleanly regardless of the previous episode's paused state.
  useEffect(() => {
    if (selectedEpisodeId && skipNextSelectedLoadRef.current === selectedEpisodeId) {
      skipNextSelectedLoadRef.current = null;
      return;
    }

    isPlayingRef.current = false;
    setIsPlaying(false);
    pendingSyncBarrierRef.current = false;
    setIsWaitingForSyncBarrier(false);
    setIsCurrentEpisodeVideosReady(false);
    pauseAllVideos(videoRefs.current);
    currentFrameRef.current = 0;
    setCurrentFrame(0);
    videoPool.setActiveEpisode(selectedEpisodeId || null);

    if (!selectedEpisodeId) {
      pendingAutoPlayRef.current = false;
      suppressNextAutoPlayRef.current = false;
      setIsLoadingDetail(false);
      episodeDetailRef.current = null;
      setEpisodeDetail(null);
      return;
    }

    const shouldAutoPlay = !suppressNextAutoPlayRef.current && autoPlayRef.current;
    suppressNextAutoPlayRef.current = false;
    pendingAutoPlayRef.current = shouldAutoPlay;

    const cached = episodeDetailCacheRef.current.get(selectedEpisodeId);
    if (cached) {
      setIsLoadingDetail(false);
      episodeDetailRef.current = cached;
      setEpisodeDetail(cached);
      setHistoryState(cached.history);
      videoPool.touchEpisode(cached, scanRevision);
      return;
    }

    const controller = new AbortController();
    setIsLoadingDetail(true);
    fetchEpisodeDetail(selectedEpisodeId, controller.signal)
      .then((detail) => {
        if (!controller.signal.aborted) {
          episodeDetailCacheRef.current.set(selectedEpisodeId, detail);
          videoPool.touchEpisode(detail, scanRevision);
          episodeDetailRef.current = detail;
          setEpisodeDetail(detail);
          setHistoryState(detail.history);
          currentFrameRef.current = 0;
          setCurrentFrame(0);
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
  }, [selectedEpisodeId, scanRevision, videoPool]);

  // Handles episode transitions where all cameras reuse an already-ready physical MP4 shard
  // (or warm LRU pool element) so loadeddata does not re-fire.
  useEffect(() => {
    const detail = episodeDetailRef.current;
    if (!detail || detail.clips.length === 0) {
      return;
    }
    videoPool.touchEpisode(detail, scanRevision);

    const match = findActiveClip(detail.clips, currentFrameRef.current);
    if (!match) {
      return;
    }
    if (areClipCamerasReady(videoRefs.current, match.clip, scanRevision)) {
      if (!isPlayingRef.current) {
        syncClipVideosToFrame(videoRefs.current, match.clip, match.localFrame);
      }
      completeClipReadiness(detail, match.clipIndex, match.localFrame);
    }
  }, [episodeDetail?.id, scanRevision, videoPool, completeClipReadiness]);

  const handleVideoReady = useCallback(
    (cameraKey: string, streamUrl: string) => {
      const detail = episodeDetailRef.current;
      if (!detail) {
        return;
      }
      const match = findActiveClip(detail.clips, currentFrameRef.current);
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

      applyAutoplayVideoAttributes(video);
      video.playbackRate = playbackRateRef.current;
      if (!isPlayingRef.current || pendingSyncBarrierRef.current || pendingAutoPlayRef.current) {
        const targetTime = computeClipCameraTime(camSpec, match.localFrame, match.clip.fps);
        if (Math.abs(video.currentTime - targetTime) > SEEK_SYNC_TOLERANCE_S) {
          video.currentTime = targetTime;
        }
      }

      completeClipReadiness(detail, match.clipIndex, match.localFrame);
    },
    [scanRevision, completeClipReadiness],
  );

  useEpisodePrefetch({
    visibleEpisodes,
    selectedEpisodeId,
    selectedDatasetId,
    scanRevision,
    hasCurrentDetail: Boolean(episodeDetail && episodeDetail.id === selectedEpisodeId),
    isCurrentEpisodeVideosReady,
    episodeDetailCacheRef,
    videoPool,
  });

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

  const handleSeekFrame = useCallback((frameIndex: number) => {
    const detail = episodeDetailRef.current;
    if (!detail) {
      return;
    }
    pendingAutoPlayRef.current = false;
    pendingSyncBarrierRef.current = false;
    setIsWaitingForSyncBarrier(false);
    isPlayingRef.current = false;
    setIsPlaying(false);
    pauseAllVideos(videoRefs.current);

    const clamped = clampNumber(frameIndex, 0, Math.max(0, detail.length - 1));
    currentFrameRef.current = clamped;
    setCurrentFrame(clamped);
    const match = findActiveClip(detail.clips, clamped);
    if (match) {
      syncClipVideosToFrame(videoRefs.current, match.clip, match.localFrame);
    }
  }, []);

  const handleStepFrame = useCallback(
    (delta: number) => handleSeekFrame(getLiveFrame() + delta),
    [getLiveFrame, handleSeekFrame],
  );

  const handleTogglePlay = useCallback(() => {
    if (!episodeDetailRef.current) {
      return;
    }
    pendingAutoPlayRef.current = false;
    setIsPlaying((prev) => {
      const next = !prev;
      isPlayingRef.current = next;
      return next;
    });
  }, []);

  const handleRescan = useCallback(async () => {
    setIsScanning(true);
    setErrorMessage("");
    try {
      const scanRes = await triggerScan();
      if (scanRes.errors.length > 0) {
        setErrorMessage(scanRes.errors[0]);
      }
      episodeDetailCacheRef.current.clear();
      videoPool.clearAll();
      await refreshDatasets();
      setScanRevision((prev) => prev + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setIsScanning(false);
    }
  }, [refreshDatasets, videoPool]);

  const applyInPlaceEditResult = useCallback(
    async (
      result: EditMutationResult,
      options: {
        preservePlayback: boolean;
        wasPlaying: boolean;
        frameBeforeEdit: number;
        trimStartOffset?: number;
        resetFrameToZero?: boolean;
      },
    ) => {
      const targetId = result.selected_episode_id ?? episodeDetailRef.current?.id ?? "";
      const detail =
        result.episode_detail ?? (targetId ? await fetchEpisodeDetail(targetId) : null);
      setHistoryState(result.history);
      if (!detail) {
        return;
      }

      episodeDetailCacheRef.current.set(detail.id, detail);
      videoPool.syncEpisodeSeekPosition(detail, scanRevision);
      setEpisodes((prev) =>
        prev.map((ep) => (ep.id === detail.id ? detailToEpisodeSummary(detail) : ep)),
      );

      const newMaxFrame = Math.max(0, detail.length - 1);
      const lastClip = detail.clips[detail.clips.length - 1];
      const firstClip = detail.clips[0];

      if (options.preservePlayback && options.wasPlaying && firstClip && lastClip) {
        const masterCam = lastClip.cameras[0];
        const masterVideo = masterCam ? videoRefs.current.get(masterCam.camera_key) : undefined;
        const lastEndGuard = masterCam
          ? Math.max(masterCam.from_timestamp, masterCam.to_timestamp - SEGMENT_END_GUARD_S)
          : Infinity;

        if (masterVideo && masterVideo.currentTime >= lastEndGuard) {
          // Out-point reached during live playback: clamp cleanly to new end frame and pause.
          pauseAllVideos(videoRefs.current);
          syncClipVideosToFrame(videoRefs.current, lastClip, Math.max(0, lastClip.frame_count - 1));
          currentFrameRef.current = newMaxFrame;
          setCurrentFrame(newMaxFrame);
          isPlayingRef.current = false;
          setIsPlaying(false);
        } else {
          const fallbackMapped = clampNumber(
            options.frameBeforeEdit - (options.trimStartOffset ?? 0),
            0,
            newMaxFrame,
          );
          const mappedFrame = mapPhysicalTimeToClipsFrame(
            videoRefs.current,
            detail.clips,
            fallbackMapped,
          );
          const firstCam = firstClip.cameras[0];
          const firstVideo = firstCam ? videoRefs.current.get(firstCam.camera_key) : undefined;
          if (firstVideo && firstCam && firstVideo.currentTime < firstCam.from_timestamp) {
            syncClipVideosToFrame(videoRefs.current, firstClip, 0);
          }
          currentFrameRef.current = mappedFrame;
          setCurrentFrame(mappedFrame);
        }
      } else {
        const nextFrame = options.resetFrameToZero
          ? 0
          : clampNumber(
              options.frameBeforeEdit - (options.trimStartOffset ?? 0),
              0,
              newMaxFrame,
            );
        currentFrameRef.current = nextFrame;
        setCurrentFrame(nextFrame);
        const match = findActiveClip(detail.clips, nextFrame);
        if (match) {
          syncClipVideosToFrame(videoRefs.current, match.clip, match.localFrame);
        }
      }

      episodeDetailRef.current = detail;
      setEpisodeDetail(detail);
      void refreshDatasets(result.dataset_id);
    },
    [refreshDatasets, scanRevision, videoPool],
  );

  const applyStructuralEditResult = useCallback(
    async (
      result: EditMutationResult,
      options: { pauseAtStart: boolean; invalidateAllCache: boolean },
    ) => {
      if (options.invalidateAllCache) {
        episodeDetailCacheRef.current.clear();
      } else {
        result.affected_episode_ids.forEach((id) => episodeDetailCacheRef.current.delete(id));
      }
      setHistoryState(result.history);

      if (options.pauseAtStart) {
        pendingAutoPlayRef.current = false;
        pendingSyncBarrierRef.current = false;
        setIsWaitingForSyncBarrier(false);
        isPlayingRef.current = false;
        setIsPlaying(false);
        pauseAllVideos(videoRefs.current);
      }

      const nextId = result.selected_episode_id ?? "";
      const resolvedDetail =
        result.episode_detail ?? (nextId ? await fetchEpisodeDetail(nextId) : null);

      if (resolvedDetail) {
        episodeDetailCacheRef.current.set(resolvedDetail.id, resolvedDetail);
        if (resolvedDetail.id !== selectedEpisodeIdRef.current) {
          skipNextSelectedLoadRef.current = resolvedDetail.id;
        }
        videoPool.setActiveEpisode(resolvedDetail.id);
        videoPool.syncEpisodeSeekPosition(resolvedDetail, scanRevision);
        currentFrameRef.current = 0;
        setCurrentFrame(0);
        episodeDetailRef.current = resolvedDetail;
        setEpisodeDetail(resolvedDetail);
        setSelectedEpisodeId(resolvedDetail.id);
        const firstClip = resolvedDetail.clips[0];
        if (firstClip) {
          syncClipVideosToFrame(videoRefs.current, firstClip, 0);
        }
      } else if (nextId) {
        if (options.pauseAtStart) {
          suppressNextAutoPlayRef.current = true;
        }
        setSelectedEpisodeId(nextId);
      }

      void silentlySyncDatasetList(result.dataset_id);
    },
    [scanRevision, silentlySyncDatasetList, videoPool],
  );

  const handleTrimEpisode = useCallback(
    async (episodeId: string, startFrame: number, endFrame: number) => {
      if (isMutatingEpisode) {
        return;
      }
      const wasPlaying = isPlayingRef.current;
      const frameBeforeEdit = getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await trimEpisode(episodeId, startFrame, endFrame);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          wasPlaying,
          frameBeforeEdit,
          trimStartOffset: startFrame,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to trim episode");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, getLiveFrame, isMutatingEpisode],
  );

  const handleTrimStartAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode || detail.length <= 1) {
      return;
    }
    const liveFrame = getLiveFrame();
    if (liveFrame <= 0) {
      return;
    }
    void handleTrimEpisode(detail.id, liveFrame, Math.max(liveFrame, detail.length - 1));
  }, [getLiveFrame, handleTrimEpisode, isMutatingEpisode]);

  const handleTrimEndAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode || detail.length <= 1) {
      return;
    }
    const liveFrame = getLiveFrame();
    if (liveFrame >= detail.length - 1) {
      return;
    }
    void handleTrimEpisode(detail.id, 0, liveFrame);
  }, [getLiveFrame, handleTrimEpisode, isMutatingEpisode]);

  const handleResetTrim = useCallback(
    async (episodeId: string) => {
      if (isMutatingEpisode) {
        return;
      }
      const wasPlaying = isPlayingRef.current;
      const frameBeforeEdit = getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await resetEpisodeTrim(episodeId);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          wasPlaying,
          frameBeforeEdit,
          resetFrameToZero: !wasPlaying,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to reset trim");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, getLiveFrame, isMutatingEpisode],
  );

  const handleUpdateTask = useCallback(
    async (episodeId: string, taskText: string) => {
      if (isMutatingEpisode) {
        return;
      }
      const wasPlaying = isPlayingRef.current;
      const frameBeforeEdit = getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await updateEpisodeTask(episodeId, taskText);
        await applyInPlaceEditResult(result, {
          preservePlayback: true,
          wasPlaying,
          frameBeforeEdit,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to update task");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, getLiveFrame, isMutatingEpisode],
  );

  const handleSplitEpisode = useCallback(
    async (episodeId: string, splitAtFrame: number) => {
      if (isMutatingEpisode) {
        return;
      }
      // Pause immediately so the user sees the exact split point while the request settles.
      pauseAllVideos(videoRefs.current);
      isPlayingRef.current = false;
      setIsPlaying(false);
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await splitEpisode(episodeId, splitAtFrame);
        await applyStructuralEditResult(result, {
          pauseAtStart: true,
          invalidateAllCache: false,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to split episode");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyStructuralEditResult, isMutatingEpisode],
  );

  const handleSplitAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || isMutatingEpisode) {
      return;
    }
    const liveFrame = getLiveFrame();
    if (liveFrame <= 0 || liveFrame >= detail.length - 1) {
      return;
    }
    void handleSplitEpisode(detail.id, liveFrame);
  }, [getLiveFrame, handleSplitEpisode, isMutatingEpisode]);

  const handleReorderClips = useCallback(
    async (episodeId: string, clipIndices: number[]) => {
      if (isMutatingEpisode) {
        return;
      }
      const frameBeforeEdit = getLiveFrame();
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await reorderEpisodeClips(episodeId, clipIndices);
        await applyInPlaceEditResult(result, {
          preservePlayback: false,
          wasPlaying: false,
          frameBeforeEdit,
          resetFrameToZero: true,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to reorder clips");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyInPlaceEditResult, getLiveFrame, isMutatingEpisode],
  );

  const handleUnmergeClip = useCallback(
    async (episodeId: string, clipIndex: number) => {
      if (isMutatingEpisode) {
        return;
      }
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const result = await unmergeClip(episodeId, clipIndex);
        await applyStructuralEditResult(result, {
          pauseAtStart: true,
          invalidateAllCache: false,
        });
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to unmerge clip");
      } finally {
        setIsMutatingEpisode(false);
      }
    },
    [applyStructuralEditResult, isMutatingEpisode],
  );

  const handleMergeSelected = useCallback(async () => {
    if (!selectedDatasetId || selectedMergeIds.length < 2 || isMutatingEpisode) {
      return;
    }
    const orderedIds = episodes
      .filter((ep) => selectedMergeIds.includes(ep.id))
      .map((ep) => ep.id);
    if (orderedIds.length < 2) {
      return;
    }
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await mergeEpisodes(selectedDatasetId, orderedIds);
      await applyStructuralEditResult(result, {
        pauseAtStart: true,
        invalidateAllCache: true,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to merge episodes");
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [applyStructuralEditResult, episodes, isMutatingEpisode, selectedDatasetId, selectedMergeIds]);

  const handleUndo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_undo || isMutatingEpisode) {
      return;
    }
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await undoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, {
        pauseAtStart: true,
        invalidateAllCache: true,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to undo");
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    historyState?.can_undo,
    isMutatingEpisode,
    selectedDatasetId,
    selectedEpisodeId,
  ]);

  const handleRedo = useCallback(async () => {
    if (!selectedDatasetId || !historyState?.can_redo || isMutatingEpisode) {
      return;
    }
    setSelectedMergeIds([]);
    setIsMutatingEpisode(true);
    setErrorMessage("");
    try {
      const result = await redoEdit(selectedDatasetId, selectedEpisodeId || undefined);
      await applyStructuralEditResult(result, {
        pauseAtStart: true,
        invalidateAllCache: true,
      });
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to redo");
    } finally {
      setIsMutatingEpisode(false);
    }
  }, [
    applyStructuralEditResult,
    historyState?.can_redo,
    isMutatingEpisode,
    selectedDatasetId,
    selectedEpisodeId,
  ]);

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
      episodeDetailCacheRef.current.clear();
      videoPool.clearAll();
      await refreshDatasets(result.dataset_id);
      setSelectedEpisodeId("");
      setScanRevision((prev) => prev + 1);
    },
    [refreshDatasets, videoPool],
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
    modalOpen: isImportModalOpen,
    onSelectEpisode: setSelectedEpisodeId,
    onTogglePlay: handleTogglePlay,
    onStepFrame: handleStepFrame,
    onTrimIn: handleTrimStartAtLiveFrame,
    onTrimOut: handleTrimEndAtLiveFrame,
    onSplitCurrent: handleSplitAtLiveFrame,
    onDeleteSelected: () => {
      if (selectedEpisodeId && !selectedEpisodeDeleted && !isMutatingEpisode) {
        void handleDeleteEpisode(selectedEpisodeId);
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
    episodes,
    selectedEpisodeId,
    selectedDatasetId,
    selectedMergeIds,
    searchQuery,
    showDeleted: settings.showDeleted,
    isLoadingEpisodes,
    isExporting,
    isMutating: isMutatingEpisode,
    onSearchChange: setSearchQuery,
    onSelectEpisode: setSelectedEpisodeId,
    onToggleMergeId: handleToggleMergeId,
    onClearMergeSelection: () => setSelectedMergeIds([]),
    onMergeSelected: () => {
      void handleMergeSelected();
    },
    onOpenImport: () => setIsImportModalOpen(true),
    onExportZip: handleExportZip,
  };

  const sharedInspectorProps = {
    episode: episodeDetail,
    currentFrame,
    isLoading: isLoadingDetail,
    isMutating: isMutatingEpisode,
    confirmBeforeDelete: settings.confirmBeforeDelete,
    onDeleteEpisode: handleDeleteEpisode,
    onRestoreEpisode: handleRestoreEpisode,
    onTrimEpisode: (episodeId: string, startFrame: number, endFrame: number) => {
      void handleTrimEpisode(episodeId, startFrame, endFrame);
    },
    onResetTrim: (episodeId: string) => {
      void handleResetTrim(episodeId);
    },
    onUpdateTask: (episodeId: string, taskText: string) => {
      void handleUpdateTask(episodeId, taskText);
    },
    onSplitEpisode: (episodeId: string, splitAtFrame: number) => {
      void handleSplitEpisode(episodeId, splitAtFrame);
    },
    onReorderClips: (episodeId: string, clipIndices: number[]) => {
      void handleReorderClips(episodeId, clipIndices);
    },
    onUnmergeClip: (episodeId: string, clipIndex: number) => {
      void handleUnmergeClip(episodeId, clipIndex);
    },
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
        onSelectDataset={(datasetId) => {
          setSelectedDatasetId(datasetId);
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
      />

      {errorMessage && (
        <div className="shrink-0 border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-xs text-rose-700 md:hidden">
          {errorMessage}
        </div>
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {showLeftPane && (
          <div className="hidden lg:flex lg:shrink-0">
            <EpisodeSidebar {...sharedSidebarProps} />
          </div>
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-slate-50">
          <CameraGrid
            episodeId={episodeDetail?.id ?? selectedEpisodeId}
            cameras={activeClip?.cameras ?? []}
            clipFps={activeClip?.fps ?? episodeDetail?.fps ?? DEFAULT_FPS}
            isLoadingMetadata={isLoadingDetail}
            isWaitingForSyncBarrier={isWaitingForSyncBarrier}
            cacheVersion={scanRevision}
            videoPool={videoPool}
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
            isMutating={isMutatingEpisode}
            clipBoundaries={episodeDetail?.clip_boundaries ?? []}
            isTrimmed={episodeDetail?.is_trimmed ?? false}
            onTogglePlay={handleTogglePlay}
            onStepFrame={handleStepFrame}
            onSeekFrame={handleSeekFrame}
            onChangePlaybackRate={setPlaybackRate}
            onTrimStart={handleTrimStartAtLiveFrame}
            onTrimEnd={handleTrimEndAtLiveFrame}
            onSplit={handleSplitAtLiveFrame}
            onResetTrim={() => {
              if (episodeDetail) {
                void handleResetTrim(episodeDetail.id);
              }
            }}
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
              onClick={() => setMobileDrawer("none")}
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
                  onSelectEpisode={(episodeId) => {
                    setSelectedEpisodeId(episodeId);
                    setMobileDrawer("none");
                  }}
                  onOpenImport={() => {
                    setMobileDrawer("none");
                    setIsImportModalOpen(true);
                  }}
                  onClose={() => setMobileDrawer("none")}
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
                <InspectorPane
                  {...sharedInspectorProps}
                  onClose={() => setMobileDrawer("none")}
                />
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
