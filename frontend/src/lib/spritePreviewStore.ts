"use client";

import { API_BASE_URL } from "@/lib/api";
import { type CameraDimensions, computeSpriteContentCrop } from "@/lib/cameraLayout";
import {
  buildEpisodeFastFrameUrl,
  buildSpriteSheetUrl,
  FAST_SCRUB_FRAME_MAX_WIDTH,
} from "@/lib/clipPlayback";
import { LruCache } from "@/lib/lruCache";
import type { CameraInfo, EpisodeSummary } from "@/types/ticklab";

export const SPRITE_BLOCK_SIZE = 100;
export const SPRITE_COLUMNS = 10;
export const SPRITE_TILE_WIDTH = 240;
export const SPRITE_TILE_HEIGHT = 135;

const SPRITE_IMAGE_CACHE_CAPACITY = 16;
const FALLBACK_SCRUB_MIN_INTERVAL_MS = 100;
const FAILED_SPRITE_RETRY_COOLDOWN_MS = 10_000;
// Why 1: preserves HTTP/1.1 connection headroom alongside SSE events, fallback frames, and <video> seeks.
const MAX_CONCURRENT_SPRITE_WARMS = 1;
const MAX_CONCURRENT_FALLBACK_FETCHES = 2;
const SPRITE_BG_COLOR = "#0f172a";

interface PendingFallbackTarget {
  datasetId: string;
  cameras: CameraInfo[];
  episodeId: string;
  cacheVersion: number;
}

interface SpriteWarmTask {
  datasetId: string;
  cameraKey: string;
  blockIndex: number;
  cacheVersion: number;
  url: string;
}

/**
 * Direct-canvas sprite & fast-keyframe preview engine for 60fps arrow-key scrubbing.
 *
 * Why outside React: updating registered `<canvas>` elements directly avoids triggering
 * React reconciler renders or `<video>` seeks during 30Hz OS arrow-key repeats.
 */
export class SpritePreviewStore {
  private readonly canvases = new Map<string, HTMLCanvasElement>();
  private readonly cameraMeta = new Map<string, CameraDimensions>();
  private readonly spriteCache = new LruCache<string, HTMLImageElement>(
    SPRITE_IMAGE_CACHE_CAPACITY,
  );
  private readonly inflightSprites = new Map<string, Promise<HTMLImageElement | null>>();
  private readonly failedSpritesUntil = new Map<string, number>();
  private readonly highPriorityWarmQueue: SpriteWarmTask[] = [];
  private readonly lowPriorityWarmQueue: SpriteWarmTask[] = [];
  private readonly queuedWarmUrls = new Set<string>();

  // Monotonic lifecycle epoch keeps StrictMode mount -> cleanup -> remount cycles safe on reused instances.
  private lifecycleEpoch = 0;
  private activeWarmCount = 0;
  private scrubSessionId = 0;
  private scrubbingActive = false;
  private activeTargetBlockIndex: number | null = null;
  private activeTargetSlot: number | null = null;
  private fallbackRequestSeq = 0;
  private lastPaintedFallbackSeq = 0;
  private pendingFallback: PendingFallbackTarget | null = null;
  private fallbackAbortController: AbortController | null = null;
  private fallbackInflightRunning = false;
  private lastFallbackDispatchMs = 0;
  private fallbackThrottleTimer: number | null = null;

  registerCanvas = (
    cameraKey: string,
    canvas: HTMLCanvasElement,
    meta?: CameraDimensions,
  ): void => {
    this.canvases.set(cameraKey, canvas);
    if (meta) {
      this.cameraMeta.set(cameraKey, meta);
    }
  };

  unregisterCanvas = (cameraKey: string, canvas: HTMLCanvasElement): void => {
    if (this.canvases.get(cameraKey) === canvas) {
      this.canvases.delete(cameraKey);
      this.cameraMeta.delete(cameraKey);
    }
  };

  hideCameraScrubCanvas = (cameraKey: string): void => {
    // Do not let stray <video> seek/canplay events hide active scrub frames mid-keyhold.
    if (this.scrubbingActive) {
      return;
    }
    const canvas = this.canvases.get(cameraKey);
    if (canvas) {
      canvas.style.opacity = "0";
    }
  };

  endScrubbing = (): void => {
    this.scrubbingActive = false;
    this.pendingFallback = null;
    if (this.fallbackThrottleTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.fallbackThrottleTimer);
      this.fallbackThrottleTimer = null;
    }
    this.fallbackAbortController?.abort();
    this.fallbackAbortController = null;
    this.drainWarmQueue();
  };

  clearAllScrubPreviews = (): void => {
    this.scrubSessionId += 1;
    this.activeTargetBlockIndex = null;
    this.activeTargetSlot = null;
    this.endScrubbing();
    this.canvases.forEach((canvas) => {
      canvas.style.opacity = "0";
    });
  };

  reset(): void {
    this.lifecycleEpoch += 1;
    this.highPriorityWarmQueue.length = 0;
    this.lowPriorityWarmQueue.length = 0;
    this.queuedWarmUrls.clear();
    this.activeWarmCount = 0;
    this.fallbackInflightRunning = false;
    this.clearAllScrubPreviews();
    this.spriteCache.clear();
    this.inflightSprites.clear();
    this.failedSpritesUntil.clear();
    this.canvases.clear();
    this.cameraMeta.clear();
  }

  destroy(): void {
    this.reset();
  }

  warmBlocksForEpisodes(
    datasetId: string,
    cameras: CameraInfo[],
    episodes: EpisodeSummary[],
    cacheVersion: number,
    maxBlocks = 2,
  ): void {
    if (!datasetId || cameras.length === 0 || episodes.length === 0) {
      return;
    }
    const blockIndices: number[] = [];
    const seen = new Set<number>();
    for (const ep of episodes) {
      const srcIdx = ep.preview_source_episode_index;
      if (typeof srcIdx !== "number" || srcIdx < 0) {
        continue;
      }
      const blockIdx = Math.floor(srcIdx / SPRITE_BLOCK_SIZE);
      if (!seen.has(blockIdx)) {
        seen.add(blockIdx);
        blockIndices.push(blockIdx);
        if (blockIndices.length >= maxBlocks) {
          break;
        }
      }
    }
    for (const blockIndex of blockIndices) {
      for (const cam of cameras) {
        this.enqueueSpriteWarm(
          {
            datasetId,
            cameraKey: cam.key,
            blockIndex,
            cacheVersion,
            url: buildSpriteSheetUrl(datasetId, cam.key, blockIndex, cacheVersion),
          },
          "low",
        );
      }
    }
  }

  showScrubPreview(
    datasetId: string,
    cameras: CameraInfo[],
    summary: EpisodeSummary,
    cacheVersion: number,
  ): void {
    if (!datasetId || cameras.length === 0) {
      return;
    }
    this.scrubbingActive = true;

    const srcIdx = summary.preview_source_episode_index;
    const canUseSprite =
      typeof srcIdx === "number" && srcIdx >= 0 && (summary.preview_start_frame ?? 0) === 0;

    if (canUseSprite) {
      const blockIndex = Math.floor(srcIdx / SPRITE_BLOCK_SIZE);
      const slot = srcIdx % SPRITE_BLOCK_SIZE;
      this.activeTargetBlockIndex = blockIndex;
      this.activeTargetSlot = slot;

      const missingCameras: CameraInfo[] = [];
      for (const cam of cameras) {
        const url = buildSpriteSheetUrl(datasetId, cam.key, blockIndex, cacheVersion);
        const cached = this.spriteCache.get(url);
        if (cached && this.drawSpriteSlot(cam.key, cached, slot)) {
          continue;
        }
        missingCameras.push(cam);
        this.enqueueSpriteWarm(
          {
            datasetId,
            cameraKey: cam.key,
            blockIndex,
            cacheVersion,
            url,
          },
          "high",
        );
      }

      // Only pre-warm the next block once the active block is already cached so we avoid competing for connections.
      if (missingCameras.length === 0 && slot >= SPRITE_BLOCK_SIZE - 25) {
        const nextBlock = blockIndex + 1;
        for (const cam of cameras) {
          this.enqueueSpriteWarm(
            {
              datasetId,
              cameraKey: cam.key,
              blockIndex: nextBlock,
              cacheVersion,
              url: buildSpriteSheetUrl(datasetId, cam.key, nextBlock, cacheVersion),
            },
            "low",
          );
        }
      }

      if (missingCameras.length === 0) {
        this.pendingFallback = null;
        return;
      }
      this.scheduleFallback(datasetId, missingCameras, summary.id, cacheVersion);
      return;
    }

    this.activeTargetBlockIndex = null;
    this.activeTargetSlot = null;
    this.scheduleFallback(datasetId, cameras, summary.id, cacheVersion);
  }

  private enqueueSpriteWarm(task: SpriteWarmTask, priority: "high" | "low"): void {
    if (typeof window === "undefined") {
      return;
    }
    if (this.spriteCache.get(task.url) || this.inflightSprites.has(task.url)) {
      return;
    }
    const retryAfter = this.failedSpritesUntil.get(task.url);
    if (retryAfter !== undefined) {
      if (performance.now() < retryAfter) {
        return;
      }
      this.failedSpritesUntil.delete(task.url);
    }

    if (this.queuedWarmUrls.has(task.url)) {
      if (priority === "high") {
        const lowIdx = this.lowPriorityWarmQueue.findIndex((item) => item.url === task.url);
        if (lowIdx >= 0) {
          const [promoted] = this.lowPriorityWarmQueue.splice(lowIdx, 1);
          this.highPriorityWarmQueue.push(promoted);
          this.drainWarmQueue();
        }
      }
      return;
    }

    this.queuedWarmUrls.add(task.url);
    if (priority === "high") {
      this.highPriorityWarmQueue.push(task);
    } else {
      this.lowPriorityWarmQueue.push(task);
    }
    this.drainWarmQueue();
  }

  private drainWarmQueue(): void {
    if (typeof window === "undefined") {
      return;
    }
    while (this.activeWarmCount < MAX_CONCURRENT_SPRITE_WARMS) {
      const nextTask =
        this.highPriorityWarmQueue.shift() ??
        (!this.scrubbingActive ? this.lowPriorityWarmQueue.shift() : undefined);
      if (!nextTask) {
        break;
      }
      this.queuedWarmUrls.delete(nextTask.url);
      if (this.spriteCache.get(nextTask.url) || this.inflightSprites.has(nextTask.url)) {
        continue;
      }

      this.activeWarmCount += 1;
      const epoch = this.lifecycleEpoch;
      void this.loadSpriteTask(nextTask, epoch).finally(() => {
        if (this.lifecycleEpoch !== epoch) {
          return;
        }
        this.activeWarmCount = Math.max(0, this.activeWarmCount - 1);
        this.drainWarmQueue();
      });
    }
  }

  private async loadSpriteTask(task: SpriteWarmTask, epoch: number): Promise<void> {
    const img = await this.ensureSpriteLoaded(
      task.datasetId,
      task.cameraKey,
      task.blockIndex,
      task.cacheVersion,
      epoch,
    );
    if (
      this.lifecycleEpoch === epoch &&
      img &&
      this.scrubbingActive &&
      this.activeTargetBlockIndex === task.blockIndex &&
      this.activeTargetSlot !== null
    ) {
      this.drawSpriteSlot(task.cameraKey, img, this.activeTargetSlot);
    }
  }

  private ensureSpriteLoaded(
    datasetId: string,
    cameraKey: string,
    blockIndex: number,
    cacheVersion: number,
    epoch: number,
  ): Promise<HTMLImageElement | null> {
    if (typeof window === "undefined") {
      return Promise.resolve(null);
    }
    const url = buildSpriteSheetUrl(datasetId, cameraKey, blockIndex, cacheVersion);
    const cached = this.spriteCache.get(url);
    if (cached) {
      return Promise.resolve(cached);
    }
    const retryAfter = this.failedSpritesUntil.get(url);
    if (retryAfter !== undefined) {
      if (performance.now() < retryAfter) {
        return Promise.resolve(null);
      }
      this.failedSpritesUntil.delete(url);
    }
    const inflight = this.inflightSprites.get(url);
    if (inflight) {
      return inflight;
    }

    const promise = new Promise<HTMLImageElement | null>((resolve) => {
      const img = new window.Image();
      if (API_BASE_URL) {
        img.crossOrigin = "use-credentials";
      }
      img.decoding = "async";
      img.onload = () => {
        if (this.lifecycleEpoch !== epoch) {
          resolve(null);
          return;
        }
        this.inflightSprites.delete(url);
        this.failedSpritesUntil.delete(url);
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          this.spriteCache.set(url, img);
          resolve(img);
          return;
        }
        resolve(null);
      };
      img.onerror = () => {
        if (this.lifecycleEpoch !== epoch) {
          resolve(null);
          return;
        }
        this.inflightSprites.delete(url);
        this.failedSpritesUntil.set(url, performance.now() + FAILED_SPRITE_RETRY_COOLDOWN_MS);
        resolve(null);
      };
      img.src = url;
    });
    this.inflightSprites.set(url, promise);
    return promise;
  }

  private drawSpriteSlot(cameraKey: string, img: HTMLImageElement, slotIndex: number): boolean {
    const canvas = this.canvases.get(cameraKey);
    if (!canvas) {
      return false;
    }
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
    const meta = this.cameraMeta.get(cameraKey);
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

  private scheduleFallback(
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
      void this.runFallbackCycle();
      return;
    }
    this.fallbackThrottleTimer = window.setTimeout(() => {
      this.fallbackThrottleTimer = null;
      void this.runFallbackCycle();
    }, waitMs);
  }

  private async runFallbackCycle(): Promise<void> {
    if (this.fallbackInflightRunning || !this.scrubbingActive) {
      return;
    }
    const target = this.pendingFallback;
    this.pendingFallback = null;
    if (!target || target.cameras.length === 0) {
      return;
    }

    const epoch = this.lifecycleEpoch;
    const sessionId = this.scrubSessionId;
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
            if (controller.signal.aborted || this.lifecycleEpoch !== epoch) {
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
            if (controller.signal.aborted || this.lifecycleEpoch !== epoch) {
              return;
            }
            // Paint the latest in-flight fallback frame even if arrow navigation already moved on;
            // gating strictly on activeTargetEpisodeId would discard every frame when latency > 33ms.
            if (typeof createImageBitmap === "function") {
              const bitmap = await createImageBitmap(blob);
              try {
                if (
                  this.lifecycleEpoch === epoch &&
                  this.scrubSessionId === sessionId &&
                  reqSeq >= this.lastPaintedFallbackSeq
                ) {
                  this.lastPaintedFallbackSeq = reqSeq;
                  this.drawSourceLetterboxed(cam.key, bitmap, bitmap.width, bitmap.height);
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
      if (this.lifecycleEpoch === epoch) {
        if (this.fallbackAbortController === controller) {
          this.fallbackAbortController = null;
        }
        this.fallbackInflightRunning = false;
        this.flushPendingFallback();
      }
    }
  }

  private flushPendingFallback(): void {
    const next = this.pendingFallback;
    if (next !== null && this.scrubbingActive) {
      this.scheduleFallback(next.datasetId, next.cameras, next.episodeId, next.cacheVersion);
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
        this.lifecycleEpoch === epoch &&
        this.scrubSessionId === sessionId &&
        reqSeq >= this.lastPaintedFallbackSeq
      ) {
        this.lastPaintedFallbackSeq = reqSeq;
        this.drawSourceLetterboxed(cameraKey, img, img.naturalWidth, img.naturalHeight);
      }
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  private drawSourceLetterboxed(
    cameraKey: string,
    source: CanvasImageSource,
    srcWidth: number,
    srcHeight: number,
  ): void {
    const canvas = this.canvases.get(cameraKey);
    if (!canvas || srcWidth <= 0 || srcHeight <= 0) {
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
}
