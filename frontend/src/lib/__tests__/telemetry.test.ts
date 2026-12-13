import { describe, expect, it } from "vitest";
import {
  AXIS_COLORS,
  extractTelemetryAxes,
  formatTelemetryValue,
  getAxisColor,
  TELEMETRY_EMPTY_VALUE,
  toggleDimensionSelection,
} from "@/lib/telemetry";
import type { EpisodeTelemetryResponse } from "@/types/rovon";

describe("telemetry helpers", () => {
  it("cycles axis palette deterministically even for negative or wrapped indices", () => {
    expect(getAxisColor(0)).toBe(AXIS_COLORS[0]);
    expect(getAxisColor(AXIS_COLORS.length)).toBe(AXIS_COLORS[0]);
    expect(getAxisColor(-1)).toBe(AXIS_COLORS[1]);
  });

  it("extracts axis metadata across asymmetric state/action series", () => {
    expect(extractTelemetryAxes(null)).toEqual([]);

    const telemetry: EpisodeTelemetryResponse = {
      episode_id: "ep-1",
      fps: 30,
      total_frames: 2,
      clip_boundaries: [0],
      state_axis_names: ["shoulder_pan.pos"],
      action_axis_names: ["shoulder_pan.pos", "gripper.pos"],
      state_series: [[0.1, 0.2]],
      action_series: [[0.15, 0.25], [], [0.5, 0.6]],
    };

    const axes = extractTelemetryAxes(telemetry);
    expect(axes).toHaveLength(3);
    expect(axes[0]).toMatchObject({
      index: 0,
      label: "shoulder_pan.pos",
      hasState: true,
      hasAction: true,
    });
    expect(axes[1]).toMatchObject({
      index: 1,
      label: "gripper.pos",
      stateName: null,
      actionName: "gripper.pos",
      hasState: false,
      hasAction: false,
    });
    expect(axes[2]).toMatchObject({
      index: 2,
      label: "axis_2",
      hasState: false,
      hasAction: true,
    });
  });

  it("formats finite numbers to fixed decimals and rejects non-finite values", () => {
    expect(formatTelemetryValue(1.23456)).toBe("1.235");
    expect(formatTelemetryValue(0)).toBe("0.000");
    expect(formatTelemetryValue(null)).toBe(TELEMETRY_EMPTY_VALUE);
    expect(formatTelemetryValue(undefined)).toBe(TELEMETRY_EMPTY_VALUE);
    expect(formatTelemetryValue(Number.NaN)).toBe(TELEMETRY_EMPTY_VALUE);
    expect(formatTelemetryValue(Number.POSITIVE_INFINITY)).toBe(TELEMETRY_EMPTY_VALUE);
  });

  it("toggles dimensions immutably in ascending numeric order", () => {
    const initial = [1, 4];
    expect(toggleDimensionSelection(initial, 2)).toEqual([1, 2, 4]);
    expect(toggleDimensionSelection(initial, 4)).toEqual([1]);
    expect(initial).toEqual([1, 4]);
  });
});
