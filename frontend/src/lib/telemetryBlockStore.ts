import { buildTelemetryBlockUrl } from "@/lib/clipPlayback";
import { LruCache } from "@/lib/lruCache";
import {
  extractScrubTelemetryFromBlock,
  type ParsedTelemetryBlock,
  parseTelemetryBlockBuffer,
  type ScrubTelemetryListener,
  type ScrubTelemetrySnapshot,
  TELEMETRY_BLOCK_SIZE,
} from "@/lib/telemetryBlockParser";
import type { EpisodeSummary } from "@/types/rovon";

export {
  extractScrubTelemetryFromBlock,
  parseTelemetryBlockBuffer,
  TELEMETRY_BLOCK_SIZE,
  type ParsedTelemetryBlock,
  type ScrubTelemetryListener,
  type ScrubTelemetrySnapshot,
};

const TELEMETRY_BLOCK_CACHE_CAPACITY = 16;
// Why 1: keeps HTTP/1.1 connection headroom alongside sprite images, SSE events, and video seeks.
const MAX_CONCURRENT_TELEMETRY_WARMS = 1;
const FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS = 10_000;

interface TelemetryWarmTask {
  datasetId: string;
  blockIndex: number;
  cacheVersion: number;
  url: string;
}

/**
 * 100-episode binary telemetry block prefetch & 60fps scrub store outside React's render tree.
 */
export class TelemetryBlockStore {
  private readonly blockCache = new LruCache<string, ParsedTelemetryBlock>(
    TELEMETRY_BLOCK_CACHE_CAPACITY,
  );
  private readonly inflightBlocks = new Map<string, Promise<ParsedTelemetryBlock | null>>();
  private readonly failedBlocksUntil = new Map<string, number>();
  private readonly highPriorityWarmQueue: TelemetryWarmTask[] = [];
  private readonly lowPriorityWarmQueue: TelemetryWarmTask[] = [];
  private readonly queuedWarmUrls = new Set<string>();
  private readonly listeners = new Set<ScrubTelemetryListener>();

  // Monotonic lifecycle epoch keeps StrictMode mount -> cleanup -> remount cycles safe.
  private lifecycleEpoch = 0;
  private activeWarmCount = 0;
  private scrubbingActive = false;
  private activeTargetSummary: EpisodeSummary | null = null;
  private activeTargetBlockIndex: number | null = null;

  subscribeScrub = (listener: ScrubTelemetryListener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  endScrubbing = (): void => {
    this.scrubbingActive = false;
    this.drainWarmQueue();
  };

  clearScrubTelemetry = (): void => {
    this.activeTargetSummary = null;
    this.activeTargetBlockIndex = null;
    this.endScrubbing();
    this.emit(null);
  };

  reset(): void {
    this.lifecycleEpoch += 1;
    this.highPriorityWarmQueue.length = 0;
    this.lowPriorityWarmQueue.length = 0;
    this.queuedWarmUrls.clear();
    this.activeWarmCount = 0;
    this.clearScrubTelemetry();
    this.blockCache.clear();
    this.inflightBlocks.clear();
    this.failedBlocksUntil.clear();
  }

  destroy(): void {
    this.reset();
    this.listeners.clear();
  }

  warmBlocksForEpisodes(
    datasetId: string,
    episodes: EpisodeSummary[],
    cacheVersion: number,
    maxBlocks = 2,
  ): void {
    if (!datasetId || episodes.length === 0) {
      return;
    }
    const blockIndices: number[] = [];
    const seen = new Set<number>();
    for (const ep of episodes) {
      const srcIdx = ep.preview_source_episode_index;
      if (typeof srcIdx !== "number" || srcIdx < 0) {
        continue;
      }
      const blockIdx = Math.floor(srcIdx / TELEMETRY_BLOCK_SIZE);
      if (!seen.has(blockIdx)) {
        seen.add(blockIdx);
        blockIndices.push(blockIdx);
        if (blockIndices.length >= maxBlocks) {
          break;
        }
      }
    }
    for (const blockIndex of blockIndices) {
      this.enqueueBlockWarm(
        {
          datasetId,
          blockIndex,
          cacheVersion,
          url: buildTelemetryBlockUrl(datasetId, blockIndex, cacheVersion),
        },
        "low",
      );
    }
  }

  showScrubTelemetry(
    datasetId: string,
    summary: EpisodeSummary,
    cacheVersion: number,
  ): void {
    if (!datasetId) {
      return;
    }
    this.scrubbingActive = true;
    this.activeTargetSummary = summary;

    const srcIdx = summary.preview_source_episode_index;
    if (typeof srcIdx !== "number" || srcIdx < 0) {
      this.activeTargetBlockIndex = null;
      return;
    }

    const blockIndex = Math.floor(srcIdx / TELEMETRY_BLOCK_SIZE);
    const slot = srcIdx % TELEMETRY_BLOCK_SIZE;
    this.activeTargetBlockIndex = blockIndex;

    const url = buildTelemetryBlockUrl(datasetId, blockIndex, cacheVersion);
    const cached = this.blockCache.get(url);
    if (cached) {
      const snapshot = extractScrubTelemetryFromBlock(cached, slot, summary);
      if (snapshot) {
        this.emit(snapshot);
      }
      if (slot >= TELEMETRY_BLOCK_SIZE - 25) {
        const nextBlock = blockIndex + 1;
        this.enqueueBlockWarm(
          {
            datasetId,
            blockIndex: nextBlock,
            cacheVersion,
            url: buildTelemetryBlockUrl(datasetId, nextBlock, cacheVersion),
          },
          "low",
        );
      }
      return;
    }

    this.enqueueBlockWarm({ datasetId, blockIndex, cacheVersion, url }, "high");
  }

  private emit(payload: ScrubTelemetrySnapshot | null): void {
    this.listeners.forEach((listener) => {
      listener(payload);
    });
  }

  private enqueueBlockWarm(task: TelemetryWarmTask, priority: "high" | "low"): void {
    if (typeof window === "undefined") {
      return;
    }
    if (this.blockCache.get(task.url) || this.inflightBlocks.has(task.url)) {
      return;
    }
    const retryAfter = this.failedBlocksUntil.get(task.url);
    if (retryAfter !== undefined) {
      if (performance.now() < retryAfter) {
        return;
      }
      this.failedBlocksUntil.delete(task.url);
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
    while (this.activeWarmCount < MAX_CONCURRENT_TELEMETRY_WARMS) {
      const nextTask =
        this.highPriorityWarmQueue.shift() ??
        (!this.scrubbingActive ? this.lowPriorityWarmQueue.shift() : undefined);
      if (!nextTask) {
        break;
      }
      this.queuedWarmUrls.delete(nextTask.url);
      if (this.blockCache.get(nextTask.url) || this.inflightBlocks.has(nextTask.url)) {
        continue;
      }

      this.activeWarmCount += 1;
      const epoch = this.lifecycleEpoch;
      void this.loadBlockTask(nextTask, epoch).finally(() => {
        if (this.lifecycleEpoch !== epoch) {
          return;
        }
        this.activeWarmCount = Math.max(0, this.activeWarmCount - 1);
        this.drainWarmQueue();
      });
    }
  }

  private async loadBlockTask(task: TelemetryWarmTask, epoch: number): Promise<void> {
    const block = await this.ensureBlockLoaded(task.url, epoch);
    const target = this.activeTargetSummary;
    if (
      this.lifecycleEpoch !== epoch ||
      !block ||
      !this.scrubbingActive ||
      !target ||
      this.activeTargetBlockIndex !== task.blockIndex
    ) {
      return;
    }
    const srcIdx = target.preview_source_episode_index;
    if (typeof srcIdx !== "number" || srcIdx < 0) {
      return;
    }
    const slot = srcIdx % TELEMETRY_BLOCK_SIZE;
    const snapshot = extractScrubTelemetryFromBlock(block, slot, target);
    if (snapshot) {
      this.emit(snapshot);
    }
  }

  private ensureBlockLoaded(url: string, epoch: number): Promise<ParsedTelemetryBlock | null> {
    if (typeof window === "undefined") {
      return Promise.resolve(null);
    }
    const cached = this.blockCache.get(url);
    if (cached) {
      return Promise.resolve(cached);
    }
    const retryAfter = this.failedBlocksUntil.get(url);
    if (retryAfter !== undefined) {
      if (performance.now() < retryAfter) {
        return Promise.resolve(null);
      }
      this.failedBlocksUntil.delete(url);
    }
    const inflight = this.inflightBlocks.get(url);
    if (inflight) {
      return inflight;
    }

    const promise = (async (): Promise<ParsedTelemetryBlock | null> => {
      try {
        const response = await fetch(url, { credentials: "include" });
        if (!response.ok) {
          if (this.lifecycleEpoch === epoch) {
            this.failedBlocksUntil.set(
              url,
              performance.now() + FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS,
            );
          }
          return null;
        }
        const buffer = await response.arrayBuffer();
        if (this.lifecycleEpoch !== epoch) {
          return null;
        }
        const parsed = parseTelemetryBlockBuffer(buffer);
        if (parsed) {
          this.failedBlocksUntil.delete(url);
          this.blockCache.set(url, parsed);
          return parsed;
        }
        this.failedBlocksUntil.set(
          url,
          performance.now() + FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS,
        );
        return null;
      } catch {
        if (this.lifecycleEpoch === epoch) {
          this.failedBlocksUntil.set(
            url,
            performance.now() + FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS,
          );
        }
        return null;
      } finally {
        if (this.lifecycleEpoch === epoch) {
          this.inflightBlocks.delete(url);
        }
      }
    })();

    this.inflightBlocks.set(url, promise);
    return promise;
  }
}
