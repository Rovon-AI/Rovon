import type { EpisodeTelemetryResponse } from "@/types/ticklab";

export const TELEMETRY_VALUE_DECIMALS = 3;
export const TELEMETRY_EMPTY_VALUE = "—";

// High-contrast palette cycled deterministically by dimension index for multi-axis plotting.
export const AXIS_COLORS: readonly string[] = [
  "#2563eb",
  "#ea580c",
  "#059669",
  "#7c3aed",
  "#db2777",
  "#0891b2",
  "#ca8a04",
  "#4f46e5",
  "#dc2626",
  "#0d9488",
  "#9333ea",
  "#65a30d",
];

export type TelemetryReadoutMode = "all" | "plotted";

export interface TelemetryAxisMeta {
  index: number;
  label: string;
  stateName: string | null;
  actionName: string | null;
  hasState: boolean;
  hasAction: boolean;
  color: string;
}

export function getAxisColor(dimIndex: number): string {
  const safeIndex = Math.abs(Math.trunc(dimIndex)) % AXIS_COLORS.length;
  return AXIS_COLORS[safeIndex] ?? AXIS_COLORS[0];
}

export function extractTelemetryAxes(
  telemetry: EpisodeTelemetryResponse | null,
): TelemetryAxisMeta[] {
  if (!telemetry) {
    return [];
  }
  const axisCount = Math.max(
    telemetry.state_axis_names.length,
    telemetry.action_axis_names.length,
    telemetry.state_series.length,
    telemetry.action_series.length,
  );
  if (axisCount <= 0) {
    return [];
  }

  return Array.from({ length: axisCount }, (_, idx) => {
    const stateName = telemetry.state_axis_names[idx] ?? null;
    const actionName = telemetry.action_axis_names[idx] ?? null;
    const hasState = Boolean(telemetry.state_series[idx]?.length);
    const hasAction = Boolean(telemetry.action_series[idx]?.length);
    return {
      index: idx,
      label: stateName ?? actionName ?? `axis_${idx}`,
      stateName,
      actionName,
      hasState,
      hasAction,
      color: getAxisColor(idx),
    };
  });
}

export function formatTelemetryValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return TELEMETRY_EMPTY_VALUE;
  }
  return value.toFixed(TELEMETRY_VALUE_DECIMALS);
}

export function toggleDimensionSelection(
  selected: readonly number[],
  dim: number,
): number[] {
  if (selected.includes(dim)) {
    return selected.filter((item) => item !== dim);
  }
  return [...selected, dim].sort((a, b) => a - b);
}
