"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useRef } from "react";
import { buildVersionedStreamUrl } from "@/lib/clipPlayback";
import type { ResolvedClipCamera } from "@/types/ticklab";

interface CameraGridProps {
  cameras: ResolvedClipCamera[];
  isLoadingMetadata: boolean;
  isWaitingForSyncBarrier: boolean;
  cacheVersion: number;
  registerVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  unregisterVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  onVideoReady: (cameraKey: string, streamUrl: string) => void;
}

interface CameraVideoTileProps {
  camera: ResolvedClipCamera;
  streamUrl: string;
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
    return "grid w-full max-w-6xl grid-cols-2 gap-6";
  }
  if (cameraCount <= 4) {
    return "grid w-full max-w-5xl grid-cols-2 gap-4";
  }
  return "grid w-full max-w-6xl grid-cols-3 gap-4";
}

function formatResolution(width: number | null, height: number | null): string {
  if (!width || !height) {
    return "—";
  }
  return `${width}×${height}`;
}

function CameraVideoTile({
  camera,
  streamUrl,
  registerVideoRef,
  unregisterVideoRef,
  onVideoReady,
}: CameraVideoTileProps) {
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const currentStreamUrlRef = useRef<string>(streamUrl);
  currentStreamUrlRef.current = streamUrl;

  useEffect(() => {
    const video = localVideoRef.current;
    if (!video) {
      return;
    }
    registerVideoRef(camera.camera_key, video);
    return () => {
      unregisterVideoRef(camera.camera_key, video);
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [camera.camera_key, registerVideoRef, unregisterVideoRef]);

  useEffect(() => {
    const video = localVideoRef.current;
    if (!video) {
      return;
    }
    // Only reload when switching physical MP4 shards; clips in the same MP4 seek in place.
    if (video.getAttribute("src") !== streamUrl) {
      video.setAttribute("src", streamUrl);
      video.load();
    } else if (video.readyState >= 2) {
      onVideoReady(camera.camera_key, streamUrl);
    }
  }, [camera.camera_key, streamUrl, onVideoReady]);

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
        <video
          ref={localVideoRef}
          preload="auto"
          playsInline
          muted
          onLoadedData={() => onVideoReady(camera.camera_key, currentStreamUrlRef.current)}
          className="h-full w-full object-contain"
        />
      </div>
    </div>
  );
}

export function CameraGrid({
  cameras,
  isLoadingMetadata,
  isWaitingForSyncBarrier,
  cacheVersion,
  registerVideoRef,
  unregisterVideoRef,
  onVideoReady,
}: CameraGridProps) {
  // Stage 1: Delay <video> mounting until episode metadata resolves to avoid aborting stale streams.
  if (isLoadingMetadata) {
    return (
      <div className="flex flex-1 min-h-0 items-center justify-center overflow-y-auto bg-slate-50 p-6">
        <div className={getGridContainerClass(SKELETON_PLACEHOLDER_COUNT)}>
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
      <div className="flex flex-1 items-center justify-center bg-slate-50 p-6">
        <div className="rounded-lg border border-slate-200 bg-white px-6 py-4 text-xs text-slate-500">
          No camera streams available for this episode
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex flex-1 min-h-0 items-center justify-center overflow-y-auto bg-slate-50 p-6">
      {isWaitingForSyncBarrier && (
        <div className="absolute right-4 top-4 z-10 flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/95 px-3 py-1 text-xs font-medium text-slate-700 shadow-sm">
          <Loader2 className="h-3 w-3 animate-spin text-blue-600" />
          <span>Syncing clip...</span>
        </div>
      )}

      <div className={getGridContainerClass(cameras.length)}>
        {cameras.map((cam) => {
          const streamUrl = buildVersionedStreamUrl(cam.stream_url, cacheVersion);
          return (
            <CameraVideoTile
              key={cam.camera_key}
              camera={cam}
              streamUrl={streamUrl}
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
