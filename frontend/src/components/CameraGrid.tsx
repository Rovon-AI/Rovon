"use client";

import { useEffect, useRef } from "react";
import { getVideoStreamUrl } from "@/lib/api";
import type { EpisodeVideoSegment } from "@/types/ticklab";

interface CameraGridProps {
  cameras: EpisodeVideoSegment[];
  cacheVersion: number;
  registerVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  unregisterVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  onVideoLoaded: (cameraKey: string) => void;
}

interface CameraVideoTileProps {
  camera: EpisodeVideoSegment;
  streamUrl: string;
  registerVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  unregisterVideoRef: (cameraKey: string, element: HTMLVideoElement) => void;
  onVideoLoaded: (cameraKey: string) => void;
}

function buildStreamUrl(streamPath: string, cacheVersion: number): string {
  const baseUrl = getVideoStreamUrl(streamPath);
  if (cacheVersion <= 0) {
    return baseUrl;
  }
  const separator = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${separator}v=${cacheVersion}`;
}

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
  onVideoLoaded,
}: CameraVideoTileProps) {
  const localVideoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const video = localVideoRef.current;
    if (!video) {
      return;
    }
    registerVideoRef(camera.camera_key, video);
    return () => {
      unregisterVideoRef(camera.camera_key, video);
    };
  }, [camera.camera_key, registerVideoRef, unregisterVideoRef]);

  useEffect(() => {
    const video = localVideoRef.current;
    if (!video) {
      return;
    }
    if (video.getAttribute("src") !== streamUrl) {
      video.setAttribute("src", streamUrl);
      video.load();
    }
    return () => {
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [streamUrl]);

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
          preload="metadata"
          playsInline
          muted
          onLoadedMetadata={() => onVideoLoaded(camera.camera_key)}
          className="h-full w-full object-contain"
        />
      </div>
    </div>
  );
}

export function CameraGrid({
  cameras,
  cacheVersion,
  registerVideoRef,
  unregisterVideoRef,
  onVideoLoaded,
}: CameraGridProps) {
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
    <div className="flex flex-1 min-h-0 items-center justify-center overflow-y-auto bg-slate-50 p-6">
      <div className={getGridContainerClass(cameras.length)}>
        {cameras.map((cam) => {
          const streamUrl = buildStreamUrl(cam.stream_url, cacheVersion);
          return (
            <CameraVideoTile
              key={`${cam.camera_key}:${streamUrl}`}
              camera={cam}
              streamUrl={streamUrl}
              registerVideoRef={registerVideoRef}
              unregisterVideoRef={unregisterVideoRef}
              onVideoLoaded={onVideoLoaded}
            />
          );
        })}
      </div>
    </div>
  );
}
