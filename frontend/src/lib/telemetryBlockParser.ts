import { clampNumber } from "@/lib/clipPlayback";
import type { EpisodeSummary, EpisodeTelemetryResponse } from "@/types/rovon";

export const TELEMETRY_BLOCK_SIZE = 100;

const TLB1_MAGIC_LE = 0x31424c54;
const TLB1_HEADER_BYTES = 32;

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
