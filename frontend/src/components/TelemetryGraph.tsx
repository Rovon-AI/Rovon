"use client";

import "uplot/dist/uPlot.min.css";
import { Loader2 } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type uPlot from "uplot";
import { fetchEpisodeTelemetry, isAbortError } from "@/lib/api";
import { clampNumber } from "@/lib/clipPlayback";
import { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { EpisodeTelemetryResponse } from "@/types/ticklab";

const TELEMETRY_CACHE_CAPACITY = 64;
const STATE_STROKE_COLOR = "#2563eb";
const ACTION_STROKE_COLOR = "#f97316";
const PLAYHEAD_COLOR = "#ef4444";
const BOUNDARY_COLOR = "#f59e0b";
const DEFAULT_CHART_HEIGHT_PX = 96;

const telemetryCache = new LruCache<string, EpisodeTelemetryResponse>(TELEMETRY_CACHE_CAPACITY);

interface TelemetryGraphProps {
  episodeId: string;
  clipsSignature: string;
  totalFrames: number;
  clipBoundaries: number[];
  playbackStore: PlaybackStore;
  visible: boolean;
}

export const TelemetryGraph = memo(function TelemetryGraph({
  episodeId,
  clipsSignature,
  totalFrames,
  clipBoundaries,
  playbackStore,
  visible,
}: TelemetryGraphProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const mountedSeriesKeyRef = useRef<string>("");
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);

  const playheadFrameRef = useRef<number>(playbackStore.getCurrentFrame());
  const boundariesRef = useRef<number[]>(clipBoundaries);
  const maxFrameRef = useRef<number>(Math.max(1, totalFrames - 1));

  boundariesRef.current = clipBoundaries;

  const cacheKey = episodeId ? `${episodeId}:${clipsSignature}` : "";
  // Why: Start strictly null so SSR and initial client hydration match before LRU cache sync.
  const [telemetry, setTelemetry] = useState<EpisodeTelemetryResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [selectedDim, setSelectedDim] = useState<number>(0);

  // Pull from client LRU cache or fetch on demand with immediate AbortController cleanup.
  useEffect(() => {
    if (!visible || !episodeId || !cacheKey) {
      setIsLoading(false);
      return;
    }

    const cached = telemetryCache.get(cacheKey);
    if (cached) {
      setTelemetry(cached);
      setIsLoading(false);
      setErrorMessage("");
      return;
    }

    const controller = new AbortController();
    setIsLoading(true);
    setErrorMessage("");
    fetchEpisodeTelemetry(episodeId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          telemetryCache.set(cacheKey, res);
          setTelemetry(res);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load telemetry");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [visible, episodeId, cacheKey]);

  const axisCount = useMemo(() => {
    if (!telemetry) {
      return 0;
    }
    return Math.max(
      telemetry.state_axis_names.length,
      telemetry.action_axis_names.length,
      telemetry.state_series.length,
      telemetry.action_series.length,
    );
  }, [telemetry]);

  const activeDim = axisCount > 0 ? clampNumber(selectedDim, 0, axisCount - 1) : 0;

  useEffect(() => {
    if (axisCount > 0 && selectedDim >= axisCount) {
      setSelectedDim(0);
    }
  }, [axisCount, selectedDim]);

  // Tear down uPlot instance only when hidden or unmounted (reused across episodes via setData).
  useEffect(() => {
    if (visible) {
      return;
    }
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = null;
    if (plotRef.current) {
      plotRef.current.destroy();
      plotRef.current = null;
    }
    mountedSeriesKeyRef.current = "";
  }, [visible]);

  useEffect(() => {
    return () => {
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      pointerCleanupRef.current?.();
      pointerCleanupRef.current = null;
      if (plotRef.current) {
        plotRef.current.destroy();
        plotRef.current = null;
      }
      mountedSeriesKeyRef.current = "";
    };
  }, []);

  // Reuse existing uPlot instance with setData()/setScale() across episode & axis changes.
  useEffect(() => {
    if (!visible) {
      return;
    }
    const container = containerRef.current;
    if (!container || !telemetry || telemetry.total_frames <= 0 || axisCount === 0) {
      return;
    }

    const frameCount = telemetry.total_frames;
    const xMax = Math.max(1, frameCount - 1);
    maxFrameRef.current = xMax;
    playheadFrameRef.current = playbackStore.getCurrentFrame();
    boundariesRef.current = telemetry.clip_boundaries;

    const xValues = Array.from({ length: frameCount }, (_, idx) => idx);
    const stateValues = telemetry.state_series[activeDim] ?? null;
    const actionValues = telemetry.action_series[activeDim] ?? null;

    const hasState = Boolean(stateValues && stateValues.length > 0);
    const hasAction = Boolean(actionValues && actionValues.length > 0);
    if (!hasState && !hasAction) {
      return;
    }

    const seriesKey = `${hasState ? "s" : ""}:${hasAction ? "a" : ""}`;
    const seriesConfig: uPlot.Series[] = [{}];
    const alignedData: uPlot.AlignedData = [xValues];

    if (hasState && stateValues) {
      seriesConfig.push({
        label: "state",
        stroke: STATE_STROKE_COLOR,
        width: 1.5,
        spanGaps: true,
        points: { show: false },
      });
      alignedData.push(stateValues);
    }

    if (hasAction && actionValues) {
      seriesConfig.push({
        label: "action",
        stroke: ACTION_STROKE_COLOR,
        width: 1.5,
        dash: [5, 3],
        spanGaps: true,
        points: { show: false },
      });
      alignedData.push(actionValues);
    }

    if (plotRef.current && mountedSeriesKeyRef.current === seriesKey) {
      plotRef.current.setData(alignedData, true);
      plotRef.current.setScale("x", { min: 0, max: xMax });
      return;
    }

    // Schema changed or initial mount: create one uPlot instance cleanly.
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = null;
    if (plotRef.current) {
      plotRef.current.destroy();
      plotRef.current = null;
    }
    mountedSeriesKeyRef.current = "";

    let cancelled = false;

    const drawPlayheadPlugin = (): uPlot.Plugin => ({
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
            for (const boundary of boundariesRef.current) {
              if (boundary > 0 && boundary <= maxFrameRef.current) {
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
            const playheadX = Math.round(u.valToPos(playheadFrameRef.current, "x", true));
            ctx.beginPath();
            ctx.moveTo(playheadX, top);
            ctx.lineTo(playheadX, top + height);
            ctx.stroke();
            ctx.restore();
          },
        ],
      },
    });

    const mountChart = async () => {
      const uplotModule = await import("uplot");
      if (cancelled || !containerRef.current) {
        return;
      }
      const UPlotCtor = uplotModule.default;
      const initialWidth = Math.max(200, container.clientWidth);
      const initialHeight = Math.max(76, container.clientHeight || DEFAULT_CHART_HEIGHT_PX);

      const opts: uPlot.Options = {
        width: initialWidth,
        height: initialHeight,
        padding: [6, 10, 4, 6],
        legend: { show: false },
        cursor: {
          show: true,
          drag: { x: false, y: false, setScale: false },
          points: { show: false },
        },
        scales: {
          x: {
            time: false,
            min: 0,
            max: xMax,
          },
          y: {
            auto: true,
          },
        },
        axes: [
          {
            stroke: "#94a3b8",
            grid: { stroke: "#f1f5f9", width: 1 },
            ticks: { stroke: "#e2e8f0", size: 4 },
            font: "10px ui-monospace, monospace",
            size: 20,
            values: (_u, splits) => splits.map((v) => String(Math.round(v))),
          },
          {
            stroke: "#94a3b8",
            grid: { stroke: "#f1f5f9", width: 1 },
            ticks: { stroke: "#e2e8f0", size: 4 },
            font: "10px ui-monospace, monospace",
            size: 46,
            values: (_u, splits) => splits.map((v) => (Number.isFinite(v) ? v.toFixed(2) : "")),
          },
        ],
        series: seriesConfig,
        plugins: [drawPlayheadPlugin()],
      };

      const plot = new UPlotCtor(opts, alignedData, container);
      plotRef.current = plot;
      mountedSeriesKeyRef.current = seriesKey;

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
      pointerCleanupRef.current = () => {
        over.removeEventListener("pointerdown", onPointerDown);
        over.removeEventListener("pointermove", onPointerMove);
        over.removeEventListener("pointerup", onPointerEnd);
        over.removeEventListener("pointercancel", onPointerEnd);
      };

      const resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !plotRef.current) {
          return;
        }
        const nextWidth = Math.floor(entry.contentRect.width);
        const nextHeight = Math.max(76, Math.floor(entry.contentRect.height));
        if (nextWidth > 40) {
          plotRef.current.setSize({ width: nextWidth, height: nextHeight });
        }
      });
      resizeObserver.observe(container);
      resizeObserverRef.current = resizeObserver;
    };

    void mountChart();

    return () => {
      cancelled = true;
    };
  }, [visible, telemetry, activeDim, axisCount, playbackStore]);

  // 60fps canvas playhead redraw driven directly by PlaybackStore (zero React re-renders).
  useEffect(() => {
    if (!visible) {
      return;
    }
    return playbackStore.subscribeFrame((frame) => {
      playheadFrameRef.current = frame;
      plotRef.current?.redraw(false, false);
    });
  }, [visible, playbackStore]);

  if (!visible) {
    return null;
  }

  const showEmptyOverlay = axisCount === 0 && !isLoading;

  return (
    <section
      aria-label="Telemetry waveform graph"
      className="flex shrink-0 flex-col border-t border-slate-200 bg-white"
    >
      <div className="flex h-8 items-center justify-between gap-2 border-b border-slate-100 px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-3 text-xs">
          <span className="font-semibold tracking-tight text-slate-700">Telemetry</span>
          <span className="flex items-center gap-1 text-[11px] text-slate-500">
            <span className="inline-block h-0.5 w-3 bg-blue-600" />
            <span>state</span>
          </span>
          <span className="flex items-center gap-1 text-[11px] text-slate-500">
            <span className="inline-block h-0.5 w-3 border-t-2 border-dashed border-orange-500" />
            <span>action</span>
          </span>
          {isLoading && <Loader2 className="h-3 w-3 animate-spin text-slate-400" />}
        </div>

        <div className="flex items-center gap-2">
          {errorMessage && (
            <span title={errorMessage} className="max-w-40 truncate text-[11px] text-rose-600">
              {errorMessage}
            </span>
          )}
          {axisCount > 0 && (
            <select
              aria-label="Telemetry axis selector"
              value={activeDim}
              onChange={(event) => setSelectedDim(Number(event.target.value))}
              className="h-6 max-w-44 cursor-pointer truncate rounded border border-slate-200 bg-slate-50 px-1.5 font-mono text-[11px] text-slate-700 outline-none hover:bg-slate-100"
            >
              {Array.from({ length: axisCount }).map((_, idx) => {
                const stateLabel = telemetry?.state_axis_names[idx];
                const actionLabel = telemetry?.action_axis_names[idx];
                const label = stateLabel ?? actionLabel ?? `axis_${idx}`;
                return (
                  <option key={idx} value={idx}>
                    [{idx}] {label}
                  </option>
                );
              })}
            </select>
          )}
        </div>
      </div>

      <div className="relative h-24 w-full min-w-0 overflow-hidden sm:h-28">
        <div ref={containerRef} className="h-full w-full min-w-0 overflow-hidden" />
        {showEmptyOverlay && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-white text-xs text-slate-400">
            {episodeId ? "No state / action telemetry available" : "Select an episode"}
          </div>
        )}
      </div>
    </section>
  );
});
