import { Loader2 } from "lucide-react";
import { TelemetryAxisPicker } from "@/components/TelemetryAxisPicker";
import type { TelemetryAxisMeta, TelemetryReadoutMode } from "@/lib/telemetry";

interface TelemetryGraphHeaderProps {
  axes: TelemetryAxisMeta[];
  selectedSet: Set<number>;
  hasAnyState: boolean;
  hasAnyAction: boolean;
  isLoading: boolean;
  errorMessage: string;
  readoutMode: TelemetryReadoutMode;
  onChangeReadoutMode: (mode: TelemetryReadoutMode) => void;
  onToggleAxis: (dim: number) => void;
  onSelectAllAxes: () => void;
  onClearAllAxes: () => void;
}

export function TelemetryGraphHeader({
  axes,
  selectedSet,
  hasAnyState,
  hasAnyAction,
  isLoading,
  errorMessage,
  readoutMode,
  onChangeReadoutMode,
  onToggleAxis,
  onSelectAllAxes,
  onClearAllAxes,
}: TelemetryGraphHeaderProps) {
  const axisCount = axes.length;
  return (
    <div className="flex h-8 items-center justify-between gap-2 border-b border-slate-100 px-3 sm:px-4 dark:border-neutral-800">
      <div className="flex min-w-0 flex-1 items-center gap-3 text-xs">
        <span className="shrink-0 font-semibold tracking-tight text-slate-700 dark:text-neutral-200">
          Telemetry
        </span>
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
        {isLoading && (
          <Loader2 className="h-3 w-3 shrink-0 animate-spin text-slate-400 dark:text-neutral-500" />
        )}
        {errorMessage && (
          <span
            title={errorMessage}
            className="min-w-0 truncate text-[11px] text-rose-600 dark:text-rose-400"
          >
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
            onClick={() => onChangeReadoutMode("all")}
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
            onClick={() => onChangeReadoutMode("plotted")}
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
          onToggleAxis={onToggleAxis}
          onSelectAll={onSelectAllAxes}
          onClearAll={onClearAllAxes}
        />
      </div>
    </div>
  );
}
