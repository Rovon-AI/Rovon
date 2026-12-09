"use client";

import { buildTelemetryBlockUrl, clampNumber } from "@/lib/clipPlayback";
import { LruCache } from "@/lib/lruCache";
import type { EpisodeSummary, EpisodeTelemetryResponse } from "@/types/ticklab";

export const TELEMETRY_BLOCK_SIZE = 100;

const TELEMETRY_BLOCK_CACHE_CAPACITY = 16;
// Why 1: keeps HTTP/1.1 connection headroom alongside sprite images, SSE events, and video seeks.
const MAX_CONCURRENT_TELEMETRY_WARMS = 1;
const FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS = 10_000;
const TLB1_MAGIC_LE = 0x31424c54;
const TLB1_HEADER_BYTES = 32;

interface TelemetryWarmTask {
  datasetId: string;
  blockIndex: number;
  cacheVersion: number;
  url: string;
}

export interface ParsedTelemetryBlock {
  slotCount: number;
  samplesPerSlot: number;
  stateDim: number;
  actionDim: number;
  fps: number;
  stateNames: string[];
  actionNames: string[];
  slotTotalFrames: Uint32Array;
  slotSampleCounts: Uint32Array;
  stateData: Float32Array;
  actionData: Float32Array;
}

export interface ScrubTelemetrySnapshot extends EpisodeTelemetryResponse {
  x_values: number[];
  is_scrub_preview: true;
}

export type ScrubTelemetryListener = (payload: ScrubTelemetrySnapshot | null) => void;

/**
 * Parse a 4-byte-aligned TLB1 binary telemetry block into zero-copy TypedArray views.
 */
export function parseTelemetryBlockBuffer(buffer: ArrayBuffer): ParsedTelemetryBlock | null {
  if (buffer.byteLength < TLB1_HEADER_BYTES) {
    return null;
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== TLB1_MAGIC_LE) {
    return null;
  }

  const slotCount = view.getUint32(4, true);
  const samplesPerSlot = view.getUint32(8, true);
  const stateDim = view.getUint32(12, true);
  const actionDim = view.getUint32(16, true);
  const metaLength = view.getUint32(20, true);
  const payloadOffset = view.getUint32(24, true);

  if (
    slotCount <= 0 ||
    samplesPerSlot <= 0 ||
    payloadOffset < TLB1_HEADER_BYTES + metaLength ||
    payloadOffset % 4 !== 0 ||
    payloadOffset > buffer.byteLength
  ) {
    return null;
  }

  const headerArraysFloats = slotCount * 2;
  const stateFloats = slotCount * stateDim * samplesPerSlot;
  const actionFloats = slotCount * actionDim * samplesPerSlot;
  const requiredBytes =
    payloadOffset + (headerArraysFloats + stateFloats + actionFloats) * Float32Array.BYTES_PER_ELEMENT;
  if (buffer.byteLength < requiredBytes) {
    return null;
  }

  let fps = 30;
  let stateNames: string[] = [];
  let actionNames: string[] = [];
  if (metaLength > 0) {
    try {
      const metaText = new TextDecoder("utf-8").decode(
        new Uint8Array(buffer, TLB1_HEADER_BYTES, metaLength),
      );
      const parsed = JSON.parse(metaText) as {
        fps?: number;
        state_names?: string[];
        action_names?: string[];
      };
      if (typeof parsed.fps === "number" && Number.isFinite(parsed.fps) && parsed.fps > 0) {
        fps = parsed.fps;
      }
      if (Array.isArray(parsed.state_names)) {
        stateNames = parsed.state_names.map(String);
      }
      if (Array.isArray(parsed.action_names)) {
        actionNames = parsed.action_names.map(String);
      }
    } catch {
      return null;
    }
  }

  let byteCursor = payloadOffset;
  const slotTotalFrames = new Uint32Array(buffer, byteCursor, slotCount);
  byteCursor += slotCount * Uint32Array.BYTES_PER_ELEMENT;
  const slotSampleCounts = new Uint32Array(buffer, byteCursor, slotCount);
  byteCursor += slotCount * Uint32Array.BYTES_PER_ELEMENT;

  const stateData =
    stateFloats > 0 ? new Float32Array(buffer, byteCursor, stateFloats) : new Float32Array(0);
  byteCursor += stateFloats * Float32Array.BYTES_PER_ELEMENT;
  const actionData =
    actionFloats > 0 ? new Float32Array(buffer, byteCursor, actionFloats) : new Float32Array(0);

  return {
    slotCount,
    samplesPerSlot,
    stateDim,
    actionDim,
    fps,
    stateNames,
    actionNames,
    slotTotalFrames,
    slotSampleCounts,
    stateData,
    actionData,
  };
}

function copySeriesSlice(
  data: Float32Array,
  slot: number,
  dimCount: number,
  samplesPerSlot: number,
  sliceStart: number,
  sliceEnd: number,
): Array<Array<number | null>> {
  const usedSamples = sliceEnd - sliceStart;
  if (dimCount <= 0 || usedSamples <= 0) {
    return [];
  }
  const series: Array<Array<number | null>> = [];
  for (let dim = 0; dim < dimCount; dim += 1) {
    const baseOffset = (slot * dimCount + dim) * samplesPerSlot + sliceStart;
    const row = new Array<number | null>(usedSamples);
    for (let idx = 0; idx < usedSamples; idx += 1) {
      const value = data[baseOffset + idx];
      row[idx] = Number.isFinite(value) ? value : null;
    }
    series.push(row);
  }
  return series;
}

/**
 * Extract one episode's subsampled state/action waveforms directly from an in-memory block.
 */
export function extractScrubTelemetryFromBlock(
  block: ParsedTelemetryBlock,
  slot: number,
  summary: EpisodeSummary,
): ScrubTelemetrySnapshot | null {
  if (slot < 0 || slot >= block.slotCount) {
    return null;
  }
  const rawTotalFrames = block.slotTotalFrames[slot];
  const rawSampleCount = block.slotSampleCounts[slot];
  if (rawTotalFrames <= 0 || rawSampleCount <= 0) {
    return null;
  }

  const safeSampleCount = Math.min(rawSampleCount, block.samplesPerSlot);
  let sliceStart = 0;
  let sliceEnd = safeSampleCount;
  const effectiveTotalFrames = summary.length > 0 ? summary.length : rawTotalFrames;

  if (
    !summary.is_merged &&
    summary.is_trimmed &&
    (summary.preview_start_frame ?? 0) >= 0 &&
    summary.length > 0 &&
    rawTotalFrames > 1 &&
    safeSampleCount > 1
  ) {
    const startFrame = clampNumber(summary.preview_start_frame ?? 0, 0, rawTotalFrames - 1);
    const endFrame = clampNumber(startFrame + summary.length - 1, startFrame, rawTotalFrames - 1);
    sliceStart = clampNumber(
      Math.floor((startFrame / (rawTotalFrames - 1)) * (safeSampleCount - 1)),
      0,
      safeSampleCount - 1,
    );
    const sliceEndInclusive = clampNumber(
      Math.ceil((endFrame / (rawTotalFrames - 1)) * (safeSampleCount - 1)),
      sliceStart,
      safeSampleCount - 1,
    );
    sliceEnd = sliceEndInclusive + 1;
  }

  const usedSamples = sliceEnd - sliceStart;
  if (usedSamples <= 0) {
    return null;
  }

  const xMax = Math.max(1, effectiveTotalFrames - 1);
  const xValues =
    usedSamples === 1
      ? [0]
      : Array.from({ length: usedSamples }, (_, idx) => (idx / (usedSamples - 1)) * xMax);

  return {
    episode_id: summary.id,
    fps: block.fps,
    total_frames: effectiveTotalFrames,
    clip_boundaries: [],
    state_axis_names: block.stateNames,
    action_axis_names: block.actionNames,
    state_series: copySeriesSlice(
      block.stateData,
      slot,
      block.stateDim,
      block.samplesPerSlot,
      sliceStart,
      sliceEnd,
    ),
    action_series: copySeriesSlice(
      block.actionData,
      slot,
      block.actionDim,
      block.samplesPerSlot,
      sliceStart,
      sliceEnd,
    ),
    x_values: xValues,
    is_scrub_preview: true,
  };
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
            this.failedBlocksUntil.set(url, performance.now() + FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS);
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
        this.failedBlocksUntil.set(url, performance.now() + FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS);
        return null;
      } catch {
        if (this.lifecycleEpoch === epoch) {
          this.failedBlocksUntil.set(url, performance.now() + FAILED_TELEMETRY_BLOCK_RETRY_COOLDOWN_MS);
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
