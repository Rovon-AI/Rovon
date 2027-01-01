import {
  ArrowLeftRight,
  LayoutGrid,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  X,
} from "lucide-react";
import {
  memo,
  type PointerEvent as ReactPointerEvent,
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
import { useLocale } from "@/lib/i18n";
import type { PlaybackStore } from "@/lib/playbackStore";
import {
  SPRITE_TILE_HEIGHT,
  SPRITE_TILE_WIDTH,
  type SpritePreviewStore,
} from "@/lib/spritePreviewStore";
import type { CameraTileRole, PipCorner } from "@/lib/videoWorkspaceLayout";
import type { CameraInfo } from "@/types/rovon";

export interface CameraVideoTileProps {
  cameraInfo: CameraInfo;
  streamUrl: string;
  previewFrameUrl: string;
  previewTimestamp: number;
  cacheVersion: number;
  role?: CameraTileRole;
  canManageLayout?: boolean;
  pipCorner?: PipCorner;
  playbackStore: PlaybackStore;
  spritePreviewStore?: SpritePreviewStore;
  onDragStart?: (cameraKey: string, event: ReactPointerEvent<HTMLDivElement>) => void;
  onToggleFocus?: (cameraKey: string) => void;
  onToggleSolo?: (cameraKey: string) => void;
  onSwapPipWithMain?: (cameraKey: string) => void;
  onHidePip?: (cameraKey: string) => void;
  onPipActivate?: (cameraKey: string) => void;
  onPipDragStart?: (cameraKey: string, event: ReactPointerEvent<HTMLDivElement>) => void;
  onPipResizeStart?: (
    cameraKey: string,
    handleCorner: PipCorner,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => void;
  onAspectDetected?: (cameraKey: string, aspectRatio: number) => void;
}

function formatResolution(width: number | null, height: number | null): string {
  if (!width || !height) {
    return "—";
  }
  return `${width}×${height}`;
}

const PIP_RESIZE_HANDLES: ReadonlyArray<{
  corner: PipCorner;
  positionClass: string;
  cursorClass: string;
}> = [
  { corner: "top-left", positionClass: "left-0 top-0", cursorClass: "cursor-nwse-resize" },
  { corner: "top-right", positionClass: "right-0 top-0", cursorClass: "cursor-nesw-resize" },
  { corner: "bottom-left", positionClass: "bottom-0 left-0", cursorClass: "cursor-nesw-resize" },
  { corner: "bottom-right", positionClass: "bottom-0 right-0", cursorClass: "cursor-nwse-resize" },
];

function getInwardHandleCorner(pipCorner: PipCorner | undefined): PipCorner {
  switch (pipCorner) {
    case "bottom-right":
      return "top-left";
    case "bottom-left":
      return "top-right";
    case "top-right":
      return "bottom-left";
    case "top-left":
      return "bottom-right";
    default:
      return "top-left";
  }
}

function CameraVideoTileInner({
  cameraInfo,
  streamUrl,
  previewFrameUrl,
  previewTimestamp,
  cacheVersion,
  role = "split",
  canManageLayout = false,
  pipCorner,
  playbackStore,
  spritePreviewStore,
  onDragStart,
  onToggleFocus,
  onToggleSolo,
  onSwapPipWithMain,
  onHidePip,
  onPipActivate,
  onPipDragStart,
  onPipResizeStart,
  onAspectDetected,
}: CameraVideoTileProps) {
  const { messages } = useLocale();
  const vw = messages.studio.videoWorkspace;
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
  const cameraLabel = cameraInfo.label || cameraInfo.key;
  const isPip = role === "pip";
  const isMain = role === "main";
  const isSolo = role === "solo";
  const inwardCorner = getInwardHandleCorner(pipCorner);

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
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      onAspectDetected?.(
        cameraInfo.key,
        resolveCameraAspectRatio(video.videoWidth, video.videoHeight),
      );
    }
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

  const canDragSplitTile = canManageLayout && role === "split";

  return (
    <div
      data-camera-key={cameraInfo.key}
      data-camera-role={role}
      onPointerDownCapture={
        isPip ? () => onPipActivate?.(cameraInfo.key) : undefined
      }
      onPointerDown={
        canDragSplitTile
          ? (event) => {
              if (event.target instanceof Element && event.target.closest("button")) return;
              onDragStart?.(cameraInfo.key, event);
            }
          : undefined
      }
      className={`group/tile relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden ${
        canDragSplitTile ? "cursor-grab active:cursor-grabbing" : ""
      } ${
        isPip
          ? "rounded-md border border-neutral-600/80 bg-neutral-900 shadow-lg"
          : "border border-zinc-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
      }`}
    >
      {!isPip && (
        <div className="flex h-7 shrink-0 select-none items-center justify-between gap-2 border-b border-zinc-200 bg-white px-2.5 dark:border-neutral-800 dark:bg-neutral-900">
          <div
            title={cameraInfo.key}
            className="flex min-w-0 flex-1 items-center gap-1.5"
          >
            <span className="truncate text-xs font-medium text-zinc-700 dark:text-neutral-200">
              {cameraLabel}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <span className="mr-0.5 font-mono text-[11px] tabular-nums text-zinc-400 dark:text-neutral-500">
              {formatResolution(cameraInfo.width, cameraInfo.height)}
            </span>
            {canManageLayout && !isSolo && (
              <button
                type="button"
                onClick={() => onToggleFocus?.(cameraInfo.key)}
                title={isMain ? vw.returnToSplitTooltip : vw.focusCameraTooltip}
                aria-label={isMain ? vw.returnToSplitTooltip : vw.focusCameraTooltip}
                className={`inline-flex h-5 w-5 items-center justify-center rounded transition-colors ${
                  isMain
                    ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/70 dark:text-blue-300 dark:hover:bg-blue-900/70"
                    : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                }`}
              >
                {isMain ? (
                  <LayoutGrid className="h-3.5 w-3.5" strokeWidth={1.75} />
                ) : (
                  <PictureInPicture2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
              </button>
            )}
            {canManageLayout && (
              <button
                type="button"
                onClick={() => onToggleSolo?.(cameraInfo.key)}
                title={isSolo ? vw.exitSoloTooltip : vw.soloCameraTooltip}
                aria-label={isSolo ? vw.exitSoloTooltip : vw.soloCameraTooltip}
                className={`inline-flex h-5 w-5 items-center justify-center rounded transition-colors ${
                  isSolo
                    ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/70 dark:text-blue-300 dark:hover:bg-blue-900/70"
                    : "text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                }`}
              >
                {isSolo ? (
                  <Minimize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                )}
              </button>
            )}
          </div>
        </div>
      )}

      {/* All three media layers are inset-0 absolute inside this bounded viewport so none can shift tile height or peek behind another. */}
      <div
        onPointerDown={isPip ? (event) => onPipDragStart?.(cameraInfo.key, event) : undefined}
        onDoubleClick={isPip ? () => onSwapPipWithMain?.(cameraInfo.key) : undefined}
        className={`relative min-h-0 w-full flex-1 overflow-hidden bg-neutral-900 ${
          isPip ? "cursor-grab active:cursor-grabbing" : ""
        }`}
      >
        {/* Why preload="metadata": avoids competing multi-camera full-shard downloads at startup so LCP renders first. */}
        {/* Why no crossOrigin on <video>: video frames are never read into <canvas>, and credentialed CORS breaks S3/R2 presigned 302 playback when VITE_API_URL is split-origin. */}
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
          className="absolute inset-0 h-full w-full object-contain"
        />

        {/* Instant still-frame JPEG overlay shown until the MP4 decoder seeks to the active clip frame. */}
        {previewFrameUrl && !isVideoReadyForClip && (
          <img
            ref={imgRef}
            src={previewFrameUrl}
            alt={`${cameraLabel} frame preview`}
            crossOrigin={API_BASE_URL ? "use-credentials" : undefined}
            decoding="async"
            onLoad={() => {
              setLoadedPreviewUrl(previewFrameUrl);
              spritePreviewStore?.hideCameraScrubCanvas(cameraInfo.key);
            }}
            onError={() => setLoadedPreviewUrl("")}
            className={`pointer-events-none absolute inset-0 h-full w-full bg-neutral-900 object-contain transition-opacity duration-150 ${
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
          className="pointer-events-none absolute inset-0 z-10 h-full w-full bg-neutral-900 object-contain opacity-0"
        />

        {isPip && (
          <>
            {/* Hover bar for PiP swap / hide actions */}
            <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-1 bg-neutral-950/75 px-1.5 py-1 opacity-0 transition-opacity duration-150 group-hover/tile:opacity-100 group-focus-within/tile:opacity-100">
              <span className="truncate font-mono text-[10px] font-medium text-neutral-200">
                {cameraLabel}
              </span>
              <div
                className="pointer-events-auto flex shrink-0 items-center gap-0.5"
                onPointerDown={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => onSwapPipWithMain?.(cameraInfo.key)}
                  title={vw.swapWithMainTooltip}
                  aria-label={vw.swapWithMainTooltip}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-neutral-200 hover:bg-neutral-800 hover:text-white"
                >
                  <ArrowLeftRight className="h-3 w-3" strokeWidth={1.75} />
                </button>
                <button
                  type="button"
                  onClick={() => onHidePip?.(cameraInfo.key)}
                  title={vw.hidePipTooltip}
                  aria-label={vw.hidePipTooltip}
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-neutral-300 hover:bg-neutral-800 hover:text-white"
                >
                  <X className="h-3 w-3" strokeWidth={1.75} />
                </button>
              </div>
            </div>

            {/* All 4 corner resize handles */}
            {PIP_RESIZE_HANDLES.map((handle) => (
              <div
                key={handle.corner}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  onPipResizeStart?.(cameraInfo.key, handle.corner, event);
                }}
                onDoubleClick={(event) => event.stopPropagation()}
                className={`absolute z-30 h-3 w-3 ${handle.positionClass} ${handle.cursorClass}`}
              >
                {handle.corner === inwardCorner && (
                  <span className="pointer-events-none absolute inset-0.5 rounded-xs border border-neutral-300/70 opacity-60 transition-opacity group-hover/tile:opacity-100" />
                )}
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

export const CameraVideoTile = memo(CameraVideoTileInner);
CameraVideoTile.displayName = "CameraVideoTile";
