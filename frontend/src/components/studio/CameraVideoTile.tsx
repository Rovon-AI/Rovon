import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { API_BASE_URL } from "@/lib/api";
import {
  computeScrubCanvasSize,
  resolveCameraAspectRatio,
} from "@/lib/cameraLayout";
import {
  applyAutoplayVideoAttributes,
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
import type { CameraInfo } from "@/types/rovon";

export interface CameraVideoTileProps {
  cameraInfo: CameraInfo;
  streamUrl: string;
  previewFrameUrl: string;
  previewTimestamp: number;
  cacheVersion: number;
  tileWidth?: number;
  tileHeight?: number;
  playbackStore: PlaybackStore;
  spritePreviewStore?: SpritePreviewStore;
}

function formatResolution(width: number | null, height: number | null): string {
  if (!width || !height) {
    return "—";
  }
  return `${width}×${height}`;
}

function CameraVideoTileInner({
  cameraInfo,
  streamUrl,
  previewFrameUrl,
  previewTimestamp,
  cacheVersion,
  tileWidth,
  tileHeight,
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

  const canvasSize = useMemo(
    () =>
      computeScrubCanvasSize(
        cameraInfo.width,
        cameraInfo.height,
        SPRITE_TILE_WIDTH,
        SPRITE_TILE_HEIGHT,
      ),
    [cameraInfo.width, cameraInfo.height],
  );
  const cameraAspectRatio = resolveCameraAspectRatio(cameraInfo.width, cameraInfo.height);
  const hasExplicitTileSize =
    typeof tileWidth === "number" &&
    typeof tileHeight === "number" &&
    tileWidth > 0 &&
    tileHeight > 0;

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
      spritePreviewStore?.hideCameraScrubCanvas(cameraInfo.key);
    }
  }, [cameraInfo.key, previewFrameUrl, spritePreviewStore]);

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
    spritePreviewStore.registerCanvas(cameraInfo.key, canvas, {
      width: cameraInfo.width,
      height: cameraInfo.height,
    });
    return () => {
      spritePreviewStore.unregisterCanvas(cameraInfo.key, canvas);
    };
  }, [cameraInfo.key, cameraInfo.width, cameraInfo.height, spritePreviewStore]);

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
  }, [cameraInfo.key, streamUrl, cacheVersion, playbackStore, spritePreviewStore]);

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
    <div
      className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
      style={hasExplicitTileSize ? { width: `${tileWidth}px`, height: `${tileHeight}px` } : undefined}
    >
      <div className="flex h-7 shrink-0 items-center justify-between border-b border-zinc-200 bg-white px-2.5 dark:border-neutral-800 dark:bg-neutral-900">
        <span
          title={cameraInfo.key}
          className="truncate text-xs font-medium text-zinc-700 dark:text-neutral-200"
        >
          {cameraInfo.label || cameraInfo.key}
        </span>
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-400 dark:text-neutral-500">
          {formatResolution(cameraInfo.width, cameraInfo.height)}
        </span>
      </div>

      {/* All three media layers are inset-0 absolute inside this bounded viewport so none can shift tile height or peek behind another. */}
      <div
        className="relative min-h-0 w-full flex-1 overflow-hidden bg-slate-900"
        style={hasExplicitTileSize ? undefined : { aspectRatio: String(cameraAspectRatio) }}
      >
        {/* Why preload="metadata": avoids competing multi-camera full-shard downloads at startup so LCP renders first. */}
        <video
          ref={videoRef}
          crossOrigin={API_BASE_URL ? "use-credentials" : undefined}
          preload="metadata"
          playsInline
          muted
          onLoadedMetadata={handleLoadedMetadata}
          onLoadedData={notifyReady}
          onCanPlay={notifyReady}
          onPlaying={notifyReady}
          onSeeked={handleSeeked}
          className="absolute inset-0 h-full w-full object-contain"
        />

        {/* Instant still-frame JPEG overlay shown until the MP4 decoder seeks to the active clip frame. */}
        {previewFrameUrl && !isVideoReadyForClip && (
          <img
            ref={imgRef}
            src={previewFrameUrl}
            alt={`${cameraInfo.label || cameraInfo.key} frame preview`}
            crossOrigin={API_BASE_URL ? "use-credentials" : undefined}
            decoding="async"
            onLoad={() => {
              setLoadedPreviewUrl(previewFrameUrl);
              spritePreviewStore?.hideCameraScrubCanvas(cameraInfo.key);
            }}
            onError={() => setLoadedPreviewUrl("")}
            className={`pointer-events-none absolute inset-0 h-full w-full bg-slate-900 object-contain transition-opacity duration-150 ${
              loadedPreviewUrl === previewFrameUrl ? "opacity-100" : "opacity-0"
            }`}
          />
        )}

        {/* Zero-rerender direct canvas controlled by SpritePreviewStore during fast arrow-key scrubbing. */}
        <canvas
          ref={scrubCanvasRef}
          width={canvasSize.width}
          height={canvasSize.height}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10 h-full w-full bg-slate-900 object-contain opacity-0"
        />
      </div>
    </div>
  );
}

export const CameraVideoTile = memo(CameraVideoTileInner);
CameraVideoTile.displayName = "CameraVideoTile";
