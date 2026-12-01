"use client";

import { Video } from "lucide-react";
import { getVideoStreamUrl } from "@/lib/api";
import type { EpisodeVideoSegment } from "@/types/ticklab";

interface CameraGridProps {
  episodeId: string;
  cameras: EpisodeVideoSegment[];
  currentFrame: number;
  registerVideoRef: (cameraKey: string, element: HTMLVideoElement | null) => void;
  onVideoLoaded: (cameraKey: string) => void;
}

function getGridColumnsClass(cameraCount: number): string {
  if (cameraCount <= 1) {
    return "grid-cols-1";
  }
  if (cameraCount <= 4) {
    return "grid-cols-1 md:grid-cols-2";
  }
  return "grid-cols-1 md:grid-cols-2 xl:grid-cols-3";
}

function formatSegmentRange(fromTs: number, toTs: number): string {
  return `${fromTs.toFixed(2)}s – ${toTs.toFixed(2)}s`;
}

export function CameraGrid({
  episodeId,
  cameras,
  currentFrame,
  registerVideoRef,
  onVideoLoaded,
}: CameraGridProps) {
  if (cameras.length === 0) {
    return (
      <div className="flex h-full items-center justify-center rounded border border-dashed border-[#232d3b] bg-[#0c1016] p-6 text-xs text-slate-500">
        カメラ映像が登録されていません
      </div>
    );
  }

  const gridColsClass = getGridColumnsClass(cameras.length);

  return (
    <div className={`grid h-full auto-rows-fr gap-2.5 ${gridColsClass}`}>
      {cameras.map((cam) => {
        const resolution =
          cam.width && cam.height ? `${cam.width}×${cam.height}` : "video";
        return (
          <div
            key={`${episodeId}:${cam.camera_key}`}
            className="flex min-h-0 flex-col overflow-hidden rounded border border-[#232d3b] bg-[#0c1016]"
          >
            {/* Camera header bar */}
            <div className="flex items-center justify-between border-b border-[#1e2734] bg-[#111720] px-2.5 py-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <Video className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                <span className="truncate font-mono-tech text-xs font-semibold text-slate-100">
                  {cam.camera_key}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2 font-mono-tech text-[10px] text-slate-400">
                <span>{resolution}</span>
                <span className="rounded bg-[#1a2330] px-1.5 py-0.5 text-cyan-300">
                  {formatSegmentRange(cam.from_timestamp, cam.to_timestamp)}
                </span>
              </div>
            </div>

            {/* Synchronized HTML5 video */}
            <div className="relative flex min-h-0 flex-1 items-center justify-center bg-black">
              <video
                ref={(el) => registerVideoRef(cam.camera_key, el)}
                src={getVideoStreamUrl(cam.stream_url)}
                preload="auto"
                playsInline
                muted
                onLoadedMetadata={() => onVideoLoaded(cam.camera_key)}
                className="h-full w-full object-contain"
              />
              <span className="pointer-events-none absolute bottom-1.5 right-2 rounded bg-black/75 px-1.5 py-0.5 font-mono-tech text-[10px] text-slate-200">
                f#{String(currentFrame).padStart(4, "0")}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
