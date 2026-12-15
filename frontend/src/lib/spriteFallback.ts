import { type CameraDimensions, computeSpriteContentCrop } from "@/lib/cameraLayout";
import { buildEpisodeFastFrameUrl, FAST_SCRUB_FRAME_MAX_WIDTH } from "@/lib/clipPlayback";
import type { CameraInfo } from "@/types/rovon";

export const SPRITE_BLOCK_SIZE = 100;
export const SPRITE_COLUMNS = 10;
export const SPRITE_TILE_WIDTH = 240;
export const SPRITE_TILE_HEIGHT = 135;

const FALLBACK_SCRUB_MIN_INTERVAL_MS = 100;
const MAX_CONCURRENT_FALLBACK_FETCHES = 2;
const SPRITE_BG_COLOR = "#0f172a";

interface PendingFallbackTarget {
  datasetId: string;
  cameras: CameraInfo[];
  episodeId: string;
  cacheVersion: number;
}

export function drawSpriteSlotOnCanvas(
  canvas: HTMLCanvasElement,
  meta: CameraDimensions | undefined,
  img: HTMLImageElement,
  slotIndex: number,
): boolean {
  const col = slotIndex % SPRITE_COLUMNS;
  const row = Math.floor(slotIndex / SPRITE_COLUMNS);
  const sx = col * SPRITE_TILE_WIDTH;
  const sy = row * SPRITE_TILE_HEIGHT;
  if (sx + SPRITE_TILE_WIDTH > img.naturalWidth || sy + SPRITE_TILE_HEIGHT > img.naturalHeight) {
    return false;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return false;
  }
  const crop = computeSpriteContentCrop(
    meta?.width,
    meta?.height,
    SPRITE_TILE_WIDTH,
    SPRITE_TILE_HEIGHT,
  );
  ctx.drawImage(
    img,
    sx + crop.offsetX,
    sy + crop.offsetY,
    crop.width,
    crop.height,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  canvas.style.opacity = "1";
  return true;
}

export function drawSourceLetterboxedOnCanvas(
  canvas: HTMLCanvasElement,
  source: CanvasImageSource,
  srcWidth: number,
  srcHeight: number,
): void {
  if (srcWidth <= 0 || srcHeight <= 0) {
    return;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return;
  }
  ctx.fillStyle = SPRITE_BG_COLOR;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const scale = Math.min(canvas.width / srcWidth, canvas.height / srcHeight);
  const drawW = Math.round(srcWidth * scale);
  const drawH = Math.round(srcHeight * scale);
  const offsetX = Math.floor((canvas.width - drawW) / 2);
  const offsetY = Math.floor((canvas.height - drawH) / 2);
  ctx.drawImage(source, offsetX, offsetY, drawW, drawH);
  canvas.style.opacity = "1";
}

export class FallbackScrubController {
  private readonly canvases: Map<string, HTMLCanvasElement>;
  private readonly getLifecycleEpoch: () => number;
  private readonly getScrubSessionId: () => number;
  private readonly isScrubbingActive: () => boolean;

  private fallbackRequestSeq = 0;
  private lastPaintedFallbackSeq = 0;
  private pendingFallback: PendingFallbackTarget | null = null;
  private fallbackAbortController: AbortController | null = null;
  private fallbackInflightRunning = false;
  private lastFallbackDispatchMs = 0;
  private fallbackThrottleTimer: number | null = null;

  constructor(params: {
    canvases: Map<string, HTMLCanvasElement>;
    getLifecycleEpoch: () => number;
    getScrubSessionId: () => number;
    isScrubbingActive: () => boolean;
  }) {
    this.canvases = params.canvases;
    this.getLifecycleEpoch = params.getLifecycleEpoch;
    this.getScrubSessionId = params.getScrubSessionId;
    this.isScrubbingActive = params.isScrubbingActive;
  }

  clearPending(): void {
    this.pendingFallback = null;
  }

  stopAndAbort(): void {
    this.pendingFallback = null;
    if (this.fallbackThrottleTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.fallbackThrottleTimer);
      this.fallbackThrottleTimer = null;
    }
    this.fallbackAbortController?.abort();
    this.fallbackAbortController = null;
  }

  reset(): void {
    this.fallbackInflightRunning = false;
    this.stopAndAbort();
  }

  schedule(
    datasetId: string,
    cameras: CameraInfo[],
    episodeId: string,
    cacheVersion: number,
  ): void {
    this.pendingFallback = { datasetId, cameras, episodeId, cacheVersion };
    if (
      this.fallbackInflightRunning ||
      this.fallbackThrottleTimer !== null ||
      typeof window === "undefined"
    ) {
      return;
    }

    const now = performance.now();
    const waitMs = Math.max(0, FALLBACK_SCRUB_MIN_INTERVAL_MS - (now - this.lastFallbackDispatchMs));
    if (waitMs === 0) {
      void this.runCycle();
      return;
    }
    this.fallbackThrottleTimer = window.setTimeout(() => {
      this.fallbackThrottleTimer = null;
      void this.runCycle();
    }, waitMs);
  }

  private async runCycle(): Promise<void> {
    if (this.fallbackInflightRunning || !this.isScrubbingActive()) {
      return;
    }
    const target = this.pendingFallback;
    this.pendingFallback = null;
    if (!target || target.cameras.length === 0) {
      return;
    }

    const epoch = this.getLifecycleEpoch();
    const sessionId = this.getScrubSessionId();
    const reqSeq = ++this.fallbackRequestSeq;
    this.fallbackInflightRunning = true;
    this.lastFallbackDispatchMs = performance.now();
    const controller = new AbortController();
    this.fallbackAbortController = controller;

    try {
      let cursor = 0;
      const workerCount = Math.min(MAX_CONCURRENT_FALLBACK_FETCHES, target.cameras.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < target.cameras.length) {
            if (controller.signal.aborted || this.getLifecycleEpoch() !== epoch) {
              return;
            }
            const cam = target.cameras[cursor];
            cursor += 1;
            const url = buildEpisodeFastFrameUrl(
              target.episodeId,
              cam.key,
              target.cacheVersion,
              FAST_SCRUB_FRAME_MAX_WIDTH,
            );
            const response = await fetch(url, {
              signal: controller.signal,
              credentials: "include",
            });
            if (!response.ok) {
              continue;
            }
            const blob = await response.blob();
            if (controller.signal.aborted || this.getLifecycleEpoch() !== epoch) {
              return;
            }
            // Paint the latest in-flight fallback frame even if arrow navigation already moved on.
            if (typeof createImageBitmap === "function") {
              const bitmap = await createImageBitmap(blob);
              try {
                if (
                  this.getLifecycleEpoch() === epoch &&
                  this.getScrubSessionId() === sessionId &&
                  reqSeq >= this.lastPaintedFallbackSeq
                ) {
                  this.lastPaintedFallbackSeq = reqSeq;
                  const canvas = this.canvases.get(cam.key);
                  if (canvas) {
                    drawSourceLetterboxedOnCanvas(canvas, bitmap, bitmap.width, bitmap.height);
                  }
                }
              } finally {
                bitmap.close();
              }
              continue;
            }

            await this.drawBlobViaImage(cam.key, blob, epoch, sessionId, reqSeq);
          }
        }),
      );
    } catch {
      // Ignore abort / network cancellation during rapid scrubbing.
    } finally {
      if (this.getLifecycleEpoch() === epoch) {
        if (this.fallbackAbortController === controller) {
          this.fallbackAbortController = null;
        }
        this.fallbackInflightRunning = false;
        this.flushPending();
      }
    }
  }

  private flushPending(): void {
    const next = this.pendingFallback;
    if (next !== null && this.isScrubbingActive()) {
      this.schedule(next.datasetId, next.cameras, next.episodeId, next.cacheVersion);
    }
  }

  private async drawBlobViaImage(
    cameraKey: string,
    blob: Blob,
    epoch: number,
    sessionId: number,
    reqSeq: number,
  ): Promise<void> {
    if (typeof window === "undefined") {
      return;
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement | null>((resolve) => {
        const image = new window.Image();
        image.onload = () => resolve(image);
        image.onerror = () => resolve(null);
        image.src = objectUrl;
      });
      if (
        img &&
        this.getLifecycleEpoch() === epoch &&
        this.getScrubSessionId() === sessionId &&
        reqSeq >= this.lastPaintedFallbackSeq
      ) {
        this.lastPaintedFallbackSeq = reqSeq;
        const canvas = this.canvases.get(cameraKey);
        if (canvas) {
          drawSourceLetterboxedOnCanvas(canvas, img, img.naturalWidth, img.naturalHeight);
        }
      }
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }
}
