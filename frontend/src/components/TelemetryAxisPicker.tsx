"use client";

import { ChevronDown } from "lucide-react";
import { memo } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { TelemetryAxisMeta } from "@/lib/telemetry";

interface TelemetryAxisPickerProps {
  axes: readonly TelemetryAxisMeta[];
  selectedSet: ReadonlySet<number>;
  onToggleAxis: (dim: number) => void;
  onSelectAll: () => void;
  onClearAll: () => void;
}

export const TelemetryAxisPicker = memo(function TelemetryAxisPicker({
  axes,
  selectedSet,
  onToggleAxis,
  onSelectAll,
  onClearAll,
}: TelemetryAxisPickerProps) {
  const isDisabled = axes.length === 0;
  const allSelected = !isDisabled && selectedSet.size >= axes.length;
  const noneSelected = selectedSet.size === 0;

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="xs"
            disabled={isDisabled}
            aria-label="Select telemetry graph axes"
            className="h-6 min-w-[5.75rem] justify-between gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
          />
        }
      >
        <span>Axes</span>
        <span className="font-mono text-[10px] tabular-nums text-slate-500">
          {selectedSet.size}/{axes.length}
        </span>
        <ChevronDown className="h-3 w-3 text-slate-400" />
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        className="w-60 border border-slate-200 bg-white p-2 shadow-md"
      >
        <div className="flex items-center justify-between border-b border-slate-100 pb-1.5">
          <span className="text-[11px] font-medium text-slate-500">Graph Axes</span>
          <div className="flex items-center gap-2 text-[11px]">
            <button
              type="button"
              disabled={allSelected}
              onClick={onSelectAll}
              className="cursor-pointer font-medium text-slate-600 transition-colors hover:text-slate-900 disabled:cursor-default disabled:text-slate-300"
            >
              All
            </button>
            <button
              type="button"
              disabled={noneSelected}
              onClick={onClearAll}
              className="cursor-pointer font-medium text-slate-600 transition-colors hover:text-slate-900 disabled:cursor-default disabled:text-slate-300"
            >
              Clear
            </button>
          </div>
        </div>

        <div className="max-h-56 space-y-0.5 overflow-y-auto pt-1.5">
          {axes.map((axis) => {
            const isSelected = selectedSet.has(axis.index);
            return (
              <label
                key={axis.index}
                className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs transition-colors hover:bg-slate-50"
              >
                <Checkbox
                  checked={isSelected}
                  onCheckedChange={() => onToggleAxis(axis.index)}
                />
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: axis.color }}
                />
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-700">
                  {axis.label}
                </span>
                <span className="shrink-0 font-mono text-[10px] tabular-nums text-slate-400">
                  #{axis.index}
                </span>
              </label>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
});
