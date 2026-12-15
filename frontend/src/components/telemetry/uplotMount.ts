import type uPlot from "uplot";
import { clampNumber } from "@/lib/clipPlayback";
import type { PlaybackStore } from "@/lib/playbackStore";
import { formatTelemetryValue, type TelemetryAxisMeta } from "@/lib/telemetry";
import type { EpisodeTelemetryResponse } from "@/types/rovon";

const PLAYHEAD_COLOR = "#ef4444";
const BOUNDARY_COLOR = "#f59e0b";
export const DEFAULT_CHART_HEIGHT_PX = 96;

export type TelemetryPlotSource = EpisodeTelemetryResponse & { x_values?: number[] };

export function writeReadoutNodes(
  nodes: Map<number, HTMLSpanElement>,
  seriesList: Array<Array<number | null>>,
  frameIndex: number,
  totalFrames: number,
): void {
  const maxFrame = Math.max(0, totalFrames - 1);
  nodes.forEach((node, dim) => {
    const series = seriesList[dim];
    if (!series || series.length === 0) {
      node.textContent = formatTelemetryValue(null);
      return;
    }
    const sampleIdx =
      series.length === totalFrames
        ? frameIndex
        : Math.round((frameIndex / Math.max(1, maxFrame)) * (series.length - 1));
    const clampedIdx = clampNumber(sampleIdx, 0, series.length - 1);
    node.textContent = formatTelemetryValue(series[clampedIdx]);
  });
}

export function buildPlotAlignedData(
  source: TelemetryPlotSource,
  plottedAxes: readonly TelemetryAxisMeta[],
): {
  xMax: number;
  seriesConfig: uPlot.Series[];
  alignedData: uPlot.AlignedData;
  seriesKey: string;
} {
  const xMax = Math.max(1, source.total_frames - 1);
  const xValues =
    source.x_values && source.x_values.length > 0
      ? source.x_values
      : Array.from({ length: source.total_frames }, (_, idx) => idx);
  const seriesConfig: uPlot.Series[] = [{}];
  const alignedData: uPlot.AlignedData = [xValues];
  const keyParts: string[] = [];

  for (const axis of plottedAxes) {
    const stateValues = axis.hasState ? source.state_series[axis.index] : null;
    const actionValues = axis.hasAction ? source.action_series[axis.index] : null;
    const hasS = Boolean(stateValues && stateValues.length > 0);
    const hasA = Boolean(actionValues && actionValues.length > 0);

    if (hasS && stateValues) {
      seriesConfig.push({
        label: `${axis.label} (state)`,
        stroke: axis.color,
        width: 1.75,
        spanGaps: true,
        points: { show: false },
      });
      alignedData.push(stateValues);
    }

    if (hasA && actionValues) {
      seriesConfig.push({
        label: `${axis.label} (action)`,
        stroke: axis.color,
        width: 1.5,
        dash: [5, 3],
        alpha: 0.78,
        spanGaps: true,
        points: { show: false },
      });
      alignedData.push(actionValues);
    }

    if (hasS || hasA) {
      keyParts.push(`${axis.index}:${hasS ? "s" : ""}${hasA ? "a" : ""}`);
    }
  }

  return {
    xMax,
    seriesConfig,
    alignedData,
    seriesKey: keyParts.join(","),
  };
}

export function createPlayheadPlugin(params: {
  boundariesRef: { current: number[] };
  maxFrameRef: { current: number };
  playheadFrameRef: { current: number };
}): uPlot.Plugin {
  return {
    hooks: {
      draw: [
        (u: uPlot) => {
          const { ctx } = u;
          const { left, top, width, height } = u.bbox;
          const pxRatio = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

          ctx.save();
          ctx.beginPath();
          ctx.rect(left, top, width, height);
          ctx.clip();

          ctx.strokeStyle = BOUNDARY_COLOR;
          ctx.lineWidth = Math.max(1, 1.5 * pxRatio);
          ctx.setLineDash([4 * pxRatio, 3 * pxRatio]);
          for (const boundary of params.boundariesRef.current) {
            if (boundary > 0 && boundary <= params.maxFrameRef.current) {
              const bx = Math.round(u.valToPos(boundary, "x", true));
              ctx.beginPath();
              ctx.moveTo(bx, top);
              ctx.lineTo(bx, top + height);
              ctx.stroke();
            }
          }

          ctx.setLineDash([]);
          ctx.strokeStyle = PLAYHEAD_COLOR;
          ctx.lineWidth = Math.max(1.5, 2 * pxRatio);
          const playheadX = Math.round(u.valToPos(params.playheadFrameRef.current, "x", true));
          ctx.beginPath();
          ctx.moveTo(playheadX, top);
          ctx.lineTo(playheadX, top + height);
          ctx.stroke();
          ctx.restore();
        },
      ],
    },
  };
}

export function createTelemetryUplotOptions(params: {
  width: number;
  height: number;
  xMax: number;
  resolvedTheme: "light" | "dark";
  seriesConfig: uPlot.Series[];
  playheadPlugin: uPlot.Plugin;
}): uPlot.Options {
  const isDarkTheme = params.resolvedTheme === "dark";
  const axisStroke = isDarkTheme ? "#a1a1aa" : "#94a3b8";
  const gridStroke = isDarkTheme ? "#262626" : "#f1f5f9";
  const tickStroke = isDarkTheme ? "#404040" : "#e2e8f0";

  return {
    width: params.width,
    height: params.height,
    padding: [6, 10, 4, 6],
    legend: { show: false },
    cursor: {
      show: true,
      drag: { x: false, y: false, setScale: false },
      points: { show: false },
    },
    scales: {
      x: { time: false, min: 0, max: params.xMax },
      y: { auto: true },
    },
    axes: [
      {
        stroke: axisStroke,
        grid: { stroke: gridStroke, width: 1 },
        ticks: { stroke: tickStroke, size: 4 },
        font: "10px ui-monospace, monospace",
        size: 20,
        values: (_u, splits) => splits.map((v) => String(Math.round(v))),
      },
      {
        stroke: axisStroke,
        grid: { stroke: gridStroke, width: 1 },
        ticks: { stroke: tickStroke, size: 4 },
        font: "10px ui-monospace, monospace",
        size: 46,
        values: (_u, splits) => splits.map((v) => (Number.isFinite(v) ? v.toFixed(2) : "")),
      },
    ],
    series: params.seriesConfig,
    plugins: [params.playheadPlugin],
  };
}

export function attachPlotPointerScrub(plot: uPlot, playbackStore: PlaybackStore): () => void {
  const over = plot.over;
  over.style.touchAction = "none";
  over.style.cursor = "ew-resize";

  let isScrubbing = false;
  const seekAtClientX = (clientX: number) => {
    const rect = over.getBoundingClientRect();
    if (rect.width <= 0) {
      return;
    }
    const cssX = clampNumber(clientX - rect.left, 0, rect.width);
    const frameVal = plot.posToVal(cssX, "x");
    if (Number.isFinite(frameVal)) {
      playbackStore.seekToFrame(Math.round(frameVal));
    }
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === "mouse") {
      return;
    }
    isScrubbing = true;
    over.setPointerCapture(event.pointerId);
    seekAtClientX(event.clientX);
  };
  const onPointerMove = (event: PointerEvent) => {
    if (!isScrubbing) {
      return;
    }
    seekAtClientX(event.clientX);
  };
  const onPointerEnd = (event: PointerEvent) => {
    if (!isScrubbing) {
      return;
    }
    isScrubbing = false;
    if (over.hasPointerCapture(event.pointerId)) {
      over.releasePointerCapture(event.pointerId);
    }
  };

  over.addEventListener("pointerdown", onPointerDown);
  over.addEventListener("pointermove", onPointerMove);
  over.addEventListener("pointerup", onPointerEnd);
  over.addEventListener("pointercancel", onPointerEnd);
  return () => {
    over.removeEventListener("pointerdown", onPointerDown);
    over.removeEventListener("pointermove", onPointerMove);
    over.removeEventListener("pointerup", onPointerEnd);
    over.removeEventListener("pointercancel", onPointerEnd);
  };
}
