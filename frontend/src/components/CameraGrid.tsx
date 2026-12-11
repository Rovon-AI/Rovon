"use client";

import { Loader2 } from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { API_BASE_URL } from "@/lib/api";
import {
  computeCameraGridLayout,
  computeScrubCanvasSize,
  resolveCameraAspectRatio,
} from "@/lib/cameraLayout";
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
  tileWidth?: number;
  tileHeight?: number;
  playbackStore: PlaybackStore;
  spritePreviewStore?: SpritePreviewStore;
}

const SKELETON_PLACEHOLDER_CAMERAS = [
  { width: 16, height: 9 },
  { width: 16, height: 9 },
] as const;

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function getFallbackGridContainerClass(cameraCount: number): string {
  if (cameraCount <= 1) {
    return "grid w-full max-w-4xl grid-cols-1";
  }
  if (cameraCount === 2) {
    return "grid w-full max-w-6xl grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4";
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

const CameraVideoTile = memo(CameraVideoTileInner);
CameraVideoTile.displayName = "CameraVideoTile";

function CameraGridInner({
  datasetId,
  datasetCameras,
  activeClip,
  isLoadingMetadata,
  isWaitingForSyncBarrier,
  cacheVersion,
  playbackStore,
  spritePreviewStore,
}: CameraGridProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [panelSize, setPanelSize] = useState<{ width: number; height: number } | null>(null);

  useIsomorphicLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) {
      return;
    }
    const updateSize = () => {
      const nextWidth = Math.floor(el.clientWidth);
      const nextHeight = Math.floor(el.clientHeight);
      if (nextWidth <= 0 || nextHeight <= 0) {
        return;
      }
      setPanelSize((prev) =>
        prev && prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight },
      );
    };
    updateSize();

    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, []);

  const activeCamerasForLayout = isLoadingMetadata ? SKELETON_PLACEHOLDER_CAMERAS : datasetCameras;
  const layout = useMemo(
    () =>
      panelSize && activeCamerasForLayout.length > 0
        ? computeCameraGridLayout(panelSize.width, panelSize.height, activeCamerasForLayout)
        : null,
    [activeCamerasForLayout, panelSize],
  );

  const activeByKey = new Map(
    (activeClip?.cameras ?? []).map((cam) => [cam.camera_key, cam]),
  );

  const renderCameraTiles = (tileWidth?: number, tileHeight?: number) =>
    datasetCameras.map((camInfo) => {
      const activeCam = activeByKey.get(camInfo.key);
      const streamUrl = activeCam ? buildVersionedStreamUrl(activeCam.stream_url, cacheVersion) : "";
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
          tileWidth={tileWidth}
          tileHeight={tileHeight}
          playbackStore={playbackStore}
          spritePreviewStore={spritePreviewStore}
        />
      );
    });

  const renderViewportShell = (children: ReactNode, fallbackGridClass: string) => {
    if (!layout) {
      return (
        <div className="flex h-full w-full flex-col items-center overflow-y-auto p-3 [scrollbar-gutter:stable]">
          <div className={`${fallbackGridClass} my-auto`}>{children}</div>
        </div>
      );
    }
    return (
      <div
        className={
          layout.needsScroll
            ? "flex h-full w-full flex-col items-center overflow-y-auto [scrollbar-gutter:stable]"
            : "flex h-full w-full items-center justify-center overflow-hidden"
        }
        style={{ padding: `${layout.padding}px` }}
      >
        <div
          className={layout.needsScroll ? "my-auto grid" : "grid"}
          style={{
            gridTemplateColumns: `repeat(${layout.columns}, ${layout.tileWidth}px)`,
            gap: `${layout.gap}px`,
          }}
        >
          {children}
        </div>
      </div>
    );
  };

  return (
    <div
      ref={panelRef}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-zinc-50 dark:bg-neutral-950"
    >
      {!isLoadingMetadata && isWaitingForSyncBarrier && (
        <div className="absolute right-2.5 top-2.5 z-20 flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200">
          <Loader2 className="h-3 w-3 animate-spin text-blue-600 dark:text-blue-400" />
          <span>Syncing clip...</span>
        </div>
      )}

      {isLoadingMetadata ? (
        renderViewportShell(
          SKELETON_PLACEHOLDER_CAMERAS.map((_, idx) => (
            <div
              key={idx}
              className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
              style={
                layout
                  ? { width: `${layout.tileWidth}px`, height: `${layout.tileHeight}px` }
                  : undefined
              }
            >
              <div className="flex h-7 shrink-0 items-center justify-between border-b border-zinc-100 px-2.5 dark:border-neutral-800">
                <div className="h-3 w-24 animate-pulse rounded bg-zinc-200 dark:bg-neutral-800" />
                <div className="h-3 w-14 animate-pulse rounded bg-zinc-100 dark:bg-neutral-800" />
              </div>
              <div
                className={
                  layout
                    ? "flex min-h-0 flex-1 items-center justify-center bg-zinc-100 dark:bg-neutral-950"
                    : "flex aspect-video items-center justify-center bg-zinc-100 dark:bg-neutral-950"
                }
              >
                <Loader2 className="h-5 w-5 animate-spin text-zinc-400 dark:text-neutral-600" />
              </div>
            </div>
          )),
          getFallbackGridContainerClass(SKELETON_PLACEHOLDER_CAMERAS.length),
        )
      ) : datasetCameras.length === 0 ? (
        <div className="flex h-full w-full items-center justify-center p-4">
          <div className="rounded-lg border border-zinc-200 bg-white px-6 py-4 text-xs text-zinc-500 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
            No camera streams available for this episode
          </div>
        </div>
      ) : (
        renderViewportShell(
          renderCameraTiles(layout?.tileWidth, layout?.tileHeight),
          getFallbackGridContainerClass(datasetCameras.length),
        )
      )}
    </div>
  );
}

export const CameraGrid = memo(CameraGridInner);
CameraGrid.displayName = "CameraGrid";
