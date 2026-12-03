"use client";

import {
  HelpCircle,
  PanelLeft,
  PanelRight,
  Redo2,
  RefreshCw,
  Settings,
  Undo2,
} from "lucide-react";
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
import type { DatasetSummary, EditHistoryState } from "@/types/ticklab";

interface HeaderBarProps {
  datasets: DatasetSummary[];
  selectedDatasetId: string;
  selectedEpisodeIndex: number | null;
  selectedEpisodeDeleted: boolean;
  errorMessage: string;
  isScanning: boolean;
  isMutating: boolean;
  history: EditHistoryState | null;
  showLeftPane: boolean;
  showRightPane: boolean;
  showDeleted: boolean;
  confirmBeforeDelete: boolean;
  autoPlay: boolean;
  onSelectDataset: (datasetId: string) => void;
  onRescan: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleLeftPane: () => void;
  onToggleRightPane: () => void;
  onToggleShowDeleted: (checked: boolean) => void;
  onToggleConfirmBeforeDelete: (checked: boolean) => void;
  onToggleAutoPlay: (checked: boolean) => void;
}

const KEYBOARD_SHORTCUT_ITEMS: ReadonlyArray<{ keys: string; action: string }> = [
  { keys: "Space", action: "Play / Pause" },
  { keys: "← / →", action: "Step backward / forward 1 frame" },
  { keys: "↑ / ↓", action: "Previous / Next episode" },
  { keys: "I / O", action: "Trim In / Out at current frame" },
  { keys: "S", action: "Split episode at current frame" },
  { keys: "Del / ⌫", action: "Mark episode deleted" },
  { keys: "Ctrl / ⌘ + Z", action: "Undo curation edit" },
  { keys: "Ctrl + Y / ⌘⇧Z", action: "Redo curation edit" },
];

export function HeaderBar({
  datasets,
  selectedDatasetId,
  selectedEpisodeIndex,
  selectedEpisodeDeleted,
  errorMessage,
  isScanning,
  isMutating,
  history,
  showLeftPane,
  showRightPane,
  showDeleted,
  confirmBeforeDelete,
  autoPlay,
  onSelectDataset,
  onRescan,
  onUndo,
  onRedo,
  onToggleLeftPane,
  onToggleRightPane,
  onToggleShowDeleted,
  onToggleConfirmBeforeDelete,
  onToggleAutoPlay,
}: HeaderBarProps) {
  const canUndo = Boolean(history?.can_undo) && !isMutating;
  const canRedo = Boolean(history?.can_redo) && !isMutating;

  return (
    <header className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4">
      {/* Left: Dataset & episode breadcrumb */}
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

      {/* Right: Error notice, Undo/Redo, Rescan, Help, Settings, Panel toggles */}
      <div className="flex items-center gap-2">
        {errorMessage && (
          <span
            title={errorMessage}
            className="max-w-xs truncate rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs text-rose-700"
          >
            {errorMessage}
          </span>
        )}

        <div className="flex items-center gap-1 border-r border-slate-200 pr-2">
          <Button
            variant="outline"
            size="icon"
            onClick={onUndo}
            disabled={!canUndo}
            title={
              history?.undo_label
                ? `Undo: ${history.undo_label} (Ctrl/Cmd+Z)`
                : "Undo (Ctrl/Cmd+Z)"
            }
            aria-label="Undo edit"
            className="h-8 w-8 border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
          >
            <Undo2 className="h-4 w-4" />
          </Button>

          <Button
            variant="outline"
            size="icon"
            onClick={onRedo}
            disabled={!canRedo}
            title={
              history?.redo_label
                ? `Redo: ${history.redo_label} (Ctrl+Y / Cmd+Shift+Z)`
                : "Redo (Ctrl+Y / Cmd+Shift+Z)"
            }
            aria-label="Redo edit"
            className="h-8 w-8 border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
          >
            <Redo2 className="h-4 w-4" />
          </Button>
        </div>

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
                title="Keyboard shortcuts"
                aria-label="Keyboard shortcuts"
                className="h-8 w-8 border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              />
            }
          >
            <HelpCircle className="h-4 w-4" />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-80 border border-slate-200 bg-white p-3">
            <PopoverHeader className="border-b border-slate-100 pb-2">
              <PopoverTitle className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Keyboard Shortcuts
              </PopoverTitle>
            </PopoverHeader>
            <div className="space-y-1.5 pt-2">
              {KEYBOARD_SHORTCUT_ITEMS.map((item) => (
                <div
                  key={item.keys}
                  className="flex items-center justify-between gap-3 text-xs"
                >
                  <span className="text-slate-600">{item.action}</span>
                  <kbd className="shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </PopoverContent>
        </Popover>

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

            <div className="space-y-3 py-2">
              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-slate-700">
                <span>Autoplay on select</span>
                <Switch
                  checked={autoPlay}
                  onCheckedChange={onToggleAutoPlay}
                />
              </label>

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
