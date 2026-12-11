"use client";

import { memo } from "react";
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
  return (
    <div
      aria-label="Live telemetry values at playhead"
      className="h-[52px] shrink-0 overflow-x-auto overflow-y-hidden border-b border-slate-100 bg-slate-50/50 px-3 sm:px-4 dark:border-neutral-800 dark:bg-neutral-950/70"
    >
      <div className="flex h-full flex-nowrap items-center gap-x-2">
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
  );
});
