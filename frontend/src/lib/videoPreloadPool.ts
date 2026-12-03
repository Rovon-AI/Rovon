"use client";

import {
  applyAutoplayVideoAttributes,
  buildVersionedStreamUrl,
  computeClipCameraTime,
  SEEK_SYNC_TOLERANCE_S,
  VIDEO_READY_STATE_METADATA,
} from "@/lib/clipPlayback";
import type { EpisodeDetail } from "@/types/ticklab";

export const MAX_POOLED_EPISODES = 20;
export const ADJACENT_PRELOAD_DELAY_MS = 200;
export const SECONDARY_PRELOAD_DELAY_MS = 300;

interface PooledVideoEntry {
  streamUrl: string;
  video: HTMLVideoElement;
  attached: boolean;
  targetSeekTime: number;
  pendingSeekListener: (() => void) | null;
  referencedByEpisodes: Set<string>;
}

/**
 * In-memory LRU pool of warm HTMLVideoElement instances kept offscreen so switching
 * to preloaded or previously visited episodes renders immediately with zero reload lag.
 *
 * Why keyed by versioned physical shard URL + episode-level LRU:
 * LeRobot v3.0+ packs multiple episodes into one physical MP4 shard. Keying DOM elements
 * by physical streamUrl avoids duplicate HTTP connections and redundant decoding across
 * episodes in the same shard, while episode-level LRU enforces the 20-episode memory bound.
 */
export class VideoPreloadPool {
  private readonly poolByUrl = new Map<string, PooledVideoEntry>();
  private readonly episodeLru = new Map<string, Set<string>>();
  private offscreenContainer: HTMLDivElement | null = null;
  private activeEpisodeId: string | null = null;

  constructor(private readonly maxEpisodes: number = MAX_POOLED_EPISODES) {
    if (!Number.isInteger(maxEpisodes) || maxEpisodes < 1) {
      throw new RangeError("maxEpisodes must be a positive integer");
    }
  }

  private ensureOffscreenContainer(): HTMLDivElement | null {
    if (typeof document === "undefined") {
      return null;
    }
    if (this.offscreenContainer && document.body.contains(this.offscreenContainer)) {
      return this.offscreenContainer;
    }
    const container = document.createElement("div");
    container.dataset.ticklabVideoPool = "true";
    container.setAttribute("aria-hidden", "true");
    container.style.position = "fixed";
    container.style.left = "-9999px";
    container.style.top = "-9999px";
    container.style.width = "1px";
    container.style.height = "1px";
    container.style.opacity = "0";
    container.style.pointerEvents = "none";
    container.style.overflow = "hidden";
    document.body.appendChild(container);
    this.offscreenContainer = container;
    return container;
  }

  private createVideoElement(streamUrl: string): HTMLVideoElement {
    const video = document.createElement("video");
    video.preload = "auto";
    applyAutoplayVideoAttributes(video);
    video.className = "h-full w-full object-contain";
    video.setAttribute("src", streamUrl);
    return video;
  }

  private clearPendingSeek(entry: PooledVideoEntry): void {
    if (entry.pendingSeekListener) {
      entry.video.removeEventListener("loadedmetadata", entry.pendingSeekListener);
      entry.pendingSeekListener = null;
    }
  }

  private scheduleInitialSeek(entry: PooledVideoEntry, seekTime: number): void {
    this.clearPendingSeek(entry);
    entry.targetSeekTime = seekTime;

    const applySeek = () => {
      this.clearPendingSeek(entry);
      if (entry.attached) {
        return;
      }
      if (
        entry.video.readyState >= VIDEO_READY_STATE_METADATA &&
        Math.abs(entry.video.currentTime - entry.targetSeekTime) > SEEK_SYNC_TOLERANCE_S
      ) {
        entry.video.currentTime = entry.targetSeekTime;
      }
    };

    if (entry.video.readyState >= VIDEO_READY_STATE_METADATA) {
      applySeek();
      return;
    }
    entry.pendingSeekListener = applySeek;
    entry.video.addEventListener("loadedmetadata", applySeek, { once: true });
  }

  private destroyEntry(entry: PooledVideoEntry): void {
    this.clearPendingSeek(entry);
    entry.video.pause();
    entry.video.removeAttribute("src");
    entry.video.load();
    entry.video.remove();
    this.poolByUrl.delete(entry.streamUrl);
  }

  private collectEpisodeStreamUrls(detail: EpisodeDetail, cacheVersion: number): Set<string> {
    const urls = new Set<string>();
    for (const clip of detail.clips) {
      for (const cam of clip.cameras) {
        urls.add(buildVersionedStreamUrl(cam.stream_url, cacheVersion));
      }
    }
    return urls;
  }

  private evictIfNeeded(): void {
    while (this.episodeLru.size > this.maxEpisodes) {
      let victimId: string | null = null;
      for (const [episodeId, urls] of this.episodeLru.entries()) {
        if (episodeId === this.activeEpisodeId) {
          continue;
        }
        const hasAttachedVideo = Array.from(urls).some(
          (url) => this.poolByUrl.get(url)?.attached === true,
        );
        if (!hasAttachedVideo) {
          victimId = episodeId;
          break;
        }
      }

      if (!victimId) {
        break;
      }

      const victimUrls = this.episodeLru.get(victimId);
      this.episodeLru.delete(victimId);
      if (!victimUrls) {
        continue;
      }

      for (const url of victimUrls) {
        const entry = this.poolByUrl.get(url);
        if (!entry) {
          continue;
        }
        entry.referencedByEpisodes.delete(victimId);
        if (!entry.attached && entry.referencedByEpisodes.size === 0) {
          this.destroyEntry(entry);
        }
      }
    }
  }

  setActiveEpisode(episodeId: string | null): void {
    this.activeEpisodeId = episodeId;
  }

  touchEpisode(detail: EpisodeDetail, cacheVersion: number): void {
    const urls = this.collectEpisodeStreamUrls(detail, cacheVersion);
    const previousUrls = this.episodeLru.get(detail.id);
    if (previousUrls) {
      for (const prevUrl of previousUrls) {
        if (!urls.has(prevUrl)) {
          const prevEntry = this.poolByUrl.get(prevUrl);
          prevEntry?.referencedByEpisodes.delete(detail.id);
          if (prevEntry && !prevEntry.attached && prevEntry.referencedByEpisodes.size === 0) {
            this.destroyEntry(prevEntry);
          }
        }
      }
      this.episodeLru.delete(detail.id);
    }

    this.episodeLru.set(detail.id, urls);
    for (const url of urls) {
      const entry = this.poolByUrl.get(url);
      if (entry) {
        entry.referencedByEpisodes.add(detail.id);
      }
    }
    this.evictIfNeeded();
  }

  acquire(streamUrl: string, initialSeekTime: number, episodeId?: string): HTMLVideoElement {
    let entry = this.poolByUrl.get(streamUrl);
    if (entry) {
      this.clearPendingSeek(entry);
      entry.attached = true;
      entry.targetSeekTime = initialSeekTime;
      if (episodeId) {
        entry.referencedByEpisodes.add(episodeId);
      }
      entry.video.preload = "auto";
      applyAutoplayVideoAttributes(entry.video);
      if (entry.video.getAttribute("src") !== streamUrl) {
        entry.video.setAttribute("src", streamUrl);
        entry.video.load();
      }
      return entry.video;
    }

    const video = this.createVideoElement(streamUrl);
    entry = {
      streamUrl,
      video,
      attached: true,
      targetSeekTime: initialSeekTime,
      pendingSeekListener: null,
      referencedByEpisodes: new Set(episodeId ? [episodeId] : []),
    };
    this.poolByUrl.set(streamUrl, entry);
    video.load();
    return video;
  }

  release(streamUrl: string, video: HTMLVideoElement): void {
    const entry = this.poolByUrl.get(streamUrl);
    if (!entry || entry.video !== video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
      video.remove();
      return;
    }

    if (!video.paused) {
      video.pause();
    }
    entry.attached = false;

    if (entry.referencedByEpisodes.size === 0 && this.episodeLru.size > 0) {
      this.destroyEntry(entry);
      return;
    }

    const container = this.ensureOffscreenContainer();
    if (container) {
      container.appendChild(video);
    }
    this.evictIfNeeded();
  }

  preloadEpisode(detail: EpisodeDetail, cacheVersion: number): void {
    this.touchEpisode(detail, cacheVersion);
    const firstClip = detail.clips[0];
    if (!firstClip || firstClip.cameras.length === 0) {
      return;
    }
    const container = this.ensureOffscreenContainer();
    if (!container) {
      return;
    }

    for (const cam of firstClip.cameras) {
      const streamUrl = buildVersionedStreamUrl(cam.stream_url, cacheVersion);
      const startTime = computeClipCameraTime(cam, 0, firstClip.fps);
      const existing = this.poolByUrl.get(streamUrl);
      if (existing) {
        // Shared LeRobot v3.0+ shard already exists in memory or on screen: reuse via seek only.
        existing.referencedByEpisodes.add(detail.id);
        continue;
      }

      const video = this.createVideoElement(streamUrl);
      container.appendChild(video);
      const entry: PooledVideoEntry = {
        streamUrl,
        video,
        attached: false,
        targetSeekTime: startTime,
        pendingSeekListener: null,
        referencedByEpisodes: new Set([detail.id]),
      };
      this.poolByUrl.set(streamUrl, entry);
      this.scheduleInitialSeek(entry, startTime);
      video.load();
    }
  }

  syncEpisodeSeekPosition(detail: EpisodeDetail, cacheVersion: number): void {
    this.touchEpisode(detail, cacheVersion);
    const firstClip = detail.clips[0];
    if (!firstClip) {
      return;
    }
    for (const cam of firstClip.cameras) {
      const streamUrl = buildVersionedStreamUrl(cam.stream_url, cacheVersion);
      const entry = this.poolByUrl.get(streamUrl);
      if (!entry || entry.attached) {
        continue;
      }
      const startTime = computeClipCameraTime(cam, 0, firstClip.fps);
      entry.targetSeekTime = startTime;
      // Only seek detached videos owned exclusively by this episode so shared shards aren't disturbed.
      if (entry.referencedByEpisodes.size <= 1) {
        this.scheduleInitialSeek(entry, startTime);
      }
    }
  }

  clearAll(): void {
    this.episodeLru.clear();
    for (const entry of Array.from(this.poolByUrl.values())) {
      entry.referencedByEpisodes.clear();
      if (!entry.attached) {
        this.destroyEntry(entry);
      }
    }
  }

  dispose(): void {
    this.episodeLru.clear();
    for (const entry of Array.from(this.poolByUrl.values())) {
      this.destroyEntry(entry);
    }
    if (this.offscreenContainer) {
      this.offscreenContainer.remove();
      this.offscreenContainer = null;
    }
  }
}
