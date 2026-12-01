"use client";

import { Activity } from "lucide-react";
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

function WorkspaceHeader({
  selectedDataset,
  errorMessage,
}: {
  selectedDataset: DatasetSummary | null;
  errorMessage: string;
}) {
  return (
    <header className="flex h-11 shrink-0 items-center justify-between border-b border-[#232d3b] bg-[#0d1218] px-4">
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2">
          <span className="inline-flex h-6 w-6 items-center justify-center rounded bg-cyan-500/20 text-cyan-300 ring-1 ring-cyan-400/40">
            <Activity className="h-3.5 w-3.5" />
          </span>
          <span className="text-sm font-bold tracking-tight text-slate-50">TickLab</span>
          <span className="text-[11px] font-medium text-slate-400">by PaisyaluAI</span>
        </div>
        {selectedDataset && (
          <div className="hidden items-center gap-2 border-l border-[#232d3b] pl-3 font-mono-tech text-[11px] text-slate-400 md:flex">
            <span className="rounded bg-[#161d27] px-1.5 py-0.5 text-cyan-300">
              {selectedDataset.codebase_version}
            </span>
            <span>{selectedDataset.robot_type ?? "robot"}</span>
            <span>· {selectedDataset.fps} Hz</span>
            <span>· {selectedDataset.total_frames} frames</span>
          </div>
        )}
      </div>

      {errorMessage && (
        <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-0.5 text-xs text-rose-300">
          {errorMessage}
        </div>
      )}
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
  const [isLoadingEpisodes, setIsLoadingEpisodes] = useState<boolean>(false);
  const [isLoadingDetail, setIsLoadingDetail] = useState<boolean>(false);
  const [currentFrame, setCurrentFrame] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<PlaybackRate>(1);

  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const currentFrameRef = useRef<number>(0);
  currentFrameRef.current = currentFrame;

  const selectedDataset = useMemo(
    () => datasets.find((ds) => ds.id === selectedDatasetId) ?? null,
    [datasets, selectedDatasetId],
  );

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
      setErrorMessage(err instanceof Error ? err.message : "データセットの取得に失敗しました");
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
          setErrorMessage(err instanceof Error ? err.message : "エピソード一覧の取得に失敗しました");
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
  }, [selectedDatasetId, searchQuery]);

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
          setErrorMessage(err instanceof Error ? err.message : "エピソード詳細の取得に失敗しました");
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
  }, [selectedEpisodeId]);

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
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "再スキャンに失敗しました");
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
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[#090c10] text-slate-100">
      <WorkspaceHeader selectedDataset={selectedDataset} errorMessage={errorMessage} />
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <EpisodeSidebar
          datasets={datasets}
          selectedDatasetId={selectedDatasetId}
          episodes={episodes}
          selectedEpisodeId={selectedEpisodeId}
          searchQuery={searchQuery}
          isScanning={isScanning}
          isLoadingEpisodes={isLoadingEpisodes}
          onSelectDataset={(datasetId) => {
            setSelectedDatasetId(datasetId);
            setSelectedEpisodeId("");
          }}
          onRescan={handleRescan}
          onSearchChange={setSearchQuery}
          onSelectEpisode={setSelectedEpisodeId}
        />
        <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[#090c10]">
          <div className="min-h-0 flex-1 overflow-hidden p-3">
            <CameraGrid
              episodeId={episodeDetail?.id ?? "none"}
              cameras={episodeDetail?.cameras ?? []}
              currentFrame={currentFrame}
              registerVideoRef={registerVideoRef}
              onVideoLoaded={handleVideoLoaded}
            />
          </div>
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
        <InspectorPane episode={episodeDetail} isLoading={isLoadingDetail} />
      </div>
    </div>
  );
}
