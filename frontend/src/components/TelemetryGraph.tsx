"use client";

import "uplot/dist/uPlot.min.css";
import { Loader2 } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type uPlot from "uplot";
import { TelemetryAxisPicker } from "@/components/TelemetryAxisPicker";
import { TelemetryValueStrip } from "@/components/TelemetryValueStrip";
import { fetchEpisodeTelemetry, isAbortError } from "@/lib/api";
import { clampNumber } from "@/lib/clipPlayback";
import { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import {
  extractTelemetryAxes,
  formatTelemetryValue,
  type TelemetryAxisMeta,
  type TelemetryReadoutMode,
  toggleDimensionSelection,
} from "@/lib/telemetry";
import type { ScrubTelemetrySnapshot, TelemetryBlockStore } from "@/lib/telemetryBlockStore";
import { useResolvedTheme } from "@/lib/theme";
import type { EpisodeTelemetryResponse } from "@/types/ticklab";

const TELEMETRY_CACHE_CAPACITY = 64;
const PLAYHEAD_COLOR = "#ef4444";
const BOUNDARY_COLOR = "#f59e0b";
const DEFAULT_CHART_HEIGHT_PX = 96;

const telemetryCache = new LruCache<string, EpisodeTelemetryResponse>(TELEMETRY_CACHE_CAPACITY);

type TelemetryPlotSource = EpisodeTelemetryResponse & { x_values?: number[] };

function writeReadoutNodes(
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

function buildPlotAlignedData(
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

interface TelemetryGraphProps {
  episodeId: string;
  clipsSignature: string;
  totalFrames: number;
  clipBoundaries: number[];
  playbackStore: PlaybackStore;
  telemetryBlockStore?: TelemetryBlockStore;
  visible: boolean;
}

function TelemetryGraphInner({
  episodeId,
  clipsSignature,
  totalFrames,
  clipBoundaries,
  playbackStore,
  telemetryBlockStore,
  visible,
}: TelemetryGraphProps) {
  const resolvedTheme = useResolvedTheme();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);
  const mountedSeriesKeyRef = useRef<string>("");
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);

  const playheadFrameRef = useRef<number>(playbackStore.getCurrentFrame());
  const boundariesRef = useRef<number[]>(clipBoundaries);
  const maxFrameRef = useRef<number>(Math.max(1, totalFrames - 1));
  const visibleRef = useRef<boolean>(visible);
  visibleRef.current = visible;

  const stateValueNodesRef = useRef<Map<number, HTMLSpanElement>>(new Map());
  const actionValueNodesRef = useRef<Map<number, HTMLSpanElement>>(new Map());

  boundariesRef.current = clipBoundaries;

  const cacheKey = episodeId ? `${episodeId}:${clipsSignature}` : "";
  // Why: Start strictly null so SSR and initial client hydration match before LRU cache sync.
  const [telemetry, setTelemetry] = useState<EpisodeTelemetryResponse | null>(null);
  const [scrubPreviewFallback, setScrubPreviewFallback] = useState<ScrubTelemetrySnapshot | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [selectedDims, setSelectedDims] = useState<number[]>([0]);
  const [readoutMode, setReadoutMode] = useState<TelemetryReadoutMode>("all");

  const activeTelemetry: TelemetryPlotSource | null = scrubPreviewFallback ?? telemetry;
  const telemetryRef = useRef<EpisodeTelemetryResponse | null>(null);
  telemetryRef.current = telemetry;
  const activeTelemetryRef = useRef<TelemetryPlotSource | null>(null);
  activeTelemetryRef.current = activeTelemetry;

  const registerStateNode = useCallback((dim: number, node: HTMLSpanElement | null) => {
    if (node) {
      stateValueNodesRef.current.set(dim, node);
    } else {
      stateValueNodesRef.current.delete(dim);
    }
  }, []);

  const registerActionNode = useCallback((dim: number, node: HTMLSpanElement | null) => {
    if (node) {
      actionValueNodesRef.current.set(dim, node);
    } else {
      actionValueNodesRef.current.delete(dim);
    }
  }, []);

  // Mutate numeric value spans directly on 60fps playhead ticks without triggering React renders.
  const syncReadoutDom = useCallback((frame: number) => {
    const currentTelemetry = activeTelemetryRef.current;
    if (!currentTelemetry || currentTelemetry.total_frames <= 0) {
      stateValueNodesRef.current.forEach((node) => {
        node.textContent = formatTelemetryValue(null);
      });
      actionValueNodesRef.current.forEach((node) => {
        node.textContent = formatTelemetryValue(null);
      });
      return;
    }

    const maxFrame = Math.max(0, currentTelemetry.total_frames - 1);
    const frameIndex = clampNumber(Math.round(frame), 0, maxFrame);
    writeReadoutNodes(
      stateValueNodesRef.current,
      currentTelemetry.state_series,
      frameIndex,
      currentTelemetry.total_frames,
    );
    writeReadoutNodes(
      actionValueNodesRef.current,
      currentTelemetry.action_series,
      frameIndex,
      currentTelemetry.total_frames,
    );
  }, []);

  const destroyPlot = useCallback(() => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = null;
    if (plotRef.current) {
      plotRef.current.destroy();
      plotRef.current = null;
    }
    mountedSeriesKeyRef.current = "";
  }, []);

  // Pull from client LRU cache or fetch on demand with immediate AbortController cleanup.
  useEffect(() => {
    if (!episodeId || !cacheKey) {
      setTelemetry(null);
      setScrubPreviewFallback(null);
      setErrorMessage("");
      setIsLoading(false);
      return;
    }
    if (!visible) {
      setIsLoading(false);
      return;
    }

    const cached = telemetryCache.get(cacheKey);
    if (cached) {
      setScrubPreviewFallback(null);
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
          setScrubPreviewFallback(null);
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

  const axes = useMemo(() => extractTelemetryAxes(activeTelemetry), [activeTelemetry]);
  const axisCount = axes.length;
  const selectedSet = useMemo(() => new Set(selectedDims), [selectedDims]);

  useEffect(() => {
    if (axisCount <= 0) {
      return;
    }
    setSelectedDims((prev) => {
      const valid = prev.filter((dim) => dim >= 0 && dim < axisCount);
      if (valid.length === prev.length) {
        return prev;
      }
      return valid.length > 0 ? valid : [0];
    });
  }, [axisCount]);

  const plottedAxes = useMemo(
    () => axes.filter((axis) => selectedSet.has(axis.index) && (axis.hasState || axis.hasAction)),
    [axes, selectedSet],
  );
  const plottedAxesRef = useRef<TelemetryAxisMeta[]>(plottedAxes);
  plottedAxesRef.current = plottedAxes;

  const readoutAxes = useMemo(
    () => (readoutMode === "all" ? axes : axes.filter((axis) => selectedSet.has(axis.index))),
    [axes, readoutMode, selectedSet],
  );
  const hasAnyState = useMemo(() => axes.some((axis) => axis.hasState), [axes]);
  const hasAnyAction = useMemo(() => axes.some((axis) => axis.hasAction), [axes]);

  const applyTelemetryToMountedPlot = useCallback(
    (source: TelemetryPlotSource): boolean => {
      const plot = plotRef.current;
      if (!plot || source.total_frames <= 0 || plottedAxesRef.current.length === 0) {
        return false;
      }
      const { xMax, alignedData, seriesKey } = buildPlotAlignedData(
        source,
        plottedAxesRef.current,
      );
      if (alignedData.length <= 1 || mountedSeriesKeyRef.current !== seriesKey) {
        return false;
      }
      activeTelemetryRef.current = source;
      maxFrameRef.current = xMax;
      playheadFrameRef.current = 0;
      boundariesRef.current = source.clip_boundaries;
      plot.setData(alignedData, true);
      plot.setScale("x", { min: 0, max: xMax });
      syncReadoutDom(0);
      return true;
    },
    [syncReadoutDom],
  );

  // Subscribe to 100-episode binary telemetry block store for 0-rerender arrow-key scrub graph updates.
  useEffect(() => {
    if (!telemetryBlockStore) {
      return;
    }
    return telemetryBlockStore.subscribeScrub((scrubPayload) => {
      if (scrubPayload === null) {
        setScrubPreviewFallback(null);
        const settled = telemetryRef.current;
        if (settled && visibleRef.current) {
          activeTelemetryRef.current = settled;
          applyTelemetryToMountedPlot(settled);
        }
        return;
      }
      if (!visibleRef.current) {
        return;
      }
      if (!applyTelemetryToMountedPlot(scrubPayload)) {
        setScrubPreviewFallback(scrubPayload);
      }
    });
  }, [telemetryBlockStore, applyTelemetryToMountedPlot]);

  const handleToggleAxis = useCallback((dim: number) => {
    setSelectedDims((prev) => toggleDimensionSelection(prev, dim));
  }, []);

  const handleSelectAllAxes = useCallback(() => {
    setSelectedDims(axes.map((axis) => axis.index));
  }, [axes]);

  const handleClearAllAxes = useCallback(() => {
    setSelectedDims([]);
  }, []);

  // Tear down uPlot instance only when hidden or unmounted (reused across episodes via setData).
  useEffect(() => {
    if (!visible) {
      destroyPlot();
    }
  }, [visible, destroyPlot]);

  useEffect(() => {
    return () => {
      destroyPlot();
    };
  }, [destroyPlot]);

  // Reuse existing uPlot instance with setData()/setScale() across episode changes;
  // recreate series cleanly when the plotted axis subset changes.
  useEffect(() => {
    if (!visible) {
      return;
    }
    const container = containerRef.current;
    if (!container || !activeTelemetry || activeTelemetry.total_frames <= 0 || plottedAxes.length === 0) {
      destroyPlot();
      return;
    }

    maxFrameRef.current = Math.max(1, activeTelemetry.total_frames - 1);
    playheadFrameRef.current = playbackStore.getCurrentFrame();
    boundariesRef.current = activeTelemetry.clip_boundaries;

    const { xMax, seriesConfig, alignedData, seriesKey } = buildPlotAlignedData(
      activeTelemetry,
      plottedAxes,
    );

    if (alignedData.length <= 1) {
      destroyPlot();
      return;
    }

    const mountKey = `${resolvedTheme}|${seriesKey}`;
    if (plotRef.current && mountedSeriesKeyRef.current === mountKey) {
      plotRef.current.setData(alignedData, true);
      plotRef.current.setScale("x", { min: 0, max: xMax });
      return;
    }

    // Schema changed or initial mount: create one uPlot instance cleanly.
    destroyPlot();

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

      const isDarkTheme = resolvedTheme === "dark";
      const axisStroke = isDarkTheme ? "#a1a1aa" : "#94a3b8";
      const gridStroke = isDarkTheme ? "#262626" : "#f1f5f9";
      const tickStroke = isDarkTheme ? "#404040" : "#e2e8f0";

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
        series: seriesConfig,
        plugins: [drawPlayheadPlugin()],
      };

      const plot = new UPlotCtor(opts, alignedData, container);
      plotRef.current = plot;
      mountedSeriesKeyRef.current = mountKey;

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
  }, [visible, activeTelemetry, plottedAxes, playbackStore, destroyPlot, resolvedTheme]);

  // Immediately populate readout spans whenever telemetry or readout filter changes while paused.
  useEffect(() => {
    if (!visible) {
      return;
    }
    syncReadoutDom(playbackStore.getCurrentFrame());
  }, [visible, activeTelemetry, readoutAxes, syncReadoutDom, playbackStore]);

  // 60fps canvas playhead & numeric readout updates driven directly by PlaybackStore.
  useEffect(() => {
    if (!visible) {
      return;
    }
    return playbackStore.subscribeFrame((frame) => {
      playheadFrameRef.current = frame;
      plotRef.current?.redraw(false, false);
      syncReadoutDom(frame);
    });
  }, [visible, playbackStore, syncReadoutDom]);

  if (!visible) {
    return null;
  }

  const emptyMessage = isLoading
    ? ""
    : axisCount === 0
      ? episodeId
        ? "No state / action telemetry available"
        : "Select an episode"
      : plottedAxes.length === 0
        ? "Select one or more axes to plot"
        : "";

  return (
    <section
      aria-label="Telemetry waveform graph"
      className="flex shrink-0 flex-col border-t border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900"
    >
      <div className="flex h-8 items-center justify-between gap-2 border-b border-slate-100 px-3 sm:px-4 dark:border-neutral-800">
        <div className="flex min-w-0 flex-1 items-center gap-3 text-xs">
          <span className="shrink-0 font-semibold tracking-tight text-slate-700 dark:text-neutral-200">Telemetry</span>
          {hasAnyState && (
            <span className="hidden shrink-0 items-center gap-1 text-[11px] text-slate-500 sm:flex dark:text-neutral-400">
              <span className="inline-block h-0.5 w-3 bg-slate-600 dark:bg-neutral-300" />
              <span>state</span>
            </span>
          )}
          {hasAnyAction && (
            <span className="hidden shrink-0 items-center gap-1 text-[11px] text-slate-500 sm:flex dark:text-neutral-400">
              <span className="inline-block h-0.5 w-3 border-t-2 border-dashed border-slate-400 dark:border-neutral-500" />
              <span>action</span>
            </span>
          )}
          {isLoading && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-slate-400 dark:text-neutral-500" />}
          {errorMessage && (
            <span title={errorMessage} className="min-w-0 truncate text-[11px] text-rose-600 dark:text-rose-400">
              {errorMessage}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div
            role="group"
            aria-label="Live value display scope"
            className="inline-flex h-6 items-center rounded-md border border-slate-200 bg-slate-50 p-0.5 text-[11px] dark:border-neutral-700 dark:bg-neutral-950"
          >
            <button
              type="button"
              disabled={axisCount === 0}
              onClick={() => setReadoutMode("all")}
              aria-pressed={readoutMode === "all"}
              title="すべての次元の現在値を表示"
              className={`cursor-pointer rounded px-1.5 py-0.5 leading-none transition-colors disabled:cursor-default disabled:opacity-50 ${
                readoutMode === "all"
                  ? "bg-white font-medium text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
                  : "text-slate-500 hover:text-slate-800 dark:text-neutral-400 dark:hover:text-neutral-100"
              }`}
            >
              All
            </button>
            <button
              type="button"
              disabled={axisCount === 0}
              onClick={() => setReadoutMode("plotted")}
              aria-pressed={readoutMode === "plotted"}
              title="グラフ表示中の軸の現在値のみ表示"
              className={`cursor-pointer rounded px-1.5 py-0.5 leading-none transition-colors disabled:cursor-default disabled:opacity-50 ${
                readoutMode === "plotted"
                  ? "bg-white font-medium text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
                  : "text-slate-500 hover:text-slate-800 dark:text-neutral-400 dark:hover:text-neutral-100"
              }`}
            >
              Graph
            </button>
          </div>

          <TelemetryAxisPicker
            axes={axes}
            selectedSet={selectedSet}
            onToggleAxis={handleToggleAxis}
            onSelectAll={handleSelectAllAxes}
            onClearAll={handleClearAllAxes}
          />
        </div>
      </div>

      <TelemetryValueStrip
        axes={readoutAxes}
        plottedSet={selectedSet}
        isLoading={isLoading}
        onToggleAxis={handleToggleAxis}
        onRegisterStateNode={registerStateNode}
        onRegisterActionNode={registerActionNode}
      />

      <div className="relative h-24 w-full min-w-0 overflow-hidden sm:h-28">
        <div ref={containerRef} className="h-full w-full min-w-0 overflow-hidden" />
        {emptyMessage && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-white text-xs text-slate-400 dark:bg-neutral-900 dark:text-neutral-500">
            {emptyMessage}
          </div>
        )}
      </div>
    </section>
  );
}

export const TelemetryGraph = memo(TelemetryGraphInner);
TelemetryGraph.displayName = "TelemetryGraph";
