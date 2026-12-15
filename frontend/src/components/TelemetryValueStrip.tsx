import { memo } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { TELEMETRY_EMPTY_VALUE, type TelemetryAxisMeta } from "@/lib/telemetry";

interface TelemetryValueStripProps {
  axes: readonly TelemetryAxisMeta[];
  plottedSet: ReadonlySet<number>;
  isLoading?: boolean;
  onToggleAxis: (dim: number) => void;
  onRegisterStateNode: (dim: number, node: HTMLSpanElement | null) => void;
  onRegisterActionNode: (dim: number, node: HTMLSpanElement | null) => void;
}

export const TelemetryValueStrip = memo(function TelemetryValueStrip({
  axes,
  plottedSet,
  isLoading = false,
  onToggleAxis,
  onRegisterStateNode,
  onRegisterActionNode,
}: TelemetryValueStripProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollEdges = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    setCanScrollLeft(node.scrollLeft > 1);
    setCanScrollRight(node.scrollLeft + node.clientWidth < node.scrollWidth - 1);
  }, []);

  useEffect(() => {
    const node = scrollRef.current;
    const track = trackRef.current;
    if (!node) return;
    updateScrollEdges();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateScrollEdges);
    observer.observe(node);
    if (track) observer.observe(track);
    return () => observer.disconnect();
  }, [axes.length, updateScrollEdges]);

  const scrollHorizontally = (direction: -1 | 1) => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollBy({ left: direction * node.clientWidth * 0.8, behavior: "smooth" });
  };

  return (
    <div className="group relative h-[52px] shrink-0 border-b border-slate-100 bg-slate-50/50 dark:border-neutral-800 dark:bg-neutral-950/70">
      <div
        ref={scrollRef}
        role="region"
        aria-label="Live telemetry values at playhead"
        onScroll={updateScrollEdges}
        onWheel={(event) => {
          const node = scrollRef.current;
          if (node && event.deltaX === 0 && node.scrollWidth > node.clientWidth) {
            event.preventDefault();
            node.scrollLeft += event.deltaY;
          }
        }}
        className="h-full overflow-x-auto overflow-y-hidden px-3 sm:px-4"
      >
      <div ref={trackRef} className="flex h-full w-max min-w-full flex-nowrap items-center gap-x-2">
        {axes.length === 0 ? (
          <span className="text-[11px] text-slate-400 dark:text-neutral-500">
            {isLoading ? "Loading values..." : "No live values"}
          </span>
        ) : (
          axes.map((axis) => {
            const isPlotted = plottedSet.has(axis.index);
            const minWidthClass =
              axis.hasState && axis.hasAction ? "min-w-[6.75rem]" : "min-w-[4.25rem]";
            return (
              <button
                key={axis.index}
                type="button"
                onClick={() => onToggleAxis(axis.index)}
                aria-pressed={isPlotted}
                title={
                  isPlotted
                    ? `${axis.label} をグラフから非表示`
                    : `${axis.label} をグラフに表示`
                }
                className={`group shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-left transition-colors hover:bg-slate-200/50 dark:hover:bg-neutral-800 ${minWidthClass}`}
              >
                <span className="flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 shrink-0 rounded-full transition-colors ${
                      isPlotted ? "" : "bg-slate-300 dark:bg-neutral-600"
                    }`}
                    style={isPlotted ? { backgroundColor: axis.color } : undefined}
                  />
                  <span
                    className={`max-w-28 truncate text-[10px] leading-tight ${
                      isPlotted
                        ? "font-medium text-slate-700 dark:text-neutral-200"
                        : "text-slate-400 group-hover:text-slate-600 dark:text-neutral-500 dark:group-hover:text-neutral-300"
                    }`}
                  >
                    {axis.label}
                  </span>
                </span>

                {(axis.hasState || axis.hasAction) && (
                  <span className="mt-0.5 flex items-center gap-1 pl-3 font-mono text-[11px] leading-tight tabular-nums">
                    {axis.hasState && (
                      <span
                        ref={(node) => onRegisterStateNode(axis.index, node)}
                        className={
                          isPlotted
                            ? "text-slate-900 dark:text-neutral-100"
                            : "text-slate-600 dark:text-neutral-400"
                        }
                      >
                        {TELEMETRY_EMPTY_VALUE}
                      </span>
                    )}
                    {axis.hasState && axis.hasAction && (
                      <span aria-hidden="true" className="text-slate-300 dark:text-neutral-600">
                        /
                      </span>
                    )}
                    {axis.hasAction && (
                      <span
                        ref={(node) => onRegisterActionNode(axis.index, node)}
                        className="text-slate-400 dark:text-neutral-500"
                      >
                        {TELEMETRY_EMPTY_VALUE}
                      </span>
                    )}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
      </div>
      {canScrollLeft && (
        <>
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-0 w-1 bg-slate-50/90 dark:bg-neutral-950/90" />
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            aria-label="Scroll telemetry left"
            onClick={() => scrollHorizontally(-1)}
            className="absolute left-1 top-1/2 z-10 -translate-y-1/2 border-slate-200 bg-white/95 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 dark:border-neutral-700 dark:bg-neutral-900/95"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
        </>
      )}
      {canScrollRight && (
        <>
          <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-1 bg-slate-50/90 dark:bg-neutral-950/90" />
          <Button
            type="button"
            variant="outline"
            size="icon-xs"
            aria-label="Scroll telemetry right"
            onClick={() => scrollHorizontally(1)}
            className="absolute right-1 top-1/2 z-10 -translate-y-1/2 border-slate-200 bg-white/95 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 dark:border-neutral-700 dark:bg-neutral-900/95"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </>
      )}
    </div>
  );
});
