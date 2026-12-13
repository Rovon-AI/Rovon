import { describe, expect, it } from "vitest";
import { parseTelemetryBlockBuffer } from "@/lib/telemetryBlockStore";

interface BuildTlb1Options {
  magic?: number;
  slotCount?: number;
  samplesPerSlot?: number;
  stateDim?: number;
  actionDim?: number;
  metaText?: string;
  alignOffset?: number;
  truncateBytes?: number;
  slotTotalFrames?: number[];
  slotSampleCounts?: number[];
  stateValues?: number[];
  actionValues?: number[];
}

function buildTlb1Buffer(opts: BuildTlb1Options = {}): ArrayBuffer {
  const magic = opts.magic ?? 0x31424c54;
  const slotCount = opts.slotCount ?? 2;
  const samplesPerSlot = opts.samplesPerSlot ?? 3;
  const stateDim = opts.stateDim ?? 2;
  const actionDim = opts.actionDim ?? 1;
  const metaBytes =
    opts.metaText !== undefined
      ? new TextEncoder().encode(opts.metaText)
      : new TextEncoder().encode(
          JSON.stringify({
            fps: 50,
            state_names: ["shoulder_pan.pos", "gripper.pos"],
            action_names: ["shoulder_pan.pos"],
          }),
        );
  const metaLength = metaBytes.byteLength;
  const rawMinOffset = 32 + metaLength;
  const defaultAlignedOffset = Math.ceil(rawMinOffset / 4) * 4;
  const payloadOffset = opts.alignOffset ?? defaultAlignedOffset;

  const headerArraysFloats = slotCount * 2;
  const stateFloats = slotCount * stateDim * samplesPerSlot;
  const actionFloats = slotCount * actionDim * samplesPerSlot;
  const totalBytes = Math.max(
    32,
    payloadOffset + (headerArraysFloats + stateFloats + actionFloats) * 4 - (opts.truncateBytes ?? 0),
  );

  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  view.setUint32(0, magic, true);
  view.setUint32(4, slotCount, true);
  view.setUint32(8, samplesPerSlot, true);
  view.setUint32(12, stateDim, true);
  view.setUint32(16, actionDim, true);
  view.setUint32(20, metaLength, true);
  view.setUint32(24, payloadOffset, true);

  if (metaLength > 0 && 32 + metaLength <= buffer.byteLength) {
    new Uint8Array(buffer, 32, metaLength).set(metaBytes);
  }

  if (opts.truncateBytes || payloadOffset % 4 !== 0 || payloadOffset < 32 + metaLength) {
    return buffer;
  }

  if (slotCount > 0 && samplesPerSlot > 0) {
    const totals = opts.slotTotalFrames ?? Array.from({ length: slotCount }, () => 90);
    const counts = opts.slotSampleCounts ?? Array.from({ length: slotCount }, () => samplesPerSlot);
    new Uint32Array(buffer, payloadOffset, slotCount).set(totals);
    new Uint32Array(buffer, payloadOffset + slotCount * 4, slotCount).set(counts);

    let cursor = payloadOffset + slotCount * 8;
    if (stateFloats > 0) {
      const sVals =
        opts.stateValues ?? Array.from({ length: stateFloats }, (_, i) => i * 0.25);
      new Float32Array(buffer, cursor, stateFloats).set(sVals);
      cursor += stateFloats * 4;
    }
    if (actionFloats > 0) {
      const aVals =
        opts.actionValues ?? Array.from({ length: actionFloats }, (_, i) => -i * 0.5);
      new Float32Array(buffer, cursor, actionFloats).set(aVals);
    }
  }

  return buffer;
}

describe("parseTelemetryBlockBuffer", () => {
  it("parses valid 4-byte-aligned TLB1 binary buffers and metadata", () => {
    const buffer = buildTlb1Buffer({
      slotTotalFrames: [120, 90],
      slotSampleCounts: [3, 2],
    });
    const parsed = parseTelemetryBlockBuffer(buffer);
    expect(parsed).not.toBeNull();
    expect(parsed?.slotCount).toBe(2);
    expect(parsed?.samplesPerSlot).toBe(3);
    expect(parsed?.stateDim).toBe(2);
    expect(parsed?.actionDim).toBe(1);
    expect(parsed?.fps).toBe(50);
    expect(parsed?.stateNames).toEqual(["shoulder_pan.pos", "gripper.pos"]);
    expect(parsed?.actionNames).toEqual(["shoulder_pan.pos"]);
    expect(Array.from(parsed!.slotTotalFrames)).toEqual([120, 90]);
    expect(Array.from(parsed!.slotSampleCounts)).toEqual([3, 2]);
    expect(parsed?.stateData.length).toBe(12);
    expect(parsed?.actionData[1]).toBeCloseTo(-0.5, 5);
  });

  it("handles zero-dim telemetry blocks without failing", () => {
    const buffer = buildTlb1Buffer({ stateDim: 0, actionDim: 0 });
    const parsed = parseTelemetryBlockBuffer(buffer);
    expect(parsed).not.toBeNull();
    expect(parsed?.stateData.length).toBe(0);
    expect(parsed?.actionData.length).toBe(0);
  });

  it("rejects malformed headers, wrong magic, unaligned offsets, bad JSON, or truncated payloads", () => {
    expect(parseTelemetryBlockBuffer(new ArrayBuffer(16))).toBeNull();
    expect(parseTelemetryBlockBuffer(buildTlb1Buffer({ magic: 0xdeadbeef }))).toBeNull();
    expect(parseTelemetryBlockBuffer(buildTlb1Buffer({ slotCount: 0 }))).toBeNull();
    expect(parseTelemetryBlockBuffer(buildTlb1Buffer({ samplesPerSlot: 0 }))).toBeNull();
    expect(parseTelemetryBlockBuffer(buildTlb1Buffer({ alignOffset: 101 }))).toBeNull();
    expect(parseTelemetryBlockBuffer(buildTlb1Buffer({ alignOffset: 32, metaText: '{"fps":30}' }))).toBeNull();
    expect(parseTelemetryBlockBuffer(buildTlb1Buffer({ metaText: "{invalid-json" }))).toBeNull();
    expect(parseTelemetryBlockBuffer(buildTlb1Buffer({ truncateBytes: 4 }))).toBeNull();
  });
});
