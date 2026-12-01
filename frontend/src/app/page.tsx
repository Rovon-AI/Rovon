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
  isAbortError,
  restoreEpisode,
  triggerScan,
} from "@/lib/api";
import { LruCache } from "@/lib/lruCache";
import type {
  DatasetSummary,
  EpisodeDetail,
  EpisodeSummary,
  EpisodeVideoSegment,
  ImportDatasetResult,
  PlaybackRate,
} from "@/types/ticklab";

const DEFAULT_FPS = 30;
const EPISODE_DETAIL_CACHE_CAPACITY = 100;
// Small offset lands the browser decoder cleanly inside the target frame boundary.
const FRAME_SEEK_EPSILON_S = 0.001;
// Guard keeps video currentTime inside [from_timestamp, to_timestamp) of a concatenated MP4.
const SEGMENT_END_GUARD_S = 0.005;
const DRIFT_CORRECTION_FRAMES = 1.5;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function computeSegmentTime(
  segment: EpisodeVideoSegment,
  frameIndex: number,
  fps: number,
): number {
  const safeFps = fps > 0 ? fps : DEFAULT_FPS;
  const minTime = segment.from_timestamp;
  const maxTime = Math.max(minTime, segment.to_timestamp - SEGMENT_END_GUARD_S);
  const target = segment.from_timestamp + frameIndex / safeFps + FRAME_SEEK_EPSILON_S;
  return clamp(target, minTime, maxTime);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function syncVideosToFrame(
  videoMap: Map<string, HTMLVideoElement>,
  detail: EpisodeDetail | null,
  frameIndex: number,
): void {
  if (!detail) {
    return;
  }
  const clampedFrame = clamp(frameIndex, 0, Math.max(0, detail.length - 1));
  detail.cameras.forEach((seg) => {
    const video = videoMap.get(seg.camera_key);
    if (!video || video.readyState < 1) {
      return;
    }
    const targetTime = computeSegmentTime(seg, clampedFrame, detail.fps);
    if (Math.abs(video.currentTime - targetTime) > 0.002) {
      video.currentTime = targetTime;
    }
  });
}

function pauseAllVideos(videoMap: Map<string, HTMLVideoElement>): void {
  videoMap.forEach((video) => {
    if (!video.paused) {
      video.pause();
    }
  });
}

function useKeyboardNavigation(
  episodes: EpisodeSummary[],
  selectedEpisodeId: string,
  modalOpen: boolean,
  onSelectEpisode: (episodeId: string) => void,
  onTogglePlay: () => void,
  onStepFrame: (delta: number) => void,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (modalOpen || isEditableTarget(event.target)) {
        return;
      }
      if (event.code === "Space") {
        event.preventDefault();
        onTogglePlay();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        onStepFrame(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onStepFrame(1);
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        if (episodes.length === 0) {
          return;
        }
        event.preventDefault();
        const currentIdx = episodes.findIndex((ep) => ep.id === selectedEpisodeId);
        const offset = event.key === "ArrowUp" ? -1 : 1;
        const nextIdx = clamp(currentIdx + offset, 0, episodes.length - 1);
        onSelectEpisode(episodes[nextIdx].id);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [episodes, selectedEpisodeId, modalOpen, onSelectEpisode, onTogglePlay, onStepFrame]);
}

function useSyncedPlaybackLoop(
  isPlaying: boolean,
  episodeDetail: EpisodeDetail | null,
  playbackRate: PlaybackRate,
  videoRefs: React.RefObject<Map<string, HTMLVideoElement>>,
  currentFrameRef: React.RefObject<number>,
  setCurrentFrame: (frame: number) => void,
  setIsPlaying: (playing: boolean) => void,
): void {
  useEffect(() => {
    const videoMap = videoRefs.current;
    if (!isPlaying || !episodeDetail || episodeDetail.cameras.length === 0) {
      pauseAllVideos(videoMap);
      return;
    }

    const masterSeg = episodeDetail.cameras[0];
    const masterVideo = videoMap.get(masterSeg.camera_key);
    if (!masterVideo) {
      return;
    }

    const fps = episodeDetail.fps > 0 ? episodeDetail.fps : DEFAULT_FPS;
    const maxFrame = Math.max(0, episodeDetail.length - 1);
    const maxEndTime = Math.max(
      masterSeg.from_timestamp,
      masterSeg.to_timestamp - SEGMENT_END_GUARD_S,
    );
    const driftToleranceS = DRIFT_CORRECTION_FRAMES / fps;

    if (currentFrameRef.current >= maxFrame) {
      setCurrentFrame(0);
      syncVideosToFrame(videoMap, episodeDetail, 0);
    }

    episodeDetail.cameras.forEach((seg) => {
      const vid = videoMap.get(seg.camera_key);
      if (!vid) {
        return;
      }
      vid.playbackRate = playbackRate;
      void vid.play().catch(() => {});
    });

    let rafId = 0;
    const tick = () => {
      const elapsedS = masterVideo.currentTime - masterSeg.from_timestamp;
      setCurrentFrame(clamp(Math.round(elapsedS * fps), 0, maxFrame));

      if (masterVideo.currentTime >= maxEndTime || masterVideo.ended) {
        pauseAllVideos(videoMap);
        syncVideosToFrame(videoMap, episodeDetail, maxFrame);
        setCurrentFrame(maxFrame);
        setIsPlaying(false);
        return;
      }

      episodeDetail.cameras.slice(1).forEach((seg) => {
        const secondary = videoMap.get(seg.camera_key);
        if (!secondary || secondary.readyState < 1) {
          return;
        }
        const expected = clamp(
          seg.from_timestamp + elapsedS,
          seg.from_timestamp,
          Math.max(seg.from_timestamp, seg.to_timestamp - SEGMENT_END_GUARD_S),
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
      pauseAllVideos(videoMap);
    };
  }, [isPlaying, episodeDetail, playbackRate, videoRefs, currentFrameRef, setCurrentFrame, setIsPlaying]);
}

export default function TickLabWorkspacePage() {
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>("");
  const [episodes, setEpisodes] = useState<EpisodeSummary[]>([]);
  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>("");
  const [episodeDetail, setEpisodeDetail] = useState<EpisodeDetail | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");

  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanRevision, setScanRevision] = useState<number>(0);
  const [isLoadingEpisodes, setIsLoadingEpisodes] = useState<boolean>(false);
  const [isLoadingDetail, setIsLoadingDetail] = useState<boolean>(false);
  const [isMutatingEpisode, setIsMutatingEpisode] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState<boolean>(false);

  const [currentFrame, setCurrentFrame] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<PlaybackRate>(1);
  const [showLeftPane, setShowLeftPane] = useState<boolean>(true);
  const [showRightPane, setShowRightPane] = useState<boolean>(true);
  const [showDeleted, setShowDeleted] = useState<boolean>(true);
  const [confirmBeforeDelete, setConfirmBeforeDelete] = useState<boolean>(true);

  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const episodeDetailCacheRef = useRef<LruCache<string, EpisodeDetail>>(
    new LruCache(EPISODE_DETAIL_CACHE_CAPACITY),
  );
  const lastSyncedEpisodeKeyRef = useRef<string>("");
  const currentFrameRef = useRef<number>(0);
  currentFrameRef.current = currentFrame;

  const selectedEpisodeSummary = useMemo(
    () => episodes.find((ep) => ep.id === selectedEpisodeId) ?? null,
    [episodes, selectedEpisodeId],
  );

  const visibleEpisodes = useMemo(
    () => (showDeleted ? episodes : episodes.filter((ep) => !ep.is_deleted)),
    [episodes, showDeleted],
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
    if (!selectedDatasetId) {
      setEpisodes([]);
      setSelectedEpisodeId("");
      return;
    }
    const controller = new AbortController();
    setIsLoadingEpisodes(true);
    fetchEpisodes(selectedDatasetId, searchQuery, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) {
          return;
        }
        setEpisodes(list);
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
    pauseAllVideos(videoRefs.current);
    setCurrentFrame(0);
    currentFrameRef.current = 0;
    if (!selectedEpisodeId) {
      setIsLoadingDetail(false);
      setEpisodeDetail(null);
      return;
    }

    const cached = episodeDetailCacheRef.current.get(selectedEpisodeId);
    if (cached) {
      setIsLoadingDetail(false);
      setEpisodeDetail(cached);
      if (lastSyncedEpisodeKeyRef.current === `${cached.id}:${scanRevision}`) {
        syncVideosToFrame(videoRefs.current, cached, 0);
      }
      return;
    }

    const controller = new AbortController();
    setIsLoadingDetail(true);
    fetchEpisodeDetail(selectedEpisodeId, controller.signal)
      .then((detail) => {
        if (!controller.signal.aborted) {
          episodeDetailCacheRef.current.set(selectedEpisodeId, detail);
          setEpisodeDetail(detail);
          setCurrentFrame(0);
          currentFrameRef.current = 0;
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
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
  }, [selectedEpisodeId, scanRevision]);

  useEffect(() => {
    if (!episodeDetail) {
      lastSyncedEpisodeKeyRef.current = "";
      return;
    }
    const syncKey = `${episodeDetail.id}:${scanRevision}`;
    if (lastSyncedEpisodeKeyRef.current === syncKey) {
      return;
    }
    lastSyncedEpisodeKeyRef.current = syncKey;

    episodeDetail.cameras.forEach((seg) => {
      const video = videoRefs.current.get(seg.camera_key);
      if (!video || video.readyState < 1) {
        return;
      }
      video.playbackRate = playbackRate;
      const targetTime = computeSegmentTime(seg, 0, episodeDetail.fps);
      if (Math.abs(video.currentTime - targetTime) > 0.002) {
        video.currentTime = targetTime;
      }
    });
  }, [episodeDetail, playbackRate, scanRevision]);

  const handleVideoLoaded = useCallback(
    (cameraKey: string) => {
      if (!episodeDetail) {
        return;
      }
      const segment = episodeDetail.cameras.find((c) => c.camera_key === cameraKey);
      const video = videoRefs.current.get(cameraKey);
      if (!segment || !video) {
        return;
      }
      video.playbackRate = playbackRate;
      video.currentTime = computeSegmentTime(segment, currentFrameRef.current, episodeDetail.fps);
    },
    [episodeDetail, playbackRate],
  );

  useEffect(() => {
    videoRefs.current.forEach((video) => {
      video.playbackRate = playbackRate;
    });
  }, [playbackRate]);

  useSyncedPlaybackLoop(
    isPlaying,
    episodeDetail,
    playbackRate,
    videoRefs,
    currentFrameRef,
    setCurrentFrame,
    setIsPlaying,
  );

  const handleSeekFrame = useCallback(
    (frameIndex: number) => {
      if (!episodeDetail) {
        return;
      }
      setIsPlaying(false);
      pauseAllVideos(videoRefs.current);
      const clamped = clamp(frameIndex, 0, Math.max(0, episodeDetail.length - 1));
      setCurrentFrame(clamped);
      syncVideosToFrame(videoRefs.current, episodeDetail, clamped);
    },
    [episodeDetail],
  );

  const handleStepFrame = useCallback(
    (delta: number) => handleSeekFrame(currentFrameRef.current + delta),
    [handleSeekFrame],
  );

  const handleTogglePlay = useCallback(() => {
    if (episodeDetail) {
      setIsPlaying((prev) => !prev);
    }
  }, [episodeDetail]);

  const handleRescan = useCallback(async () => {
    setIsScanning(true);
    setErrorMessage("");
    try {
      await triggerScan();
      episodeDetailCacheRef.current.clear();
      await refreshDatasets();
      setScanRevision((prev) => prev + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setIsScanning(false);
    }
  }, [refreshDatasets]);

  const applyEpisodeDeletionState = useCallback(
    (episodeId: string, deleted: boolean) => {
      episodeDetailCacheRef.current.update(episodeId, (prev) => ({
        ...prev,
        is_deleted: deleted,
      }));
      setEpisodes((prev) =>
        prev.map((ep) => (ep.id === episodeId ? { ...ep, is_deleted: deleted } : ep)),
      );
      setEpisodeDetail((prev) =>
        prev && prev.id === episodeId ? { ...prev, is_deleted: deleted } : prev,
      );
      if (deleted && !showDeleted) {
        const nextActive = episodes.find((ep) => ep.id !== episodeId && !ep.is_deleted);
        if (nextActive) {
          setSelectedEpisodeId(nextActive.id);
        }
      }
    },
    [episodes, showDeleted],
  );

  const handleDeleteEpisode = useCallback(
    async (episodeId: string) => {
      setIsMutatingEpisode(true);
      setErrorMessage("");
      try {
        const res = await deleteEpisode(episodeId);
        applyEpisodeDeletionState(res.id, res.is_deleted);
        await refreshDatasets();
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
        applyEpisodeDeletionState(res.id, res.is_deleted);
        await refreshDatasets();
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

  useKeyboardNavigation(
    visibleEpisodes,
    selectedEpisodeId,
    isImportModalOpen,
    setSelectedEpisodeId,
    handleTogglePlay,
    handleStepFrame,
  );

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-50 text-slate-900">
      <HeaderBar
        datasets={datasets}
        selectedDatasetId={selectedDatasetId}
        selectedEpisodeIndex={selectedEpisodeIndex}
        selectedEpisodeDeleted={selectedEpisodeDeleted}
        errorMessage={errorMessage}
        isScanning={isScanning}
        showLeftPane={showLeftPane}
        showRightPane={showRightPane}
        showDeleted={showDeleted}
        confirmBeforeDelete={confirmBeforeDelete}
        onSelectDataset={(datasetId) => {
          setSelectedDatasetId(datasetId);
          setSelectedEpisodeId("");
        }}
        onRescan={handleRescan}
        onToggleLeftPane={() => setShowLeftPane((prev) => !prev)}
        onToggleRightPane={() => setShowRightPane((prev) => !prev)}
        onToggleShowDeleted={setShowDeleted}
        onToggleConfirmBeforeDelete={setConfirmBeforeDelete}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showLeftPane && (
          <EpisodeSidebar
            episodes={episodes}
            selectedEpisodeId={selectedEpisodeId}
            selectedDatasetId={selectedDatasetId}
            searchQuery={searchQuery}
            showDeleted={showDeleted}
            isLoadingEpisodes={isLoadingEpisodes}
            isExporting={isExporting}
            onSearchChange={setSearchQuery}
            onSelectEpisode={setSelectedEpisodeId}
            onOpenImport={() => setIsImportModalOpen(true)}
            onExportZip={handleExportZip}
          />
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-slate-50">
          <CameraGrid
            cameras={episodeDetail?.cameras ?? []}
            cacheVersion={scanRevision}
            registerVideoRef={registerVideoRef}
            unregisterVideoRef={unregisterVideoRef}
            onVideoLoaded={handleVideoLoaded}
          />

          <TimelineControls
            currentFrame={currentFrame}
            totalFrames={episodeDetail?.length ?? 0}
            fps={episodeDetail?.fps ?? DEFAULT_FPS}
            isPlaying={isPlaying}
            playbackRate={playbackRate}
            disabled={!episodeDetail}
            onTogglePlay={handleTogglePlay}
            onStepFrame={handleStepFrame}
            onSeekFrame={handleSeekFrame}
            onChangePlaybackRate={setPlaybackRate}
          />
        </main>

        {showRightPane && (
          <InspectorPane
            episode={episodeDetail}
            isLoading={isLoadingDetail}
            isMutating={isMutatingEpisode}
            confirmBeforeDelete={confirmBeforeDelete}
            onDeleteEpisode={handleDeleteEpisode}
            onRestoreEpisode={handleRestoreEpisode}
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
