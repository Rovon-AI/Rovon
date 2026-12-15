import { Loader2 } from "lucide-react";
import {
  memo,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CameraVideoTile } from "@/components/studio/CameraVideoTile";
import { computeCameraGridLayout } from "@/lib/cameraLayout";
import { buildPreviewFrameUrl, buildVersionedStreamUrl } from "@/lib/clipPlayback";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { SpritePreviewStore } from "@/lib/spritePreviewStore";
import type { CameraInfo, ResolvedClip } from "@/types/rovon";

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
