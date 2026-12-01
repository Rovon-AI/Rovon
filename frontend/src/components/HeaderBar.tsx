"use client";

import { PanelLeft, PanelRight, RefreshCw, Settings } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import type { DatasetSummary } from "@/types/ticklab";

interface HeaderBarProps {
  datasets: DatasetSummary[];
  selectedDatasetId: string;
  selectedEpisodeIndex: number | null;
  selectedEpisodeDeleted: boolean;
  errorMessage: string;
  isScanning: boolean;
  showLeftPane: boolean;
  showRightPane: boolean;
  showDeleted: boolean;
  confirmBeforeDelete: boolean;
  onSelectDataset: (datasetId: string) => void;
  onRescan: () => void;
  onToggleLeftPane: () => void;
  onToggleRightPane: () => void;
  onToggleShowDeleted: (checked: boolean) => void;
  onToggleConfirmBeforeDelete: (checked: boolean) => void;
}

export function HeaderBar({
  datasets,
  selectedDatasetId,
  selectedEpisodeIndex,
  selectedEpisodeDeleted,
  errorMessage,
  isScanning,
  showLeftPane,
  showRightPane,
  showDeleted,
  confirmBeforeDelete,
  onSelectDataset,
  onRescan,
  onToggleLeftPane,
  onToggleRightPane,
  onToggleShowDeleted,
  onToggleConfirmBeforeDelete,
}: HeaderBarProps) {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4">
      {/* Left: Label Studio breadcrumb */}
      <div className="flex min-w-0 items-center gap-2">
        <span className="text-sm font-semibold tracking-tight text-slate-900">
          TickLab
        </span>
        <span className="text-slate-300">/</span>

        <select
          aria-label="Dataset selector"
          value={selectedDatasetId}
          onChange={(event) => onSelectDataset(event.target.value)}
          className="cursor-pointer rounded-md bg-transparent px-2 py-1 text-sm font-medium text-slate-900 outline-none transition-colors hover:bg-slate-100 focus:bg-slate-100"
        >
          {datasets.length === 0 ? (
            <option value="">No datasets</option>
          ) : (
            datasets.map((dataset) => (
              <option key={dataset.id} value={dataset.id}>
                {dataset.id}
              </option>
            ))
          )}
        </select>

        {selectedEpisodeIndex !== null && (
          <>
            <span className="text-slate-300">/</span>
            <span className="font-mono text-sm tabular-nums text-slate-500">
              Episode #{selectedEpisodeIndex}
            </span>
            {selectedEpisodeDeleted && (
              <Badge variant="outline" className="border-slate-300 bg-slate-100 text-slate-600">
                Deleted
              </Badge>
            )}
          </>
        )}
      </div>

      {/* Right: Error notice, Rescan, Settings Popover, Panel toggles */}
      <div className="flex items-center gap-2">
        {errorMessage && (
          <span className="max-w-xs truncate rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs text-rose-700">
            {errorMessage}
          </span>
        )}

        <Button
          variant="outline"
          size="sm"
          onClick={onRescan}
          disabled={isScanning}
          className="h-8 border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-100"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isScanning ? "animate-spin" : ""}`} />
          <span>{isScanning ? "Rescanning..." : "Rescan"}</span>
        </Button>

        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                size="icon"
                title="Viewer settings"
                aria-label="Viewer settings"
                className="h-8 w-8 border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              />
            }
          >
            <Settings className="h-4 w-4" />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-72 border border-slate-200 bg-white p-3">
            <PopoverHeader className="border-b border-slate-100 pb-2">
              <PopoverTitle className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Workspace Settings
              </PopoverTitle>
            </PopoverHeader>

            <div className="space-y-3 py-1">
              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-slate-700">
                <span>Show deleted episodes</span>
                <Switch
                  checked={showDeleted}
                  onCheckedChange={onToggleShowDeleted}
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-slate-700">
                <span>Confirm before deleting</span>
                <Switch
                  checked={confirmBeforeDelete}
                  onCheckedChange={onToggleConfirmBeforeDelete}
                />
              </label>
            </div>

            <div className="border-t border-slate-100 pt-2 text-xs text-slate-500">
              <div className="font-medium text-slate-600">Shortcuts</div>
              <div className="mt-1 font-mono text-xs tabular-nums">
                Space: Play/Pause · ←/→: Step · ↑/↓: Episode
              </div>
            </div>
          </PopoverContent>
        </Popover>

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleLeftPane}
          title={showLeftPane ? "Hide episode sidebar" : "Show episode sidebar"}
          aria-label="Toggle left panel"
          aria-pressed={showLeftPane}
          className={`h-8 w-8 border-slate-200 ${
            showLeftPane
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100"
              : "bg-white text-slate-500 hover:bg-slate-100"
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </Button>

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleRightPane}
          title={showRightPane ? "Hide inspector pane" : "Show inspector pane"}
          aria-label="Toggle right panel"
          aria-pressed={showRightPane}
          className={`h-8 w-8 border-slate-200 ${
            showRightPane
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100"
              : "bg-white text-slate-500 hover:bg-slate-100"
          }`}
        >
          <PanelRight className="h-4 w-4" />
        </Button>
      </div>
    </header>
  );
}
