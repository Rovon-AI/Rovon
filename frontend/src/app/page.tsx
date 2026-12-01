"use client";

import { PanelLeft, PanelRight, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CameraGrid } from "@/components/CameraGrid";
import { EpisodeSidebar } from "@/components/EpisodeSidebar";
import { InspectorPane } from "@/components/InspectorPane";
import { TimelineControls } from "@/components/TimelineControls";
import {
  fetchDatasets,
  fetchEpisodeDetail,
  fetchEpisodes,
  triggerScan,
} from "@/lib/api";
import type {
  DatasetSummary,
  EpisodeDetail,
  EpisodeSummary,
  EpisodeVideoSegment,
  PlaybackRate,
} from "@/types/ticklab";

const DEFAULT_FPS = 30;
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
  onSelectEpisode: (episodeId: string) => void,
  onTogglePlay: () => void,
  onStepFrame: (delta: number) => void,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) {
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
  }, [episodes, selectedEpisodeId, onSelectEpisode, onTogglePlay, onStepFrame]);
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

interface WorkspaceHeaderProps {
  datasets: DatasetSummary[];
  selectedDatasetId: string;
  selectedEpisodeIndex: number | null;
  errorMessage: string;
  isScanning: boolean;
  showLeftPane: boolean;
  showRightPane: boolean;
  onSelectDataset: (datasetId: string) => void;
  onRescan: () => void;
  onToggleLeftPane: () => void;
  onToggleRightPane: () => void;
}

function WorkspaceHeader({
  datasets,
  selectedDatasetId,
  selectedEpisodeIndex,
  errorMessage,
  isScanning,
  showLeftPane,
  showRightPane,
  onSelectDataset,
  onRescan,
  onToggleLeftPane,
  onToggleRightPane,
}: WorkspaceHeaderProps) {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4">
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-sm font-semibold tracking-tight text-slate-900">
          TickLab
        </span>
        <span className="text-slate-300">/</span>

        <select
          aria-label="Dataset selector"
          value={selectedDatasetId}
          onChange={(event) => onSelectDataset(event.target.value)}
          className="cursor-pointer rounded-md bg-transparent px-2 py-1 text-sm font-medium text-slate-900 outline-none transition-colors hover:bg-slate-100 focus:bg-slate-100"
        >
          {datasets.length === 0 ? (
            <option value="">No datasets</option>
          ) : (
            datasets.map((dataset) => (
              <option key={dataset.id} value={dataset.id}>
                {dataset.id}
              </option>
            ))
          )}
        </select>

        {selectedEpisodeIndex !== null && (
          <>
            <span className="text-slate-300">/</span>
            <span className="font-mono text-sm tabular-nums text-slate-500">
              Episode #{selectedEpisodeIndex}
            </span>
          </>
        )}
      </div>

      <div className="flex items-center gap-2">
        {errorMessage && (
          <span className="rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs text-rose-700">
            {errorMessage}
          </span>
        )}

        <button
          type="button"
          onClick={onRescan}
          disabled={isScanning}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isScanning ? "animate-spin" : ""}`} />
          <span>{isScanning ? "Rescanning..." : "Rescan"}</span>
        </button>

        <button
          type="button"
          onClick={onToggleLeftPane}
          title={showLeftPane ? "Hide episode sidebar" : "Show episode sidebar"}
          aria-label="Toggle left panel"
          aria-pressed={showLeftPane}
          className={`inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 transition-colors ${
            showLeftPane
              ? "bg-blue-50 text-blue-700"
              : "bg-white text-slate-500 hover:bg-slate-100"
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={onToggleRightPane}
          title={showRightPane ? "Hide inspector pane" : "Show inspector pane"}
          aria-label="Toggle right panel"
          aria-pressed={showRightPane}
          className={`inline-flex h-8 w-8 items-center justify-center rounded-md border border-slate-200 transition-colors ${
            showRightPane
              ? "bg-blue-50 text-blue-700"
              : "bg-white text-slate-500 hover:bg-slate-100"
          }`}
        >
          <PanelRight className="h-4 w-4" />
        </button>
      </div>
    </header>
  );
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
  const [currentFrame, setCurrentFrame] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<PlaybackRate>(1);
  const [showLeftPane, setShowLeftPane] = useState<boolean>(true);
  const [showRightPane, setShowRightPane] = useState<boolean>(true);

  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const currentFrameRef = useRef<number>(0);
  currentFrameRef.current = currentFrame;

  const selectedEpisodeIndex = useMemo(() => {
    if (episodeDetail) {
      return episodeDetail.episode_index;
    }
    const found = episodes.find((ep) => ep.id === selectedEpisodeId);
    return found ? found.episode_index : null;
  }, [episodeDetail, episodes, selectedEpisodeId]);

  const registerVideoRef = useCallback(
    (cameraKey: string, element: HTMLVideoElement | null) => {
      if (element) {
        videoRefs.current.set(cameraKey, element);
      } else {
        videoRefs.current.delete(cameraKey);
      }
    },
    [],
  );

  const loadInitialDatasets = useCallback(async () => {
    try {
      setErrorMessage("");
      const list = await fetchDatasets();
      setDatasets(list);
      setSelectedDatasetId((prev) =>
        prev && list.some((item) => item.id === prev) ? prev : (list[0]?.id ?? ""),
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to load datasets");
    }
  }, []);

  useEffect(() => {
    void loadInitialDatasets();
  }, [loadInitialDatasets]);

  useEffect(() => {
    if (!selectedDatasetId) {
      setEpisodes([]);
      setSelectedEpisodeId("");
      return;
    }
    let cancelled = false;
    setIsLoadingEpisodes(true);
    fetchEpisodes(selectedDatasetId, searchQuery)
      .then((list) => {
        if (cancelled) {
          return;
        }
        setEpisodes(list);
        setSelectedEpisodeId((prev) =>
          prev && list.some((ep) => ep.id === prev) ? prev : (list[0]?.id ?? ""),
        );
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load episodes");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingEpisodes(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDatasetId, searchQuery, scanRevision]);

  useEffect(() => {
    setIsPlaying(false);
    pauseAllVideos(videoRefs.current);
    setCurrentFrame(0);
    if (!selectedEpisodeId) {
      setEpisodeDetail(null);
      return;
    }
    let cancelled = false;
    setIsLoadingDetail(true);
    fetchEpisodeDetail(selectedEpisodeId)
      .then((detail) => {
        if (!cancelled) {
          setEpisodeDetail(detail);
          setCurrentFrame(0);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load episode detail");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingDetail(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedEpisodeId, scanRevision]);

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
      await loadInitialDatasets();
      setScanRevision((prev) => prev + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setIsScanning(false);
    }
  }, [loadInitialDatasets]);

  useKeyboardNavigation(
    episodes,
    selectedEpisodeId,
    setSelectedEpisodeId,
    handleTogglePlay,
    handleStepFrame,
  );

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-slate-50 text-slate-900">
      <WorkspaceHeader
        datasets={datasets}
        selectedDatasetId={selectedDatasetId}
        selectedEpisodeIndex={selectedEpisodeIndex}
        errorMessage={errorMessage}
        isScanning={isScanning}
        showLeftPane={showLeftPane}
        showRightPane={showRightPane}
        onSelectDataset={(datasetId) => {
          setSelectedDatasetId(datasetId);
          setSelectedEpisodeId("");
        }}
        onRescan={handleRescan}
        onToggleLeftPane={() => setShowLeftPane((prev) => !prev)}
        onToggleRightPane={() => setShowRightPane((prev) => !prev)}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showLeftPane && (
          <EpisodeSidebar
            episodes={episodes}
            selectedEpisodeId={selectedEpisodeId}
            searchQuery={searchQuery}
            isLoadingEpisodes={isLoadingEpisodes}
            onSearchChange={setSearchQuery}
            onSelectEpisode={setSelectedEpisodeId}
          />
        )}

        <main className="flex min-w-0 flex-1 flex-col bg-slate-50">
          <CameraGrid
            episodeId={episodeDetail?.id ?? "none"}
            cameras={episodeDetail?.cameras ?? []}
            cacheVersion={scanRevision}
            registerVideoRef={registerVideoRef}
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
          <InspectorPane episode={episodeDetail} isLoading={isLoadingDetail} />
        )}
      </div>
    </div>
  );
}
