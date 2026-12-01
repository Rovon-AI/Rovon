"use client";

import { getVideoStreamUrl } from "@/lib/api";
import type { EpisodeVideoSegment } from "@/types/ticklab";

interface CameraGridProps {
  episodeId: string;
  cameras: EpisodeVideoSegment[];
  cacheVersion: number;
  registerVideoRef: (cameraKey: string, element: HTMLVideoElement | null) => void;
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

export function CameraGrid({
  episodeId,
  cameras,
  cacheVersion,
  registerVideoRef,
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
        {cameras.map((cam) => (
          <div
            key={`${episodeId}:${cam.camera_key}:${cacheVersion}`}
            className="flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white"
          >
            <div className="flex h-8 items-center justify-between border-b border-slate-100 bg-white px-3">
              <span
                title={cam.camera_key}
                className="truncate text-xs font-medium text-slate-700"
              >
                {cam.label || cam.camera_key}
              </span>
              <span className="shrink-0 font-mono text-xs tabular-nums text-slate-400">
                {formatResolution(cam.width, cam.height)}
              </span>
            </div>

            <div className="relative flex aspect-video items-center justify-center bg-slate-900">
              <video
                ref={(el) => registerVideoRef(cam.camera_key, el)}
                src={buildStreamUrl(cam.stream_url, cacheVersion)}
                preload="auto"
                playsInline
                muted
                onLoadedMetadata={() => onVideoLoaded(cam.camera_key)}
                className="h-full w-full object-contain"
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
