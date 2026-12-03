"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import {
  applyAutoplayVideoAttributes,
  buildVersionedStreamUrl,
  computeClipCameraTime,
  VIDEO_READY_STATE_CURRENT_DATA,
} from "@/lib/clipPlayback";
import type { VideoPreloadPool } from "@/lib/videoPreloadPool";
import type { ResolvedClipCamera } from "@/types/ticklab";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface CameraGridProps {
  episodeId: string;
  cameras: ResolvedClipCamera[];
  clipFps: number;
  isLoadingMetadata: boolean;
  isWaitingForSyncBarrier: boolean;
  cacheVersion: number;
  videoPool: VideoPreloadPool;
  registerVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  unregisterVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  onVideoReady: (cameraKey: string, streamUrl: string) => void;
}

interface CameraVideoTileProps {
  episodeId: string;
  camera: ResolvedClipCamera;
  clipFps: number;
  streamUrl: string;
  videoPool: VideoPreloadPool;
  registerVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  unregisterVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  onVideoReady: (cameraKey: string, streamUrl: string) => void;
}

const SKELETON_PLACEHOLDER_COUNT = 2;

function getGridContainerClass(cameraCount: number): string {
  if (cameraCount <= 1) {
    return "grid w-full max-w-4xl grid-cols-1";
  }
  if (cameraCount === 2) {
    return "grid w-full max-w-6xl grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:gap-6";
  }
  if (cameraCount <= 4) {
    return "grid w-full max-w-5xl grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4";
  }
  return "grid w-full max-w-6xl grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 xl:grid-cols-3";
}

function formatResolution(width: number | null, height: number | null): string {
  if (!width || !height) {
    return "—";
  }
  return `${width}×${height}`;
}

function CameraVideoTile({
  episodeId,
  camera,
  clipFps,
  streamUrl,
  videoPool,
  registerVideoRef,
  unregisterVideoRef,
  onVideoReady,
}: CameraVideoTileProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const episodeIdRef = useRef<string>(episodeId);
  episodeIdRef.current = episodeId;
  const initialSeekTimeRef = useRef<number>(computeClipCameraTime(camera, 0, clipFps));
  initialSeekTimeRef.current = computeClipCameraTime(camera, 0, clipFps);
  const onVideoReadyRef = useRef(onVideoReady);
  onVideoReadyRef.current = onVideoReady;

  // Acquire warm <video> from the LRU pool and move it into the visible slot without
  // reloading when Trim edits change clip bounds on the same physical MP4 shard URL.
  useIsomorphicLayoutEffect(() => {
    const slot = slotRef.current;
    if (!slot) {
      return;
    }

    const video = videoPool.acquire(
      streamUrl,
      initialSeekTimeRef.current,
      episodeIdRef.current || undefined,
    );
    applyAutoplayVideoAttributes(video);
    video.className = "h-full w-full object-contain";
    slot.appendChild(video);
    registerVideoRef(camera.camera_key, video);

    const handleReady = () => {
      onVideoReadyRef.current(camera.camera_key, streamUrl);
    };

    video.addEventListener("loadeddata", handleReady);
    video.addEventListener("canplay", handleReady);

    if (video.readyState >= VIDEO_READY_STATE_CURRENT_DATA) {
      handleReady();
    }

    return () => {
      video.removeEventListener("loadeddata", handleReady);
      video.removeEventListener("canplay", handleReady);
      unregisterVideoRef(camera.camera_key, video);
      // Park decoded <video> back into the offscreen LRU pool instead of destroying its buffer.
      videoPool.release(streamUrl, video);
    };
  }, [camera.camera_key, streamUrl, videoPool, registerVideoRef, unregisterVideoRef]);

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="flex h-8 items-center justify-between border-b border-slate-100 bg-white px-3">
        <span
          title={camera.camera_key}
          className="truncate text-xs font-medium text-slate-700"
        >
          {camera.label || camera.camera_key}
        </span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-slate-400">
          {formatResolution(camera.width, camera.height)}
        </span>
      </div>

      <div className="relative flex aspect-video items-center justify-center bg-slate-900">
        <div ref={slotRef} className="h-full w-full" />
      </div>
    </div>
  );
}

export function CameraGrid({
  episodeId,
  cameras,
  clipFps,
  isLoadingMetadata,
  isWaitingForSyncBarrier,
  cacheVersion,
  videoPool,
  registerVideoRef,
  unregisterVideoRef,
  onVideoReady,
}: CameraGridProps) {
  // Stage 1: Delay <video> mounting only on uncached episode metadata fetches.
  if (isLoadingMetadata) {
    return (
      <div className="flex flex-1 min-h-0 flex-col items-center overflow-y-auto bg-slate-50 p-2.5 sm:p-4 lg:p-6">
        <div className={`${getGridContainerClass(SKELETON_PLACEHOLDER_COUNT)} my-auto`}>
          {Array.from({ length: SKELETON_PLACEHOLDER_COUNT }).map((_, idx) => (
            <div
              key={idx}
              className="flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white"
            >
              <div className="flex h-8 items-center justify-between border-b border-slate-100 px-3">
                <div className="h-3 w-24 animate-pulse rounded bg-slate-200" />
                <div className="h-3 w-14 animate-pulse rounded bg-slate-100" />
              </div>
              <div className="flex aspect-video items-center justify-center bg-slate-100">
                <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (cameras.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center bg-slate-50 p-4 sm:p-6">
        <div className="rounded-lg border border-slate-200 bg-white px-6 py-4 text-xs text-slate-500">
          No camera streams available for this episode
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex flex-1 min-h-0 flex-col items-center overflow-y-auto bg-slate-50 p-2.5 sm:p-4 lg:p-6">
      {isWaitingForSyncBarrier && (
        <div className="absolute right-3 top-3 z-10 flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/95 px-3 py-1 text-xs font-medium text-slate-700 shadow-sm sm:right-4 sm:top-4">
          <Loader2 className="h-3 w-3 animate-spin text-blue-600" />
          <span>Syncing clip...</span>
        </div>
      )}

      <div className={`${getGridContainerClass(cameras.length)} my-auto`}>
        {cameras.map((cam) => {
          const streamUrl = buildVersionedStreamUrl(cam.stream_url, cacheVersion);
          return (
            <CameraVideoTile
              key={cam.camera_key}
              episodeId={episodeId}
              camera={cam}
              clipFps={clipFps}
              streamUrl={streamUrl}
              videoPool={videoPool}
              registerVideoRef={registerVideoRef}
              unregisterVideoRef={unregisterVideoRef}
              onVideoReady={onVideoReady}
            />
          );
        })}
      </div>
    </div>
  );
}
