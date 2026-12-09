"use client";

import { Loader2 } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  applyAutoplayVideoAttributes,
  buildPreviewFrameUrl,
  buildVersionedStreamUrl,
  SEEK_SYNC_TOLERANCE_S,
  VIDEO_READY_STATE_CURRENT_DATA,
  VIDEO_READY_STATE_METADATA,
} from "@/lib/clipPlayback";
import type { PlaybackStore } from "@/lib/playbackStore";
import {
  SPRITE_TILE_HEIGHT,
  SPRITE_TILE_WIDTH,
  type SpritePreviewStore,
} from "@/lib/spritePreviewStore";
import type { CameraInfo, ResolvedClip } from "@/types/ticklab";

interface CameraGridProps {
  datasetId: string;
  datasetCameras: CameraInfo[];
  activeClip: ResolvedClip | null;
  isLoadingMetadata: boolean;
  isWaitingForSyncBarrier: boolean;
  cacheVersion: number;
  playbackStore: PlaybackStore;
  spritePreviewStore?: SpritePreviewStore;
}

interface CameraVideoTileProps {
  cameraInfo: CameraInfo;
  streamUrl: string;
  previewFrameUrl: string;
  previewTimestamp: number;
  cacheVersion: number;
  playbackStore: PlaybackStore;
  spritePreviewStore?: SpritePreviewStore;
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

const CameraVideoTile = memo(function CameraVideoTile({
  cameraInfo,
  streamUrl,
  previewFrameUrl,
  previewTimestamp,
  cacheVersion,
  playbackStore,
  spritePreviewStore,
}: CameraVideoTileProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const scrubCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pendingSeekTimeRef = useRef<number | null>(null);
  const currentStreamUrlRef = useRef<string>(streamUrl);
  currentStreamUrlRef.current = streamUrl;
  const previewTimestampRef = useRef<number>(previewTimestamp);
  previewTimestampRef.current = previewTimestamp;

  const [isVideoReadyForClip, setIsVideoReadyForClip] = useState<boolean>(false);
  const [loadedPreviewUrl, setLoadedPreviewUrl] = useState<string>("");

  const requestCoalescedSeek = useCallback((targetTime: number) => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    if (video.readyState < VIDEO_READY_STATE_METADATA || video.seeking) {
      // Coalesce rapid seeks so intermediate targets are skipped until seeked fires.
      pendingSeekTimeRef.current = targetTime;
      return;
    }
    if (Math.abs(video.currentTime - targetTime) <= SEEK_SYNC_TOLERANCE_S) {
      pendingSeekTimeRef.current = null;
      return;
    }
    pendingSeekTimeRef.current = null;
    video.currentTime = targetTime;
  }, []);

  useEffect(() => {
    if (!streamUrl) {
      setIsVideoReadyForClip(false);
      return;
    }
    const video = videoRef.current;
    if (
      video &&
      video.getAttribute("src") === streamUrl &&
      video.readyState >= VIDEO_READY_STATE_CURRENT_DATA &&
      !video.seeking &&
      pendingSeekTimeRef.current === null &&
      Math.abs(video.currentTime - previewTimestampRef.current) <= SEEK_SYNC_TOLERANCE_S
    ) {
      setIsVideoReadyForClip(true);
      spritePreviewStore?.hideCameraScrubCanvas(cameraInfo.key);
      return;
    }
    setIsVideoReadyForClip(false);
  }, [cameraInfo.key, streamUrl, previewFrameUrl, spritePreviewStore]);

  useEffect(() => {
    if (!previewFrameUrl) {
      setLoadedPreviewUrl("");
      return;
    }
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      setLoadedPreviewUrl(previewFrameUrl);
    }
  }, [previewFrameUrl]);

  // Register this fixed per-camera <video> element once for the lifetime of the dataset.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    playbackStore.registerVideo(cameraInfo.key, {
      video,
      requestSeek: requestCoalescedSeek,
      hasPendingSeek: () => pendingSeekTimeRef.current !== null,
      clearPendingSeek: () => {
        pendingSeekTimeRef.current = null;
      },
    });
    return () => {
      pendingSeekTimeRef.current = null;
      playbackStore.unregisterVideo(cameraInfo.key, video);
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [cameraInfo.key, playbackStore, requestCoalescedSeek]);

  useEffect(() => {
    const canvas = scrubCanvasRef.current;
    if (!canvas || !spritePreviewStore) {
      return;
    }
    spritePreviewStore.registerCanvas(cameraInfo.key, canvas);
    return () => {
      spritePreviewStore.unregisterCanvas(cameraInfo.key, canvas);
    };
  }, [cameraInfo.key, spritePreviewStore]);

  // Only swap video.src and reload when crossing to a different physical MP4 shard;
  // episodes inside the same shard reuse the live decoder via coalesced currentTime seeks.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    if (!streamUrl) {
      pendingSeekTimeRef.current = null;
      spritePreviewStore?.hideCameraScrubCanvas(cameraInfo.key);
      if (video.hasAttribute("src")) {
        video.pause();
        video.removeAttribute("src");
        video.load();
      }
      return;
    }

    if (video.getAttribute("src") !== streamUrl) {
      pendingSeekTimeRef.current = null;
      video.setAttribute("src", streamUrl);
      video.load();
      return;
    }

    if (video.readyState >= VIDEO_READY_STATE_CURRENT_DATA) {
      playbackStore.handleCameraReady(cameraInfo.key, streamUrl);
    }
  }, [cameraInfo.key, streamUrl, cacheVersion, playbackStore]);

  const handleLoadedMetadata = () => {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    applyAutoplayVideoAttributes(video);
    const queued =
      pendingSeekTimeRef.current ?? playbackStore.getExpectedTimeForCamera(cameraInfo.key);
    pendingSeekTimeRef.current = null;
    if (queued !== null && Math.abs(video.currentTime - queued) > SEEK_SYNC_TOLERANCE_S) {
      video.currentTime = queued;
    }
  };

  const notifyReady = () => {
    const url = currentStreamUrlRef.current;
    const video = videoRef.current;
    if (url) {
      playbackStore.handleCameraReady(cameraInfo.key, url);
    }
    if (
      video &&
      url &&
      video.getAttribute("src") === url &&
      video.readyState >= VIDEO_READY_STATE_CURRENT_DATA &&
      !video.seeking &&
      pendingSeekTimeRef.current === null &&
      (!video.paused || Math.abs(video.currentTime - previewTimestampRef.current) <= 0.15)
    ) {
      setIsVideoReadyForClip(true);
      spritePreviewStore?.hideCameraScrubCanvas(cameraInfo.key);
    }
  };

  const handleSeeked = () => {
    const video = videoRef.current;
    const queued = pendingSeekTimeRef.current;
    if (video && queued !== null) {
      pendingSeekTimeRef.current = null;
      if (Math.abs(video.currentTime - queued) > SEEK_SYNC_TOLERANCE_S) {
        video.currentTime = queued;
        return;
      }
    }
    notifyReady();
  };

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="flex h-8 items-center justify-between border-b border-slate-100 bg-white px-3">
        <span
          title={cameraInfo.key}
          className="truncate text-xs font-medium text-slate-700"
        >
          {cameraInfo.label || cameraInfo.key}
        </span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-slate-400">
          {formatResolution(cameraInfo.width, cameraInfo.height)}
        </span>
      </div>

      <div className="relative flex aspect-video items-center justify-center bg-slate-900">
        {/* Why preload="metadata": avoids competing multi-camera full-shard downloads at startup so LCP renders first. */}
        <video
          ref={videoRef}
          preload="metadata"
          playsInline
          muted
          onLoadedMetadata={handleLoadedMetadata}
          onLoadedData={notifyReady}
          onCanPlay={notifyReady}
          onPlaying={notifyReady}
          onSeeked={handleSeeked}
          className="h-full w-full object-contain"
        />

        {/* Instant still-frame JPEG overlay shown until the MP4 decoder seeks to the active clip frame. */}
        {previewFrameUrl && !isVideoReadyForClip && (
          <img
            ref={imgRef}
            src={previewFrameUrl}
            alt={`${cameraInfo.label || cameraInfo.key} frame preview`}
            decoding="async"
            onLoad={() => setLoadedPreviewUrl(previewFrameUrl)}
            onError={() => setLoadedPreviewUrl("")}
            className={`pointer-events-none absolute inset-0 h-full w-full object-contain transition-opacity duration-150 ${
              loadedPreviewUrl === previewFrameUrl ? "opacity-100" : "opacity-0"
            }`}
          />
        )}

        {/* Zero-rerender direct canvas controlled by SpritePreviewStore during fast arrow-key scrubbing. */}
        <canvas
          ref={scrubCanvasRef}
          width={SPRITE_TILE_WIDTH}
          height={SPRITE_TILE_HEIGHT}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10 h-full w-full object-contain opacity-0"
        />
      </div>
    </div>
  );
});

export const CameraGrid = memo(function CameraGrid({
  datasetId,
  datasetCameras,
  activeClip,
  isLoadingMetadata,
  isWaitingForSyncBarrier,
  cacheVersion,
  playbackStore,
  spritePreviewStore,
}: CameraGridProps) {
  if (isLoadingMetadata) {
    return (
      <div className="flex flex-1 min-h-0 flex-col items-center overflow-y-auto bg-slate-50 p-2.5 [scrollbar-gutter:stable] sm:p-4 lg:p-6">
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

  if (datasetCameras.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center bg-slate-50 p-4 sm:p-6">
        <div className="rounded-lg border border-slate-200 bg-white px-6 py-4 text-xs text-slate-500">
          No camera streams available for this episode
        </div>
      </div>
    );
  }

  const activeByKey = new Map(
    (activeClip?.cameras ?? []).map((cam) => [cam.camera_key, cam]),
  );

  return (
    <div className="relative flex flex-1 min-h-0 flex-col items-center overflow-y-auto bg-slate-50 p-2.5 [scrollbar-gutter:stable] sm:p-4 lg:p-6">
      {isWaitingForSyncBarrier && (
        <div className="absolute right-3 top-3 z-10 flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/95 px-3 py-1 text-xs font-medium text-slate-700 shadow-sm sm:right-4 sm:top-4">
          <Loader2 className="h-3 w-3 animate-spin text-blue-600" />
          <span>Syncing clip...</span>
        </div>
      )}

      <div className={`${getGridContainerClass(datasetCameras.length)} my-auto`}>
        {datasetCameras.map((camInfo) => {
          const activeCam = activeByKey.get(camInfo.key);
          const streamUrl = activeCam
            ? buildVersionedStreamUrl(activeCam.stream_url, cacheVersion)
            : "";
          const previewTimestamp = activeCam ? activeCam.from_timestamp : 0;
          const previewFrameUrl = activeCam
            ? buildPreviewFrameUrl(activeCam.stream_url, previewTimestamp, cacheVersion)
            : "";
          return (
            <CameraVideoTile
              key={`${datasetId}:${camInfo.key}`}
              cameraInfo={camInfo}
              streamUrl={streamUrl}
              previewFrameUrl={previewFrameUrl}
              previewTimestamp={previewTimestamp}
              cacheVersion={cacheVersion}
              playbackStore={playbackStore}
              spritePreviewStore={spritePreviewStore}
            />
          );
        })}
      </div>
    </div>
  );
});
