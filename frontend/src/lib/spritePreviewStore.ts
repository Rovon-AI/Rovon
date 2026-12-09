"use client";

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
const SPRITE_BG_COLOR = "#0f172a";

interface PendingFallbackTarget {
  datasetId: string;
  cameras: CameraInfo[];
  episodeId: string;
  cacheVersion: number;
}

/**
 * Direct-canvas sprite & fast-keyframe preview engine for 60fps arrow-key scrubbing.
 *
 * Why outside React: updating registered `<canvas>` elements directly avoids triggering
 * React reconciler renders or `<video>` seeks during 30Hz OS arrow-key repeats.
 */
export class SpritePreviewStore {
  private readonly canvases = new Map<string, HTMLCanvasElement>();
  private readonly spriteCache = new LruCache<string, HTMLImageElement>(
    SPRITE_IMAGE_CACHE_CAPACITY,
  );
  private readonly inflightSprites = new Map<string, Promise<HTMLImageElement | null>>();
  private readonly failedSprites = new Set<string>();

  private activeTargetEpisodeId = "";
  private pendingFallback: PendingFallbackTarget | null = null;
  private fallbackAbortController: AbortController | null = null;
  private fallbackInflightRunning = false;
  private lastFallbackDispatchMs = 0;
  private fallbackThrottleTimer: number | null = null;
  private destroyed = false;

  registerCanvas = (cameraKey: string, canvas: HTMLCanvasElement): void => {
    this.canvases.set(cameraKey, canvas);
  };

  unregisterCanvas = (cameraKey: string, canvas: HTMLCanvasElement): void => {
    if (this.canvases.get(cameraKey) === canvas) {
      this.canvases.delete(cameraKey);
    }
  };

  hideCameraScrubCanvas = (cameraKey: string): void => {
    const canvas = this.canvases.get(cameraKey);
    if (canvas) {
      canvas.style.opacity = "0";
    }
  };

  clearAllScrubPreviews = (): void => {
    this.activeTargetEpisodeId = "";
    this.pendingFallback = null;
    if (this.fallbackThrottleTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.fallbackThrottleTimer);
      this.fallbackThrottleTimer = null;
    }
    this.fallbackAbortController?.abort();
    this.fallbackAbortController = null;
    this.canvases.forEach((canvas) => {
      canvas.style.opacity = "0";
    });
  };

  destroy(): void {
    this.destroyed = true;
    this.clearAllScrubPreviews();
    this.spriteCache.clear();
    this.inflightSprites.clear();
    this.failedSprites.clear();
    this.canvases.clear();
  }

  warmBlocksForEpisodes(
    datasetId: string,
    cameras: CameraInfo[],
    episodes: EpisodeSummary[],
    cacheVersion: number,
    maxBlocks = 2,
  ): void {
    if (this.destroyed || !datasetId || cameras.length === 0 || episodes.length === 0) {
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
        void this.ensureSpriteLoaded(datasetId, cam.key, blockIndex, cacheVersion);
      }
    }
  }

  showScrubPreview(
    datasetId: string,
    cameras: CameraInfo[],
    summary: EpisodeSummary,
    cacheVersion: number,
  ): void {
    if (this.destroyed || !datasetId || cameras.length === 0) {
      return;
    }
    this.activeTargetEpisodeId = summary.id;

    const srcIdx = summary.preview_source_episode_index;
    const canUseSprite =
      typeof srcIdx === "number" && srcIdx >= 0 && (summary.preview_start_frame ?? 0) === 0;

    if (canUseSprite) {
      const blockIndex = Math.floor(srcIdx / SPRITE_BLOCK_SIZE);
      const slot = srcIdx % SPRITE_BLOCK_SIZE;

      // Pre-warm the adjacent sprite block when approaching the end of the current 100-episode block.
      if (slot >= SPRITE_BLOCK_SIZE - 25) {
        for (const cam of cameras) {
          void this.ensureSpriteLoaded(datasetId, cam.key, blockIndex + 1, cacheVersion);
        }
      }

      const missingCameras: CameraInfo[] = [];
      for (const cam of cameras) {
        const url = buildSpriteSheetUrl(datasetId, cam.key, blockIndex, cacheVersion);
        const cached = this.spriteCache.get(url);
        if (cached && this.drawSpriteSlot(cam.key, cached, slot)) {
          continue;
        }
        missingCameras.push(cam);
        void this.ensureSpriteLoaded(datasetId, cam.key, blockIndex, cacheVersion).then((img) => {
          if (!this.destroyed && img && this.activeTargetEpisodeId === summary.id) {
            this.drawSpriteSlot(cam.key, img, slot);
          }
        });
      }

      if (missingCameras.length === 0) {
        this.pendingFallback = null;
        return;
      }
      this.scheduleFallback(datasetId, missingCameras, summary.id, cacheVersion);
      return;
    }

    this.scheduleFallback(datasetId, cameras, summary.id, cacheVersion);
  }

  private ensureSpriteLoaded(
    datasetId: string,
    cameraKey: string,
    blockIndex: number,
    cacheVersion: number,
  ): Promise<HTMLImageElement | null> {
    if (typeof window === "undefined") {
      return Promise.resolve(null);
    }
    const url = buildSpriteSheetUrl(datasetId, cameraKey, blockIndex, cacheVersion);
    const cached = this.spriteCache.get(url);
    if (cached) {
      return Promise.resolve(cached);
    }
    if (this.failedSprites.has(url)) {
      return Promise.resolve(null);
    }
    const inflight = this.inflightSprites.get(url);
    if (inflight) {
      return inflight;
    }

    const promise = new Promise<HTMLImageElement | null>((resolve) => {
      const img = new window.Image();
      img.decoding = "async";
      img.onload = () => {
        this.inflightSprites.delete(url);
        if (!this.destroyed && img.naturalWidth > 0 && img.naturalHeight > 0) {
          this.spriteCache.set(url, img);
          resolve(img);
          return;
        }
        resolve(null);
      };
      img.onerror = () => {
        this.inflightSprites.delete(url);
        this.failedSprites.add(url);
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
    ctx.drawImage(
      img,
      sx,
      sy,
      SPRITE_TILE_WIDTH,
      SPRITE_TILE_HEIGHT,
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
    if (this.destroyed || this.fallbackInflightRunning) {
      return;
    }
    const target = this.pendingFallback;
    this.pendingFallback = null;
    if (!target || this.activeTargetEpisodeId !== target.episodeId) {
      return;
    }

    this.fallbackInflightRunning = true;
    this.lastFallbackDispatchMs = performance.now();
    const controller = new AbortController();
    this.fallbackAbortController = controller;

    try {
      await Promise.allSettled(
        target.cameras.map(async (cam) => {
          const url = buildEpisodeFastFrameUrl(
            target.episodeId,
            cam.key,
            target.cacheVersion,
            FAST_SCRUB_FRAME_MAX_WIDTH,
          );
          const response = await fetch(url, { signal: controller.signal });
          if (!response.ok) {
            return;
          }
          const blob = await response.blob();
          if (controller.signal.aborted || this.destroyed) {
            return;
          }
          if (typeof createImageBitmap === "function") {
            const bitmap = await createImageBitmap(blob);
            try {
              if (!this.destroyed && this.activeTargetEpisodeId === target.episodeId) {
                this.drawSourceLetterboxed(cam.key, bitmap, bitmap.width, bitmap.height);
              }
            } finally {
              bitmap.close();
            }
          }
        }),
      );
    } catch {
      // Ignore abort / network cancellation during rapid scrubbing.
    } finally {
      if (this.fallbackAbortController === controller) {
        this.fallbackAbortController = null;
      }
      this.fallbackInflightRunning = false;
      if (!this.destroyed && this.pendingFallback !== null) {
        this.scheduleFallback(
          this.pendingFallback.datasetId,
          this.pendingFallback.cameras,
          this.pendingFallback.episodeId,
          this.pendingFallback.cacheVersion,
        );
      }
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
