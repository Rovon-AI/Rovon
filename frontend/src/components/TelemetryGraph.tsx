import "uplot/dist/uPlot.min.css";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type uPlot from "uplot";
import { TelemetryGraphHeader } from "@/components/telemetry/TelemetryGraphHeader";
import {
  attachPlotPointerScrub,
  buildPlotAlignedData,
  createPlayheadPlugin,
  createTelemetryUplotOptions,
  DEFAULT_CHART_HEIGHT_PX,
  type TelemetryPlotSource,
  writeReadoutNodes,
} from "@/components/telemetry/uplotMount";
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
import type { EpisodeTelemetryResponse } from "@/types/rovon";

const TELEMETRY_CACHE_CAPACITY = 64;

export interface TelemetryPlotInsets {
  left: number;
  right: number;
}

interface TelemetryGraphProps {
  episodeId: string;
  clipsSignature: string;
  totalFrames: number;
  clipBoundaries: number[];
  playbackStore: PlaybackStore;
  telemetryBlockStore?: TelemetryBlockStore;
  visible: boolean;
  onPlotInsetsChange?: (insets: TelemetryPlotInsets | null) => void;
}

function TelemetryGraphInner({
  episodeId,
  clipsSignature,
  totalFrames,
  clipBoundaries,
  playbackStore,
  telemetryBlockStore,
  visible,
  onPlotInsetsChange,
}: TelemetryGraphProps) {
  const onPlotInsetsChangeRef = useRef(onPlotInsetsChange);
  onPlotInsetsChangeRef.current = onPlotInsetsChange;
  const lastEmittedInsetsRef = useRef<string>("");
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
  boundariesRef.current = clipBoundaries;

  const stateValueNodesRef = useRef<Map<number, HTMLSpanElement>>(new Map());
  const actionValueNodesRef = useRef<Map<number, HTMLSpanElement>>(new Map());
  const telemetryCacheRef = useRef<LruCache<string, EpisodeTelemetryResponse> | null>(null);
  if (telemetryCacheRef.current === null) {
    telemetryCacheRef.current = new LruCache(TELEMETRY_CACHE_CAPACITY);
  }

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
    if (node) stateValueNodesRef.current.set(dim, node);
    else stateValueNodesRef.current.delete(dim);
  }, []);

  const registerActionNode = useCallback((dim: number, node: HTMLSpanElement | null) => {
    if (node) actionValueNodesRef.current.set(dim, node);
    else actionValueNodesRef.current.delete(dim);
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

  const emitPlotInsets = useCallback((plot: uPlot | null) => {
    const cb = onPlotInsetsChangeRef.current;
    if (!cb) return;
    if (!plot || !plot.bbox || plot.bbox.width <= 0 || plot.width <= 0) {
      if (lastEmittedInsetsRef.current !== "null") {
        lastEmittedInsetsRef.current = "null";
        cb(null);
      }
      return;
    }
    const pxRatio = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const left = Math.max(0, Math.round(plot.bbox.left / pxRatio));
    const plotWidth = Math.max(0, plot.bbox.width / pxRatio);
    const right = Math.max(0, Math.round(plot.width - left - plotWidth));
    const key = `${left}:${right}`;
    if (lastEmittedInsetsRef.current !== key) {
      lastEmittedInsetsRef.current = key;
      cb({ left, right });
    }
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
    emitPlotInsets(null);
  }, [emitPlotInsets]);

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

    const cache = telemetryCacheRef.current;
    if (!cache) {
      return;
    }
    const cached = cache.get(cacheKey);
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
          cache.set(cacheKey, res);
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
    if (axisCount <= 0) return;
    setSelectedDims((prev) => {
      const valid = prev.filter((dim) => dim >= 0 && dim < axisCount);
      if (valid.length === prev.length) return prev;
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
      const { xMax, alignedData, seriesKey } = buildPlotAlignedData(source, plottedAxesRef.current);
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

  useEffect(() => {
    if (!telemetryBlockStore) return;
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
      if (!visibleRef.current) return;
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

  useEffect(() => {
    if (!visible) destroyPlot();
  }, [visible, destroyPlot]);

  useEffect(() => () => destroyPlot(), [destroyPlot]);

  useEffect(() => {
    if (!visible) return;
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

    destroyPlot();
    let cancelled = false;
    const mountChart = async () => {
      const uplotModule = await import("uplot");
      if (cancelled || !containerRef.current) return;
      const UPlotCtor = uplotModule.default;
      const opts = createTelemetryUplotOptions({
        width: Math.max(200, container.clientWidth),
        height: Math.max(76, container.clientHeight || DEFAULT_CHART_HEIGHT_PX),
        xMax,
        resolvedTheme,
        seriesConfig,
        playheadPlugin: createPlayheadPlugin({ boundariesRef, maxFrameRef, playheadFrameRef }),
      });

      const plot = new UPlotCtor(opts, alignedData, container);
      plotRef.current = plot;
      mountedSeriesKeyRef.current = mountKey;
      pointerCleanupRef.current = attachPlotPointerScrub(plot, playbackStore);
      emitPlotInsets(plot);

      const resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !plotRef.current) return;
        const nextWidth = Math.floor(entry.contentRect.width);
        const nextHeight = Math.max(76, Math.floor(entry.contentRect.height));
        if (nextWidth > 40) {
          plotRef.current.setSize({ width: nextWidth, height: nextHeight });
          emitPlotInsets(plotRef.current);
        }
      });
      resizeObserver.observe(container);
      resizeObserverRef.current = resizeObserver;
    };

    void mountChart();
    return () => {
      cancelled = true;
    };
  }, [visible, activeTelemetry, plottedAxes, playbackStore, destroyPlot, resolvedTheme, emitPlotInsets]);

  useEffect(() => {
    if (visible) syncReadoutDom(playbackStore.getCurrentFrame());
  }, [visible, activeTelemetry, readoutAxes, syncReadoutDom, playbackStore]);

  useEffect(() => {
    if (!visible) return;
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
      <TelemetryGraphHeader
        axes={axes}
        selectedSet={selectedSet}
        hasAnyState={hasAnyState}
        hasAnyAction={hasAnyAction}
        isLoading={isLoading}
        errorMessage={errorMessage}
        readoutMode={readoutMode}
        onChangeReadoutMode={setReadoutMode}
        onToggleAxis={handleToggleAxis}
        onSelectAllAxes={handleSelectAllAxes}
        onClearAllAxes={handleClearAllAxes}
      />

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
