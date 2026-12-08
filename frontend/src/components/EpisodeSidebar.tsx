"use client";

import { Download, GitMerge, Loader2, Search, Upload, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import type { EpisodeSummary } from "@/types/ticklab";

interface EpisodeSidebarProps {
  episodes: EpisodeSummary[];
  selectedEpisodeId: string;
  selectedDatasetId: string;
  selectedMergeIds: string[];
  searchQuery: string;
  showDeleted: boolean;
  exportableCount: number;
  isLoadingEpisodes: boolean;
  isExporting: boolean;
  isMutating: boolean;
  onSearchChange: (query: string) => void;
  onSelectEpisode: (episodeId: string) => void;
  onToggleMergeId: (episodeId: string) => void;
  onClearMergeSelection: () => void;
  onMergeSelected: () => void;
  onOpenImport: () => void;
  onExportZip: () => void;
  onClose?: () => void;
  className?: string;
}

const SCROLL_EDGE_PADDING_PX = 8;

function formatEpisodeNumber(index: number): string {
  return `#${String(index).padStart(2, "0")}`;
}

function formatEpisodeStatsLabel(total: number, deleted: number): string {
  if (deleted <= 0) {
    return `${total} ${total === 1 ? "episode" : "episodes"}`;
  }
  return `${total} episodes (${deleted} deleted)`;
}

export const EpisodeSidebar = memo(function EpisodeSidebar({
  episodes,
  selectedEpisodeId,
  selectedDatasetId,
  selectedMergeIds,
  searchQuery,
  showDeleted,
  exportableCount,
  isLoadingEpisodes,
  isExporting,
  isMutating,
  onSearchChange,
  onSelectEpisode,
  onToggleMergeId,
  onClearMergeSelection,
  onMergeSelected,
  onOpenImport,
  onExportZip,
  onClose,
  className = "",
}: EpisodeSidebarProps) {
  const deletedCount = episodes.filter((ep) => ep.is_deleted).length;
  const visibleEpisodes = showDeleted
    ? episodes
    : episodes.filter((ep) => !ep.is_deleted);

  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const rowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const registerRowElement = useCallback((episodeId: string, node: HTMLDivElement | null) => {
    if (node) {
      rowElementsRef.current.set(episodeId, node);
    } else {
      rowElementsRef.current.delete(episodeId);
    }
  }, []);

  // Keep the active episode visible inside the sidebar list on keyboard/programmatic navigation
  // without scrolling outer containers or snapping during merge checkbox toggles.
  useEffect(() => {
    if (!selectedEpisodeId || isLoadingEpisodes) {
      return;
    }
    const container = listContainerRef.current;
    const row = rowElementsRef.current.get(selectedEpisodeId);
    if (!container || !row) {
      return;
    }
    const containerRect = container.getBoundingClientRect();
    if (containerRect.height <= 0) {
      return;
    }
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top < containerRect.top + SCROLL_EDGE_PADDING_PX) {
      container.scrollTop -= containerRect.top + SCROLL_EDGE_PADDING_PX - rowRect.top;
    } else if (rowRect.bottom > containerRect.bottom - SCROLL_EDGE_PADDING_PX) {
      container.scrollTop += rowRect.bottom - (containerRect.bottom - SCROLL_EDGE_PADDING_PX);
    }
  }, [selectedEpisodeId, isLoadingEpisodes, showDeleted, searchQuery, visibleEpisodes.length]);

  return (
    <aside
      className={`flex h-full w-full flex-col border-r border-slate-200 bg-white lg:w-64 lg:shrink-0 ${className}`}
    >
      {onClose && (
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 px-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Episodes
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close episodes drawer"
            className="text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}
      {/* Top Import / Export actions */}
      <div className="grid grid-cols-2 gap-2 border-b border-slate-200 p-3">
        <Button
          variant="outline"
          size="sm"
          onClick={onOpenImport}
          className="h-8 border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-100"
        >
          <Upload className="h-3.5 w-3.5" />
          <span>Import</span>
        </Button>

        <Button
          variant="outline"
          size="sm"
          disabled={!selectedDatasetId || exportableCount === 0 || isExporting}
          onClick={onExportZip}
          title={
            exportableCount === 0
              ? "No active episodes to export"
              : "Export curated active episodes as a clean LeRobot ZIP"
          }
          className="h-8 border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-100"
        >
          {isExporting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
          <span>{isExporting ? "Exporting" : "Export"}</span>
        </Button>
      </div>

      {/* Search & count */}
      <div className="border-b border-slate-200 p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <Input
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Search episodes..."
            className="h-8 border-slate-200 bg-slate-50 pl-8 pr-2 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white"
          />
        </div>
        <div className="mt-2 font-mono text-xs tabular-nums text-slate-500">
          {formatEpisodeStatsLabel(visibleEpisodes.length, showDeleted ? deletedCount : 0)}
        </div>
      </div>

      {/* Episode list */}
      <div ref={listContainerRef} className="flex-1 divide-y divide-slate-100 overflow-y-auto">
        {isLoadingEpisodes ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            Loading...
          </div>
        ) : visibleEpisodes.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-slate-500">
            No matching episodes
          </div>
        ) : (
          visibleEpisodes.map((ep) => {
            const isSelected = ep.id === selectedEpisodeId;
            const isCheckedForMerge = selectedMergeIds.includes(ep.id);
            const rowStyle = isSelected
              ? "border-l-blue-600 bg-blue-50/80 text-blue-700"
              : ep.is_deleted
                ? "border-l-transparent bg-slate-50 text-slate-400 opacity-65 hover:bg-slate-100"
                : "border-l-transparent bg-white text-slate-900 hover:bg-slate-100";

            return (
              <div
                key={ep.id}
                ref={(node) => registerRowElement(ep.id, node)}
                className={`flex items-start gap-2.5 border-l-2 px-3 py-2.5 transition-colors ${rowStyle}`}
              >
                <div className="pt-0.5">
                  <Checkbox
                    checked={isCheckedForMerge}
                    disabled={isMutating}
                    aria-label={`Select episode ${ep.episode_index} for merge`}
                    onCheckedChange={() => onToggleMergeId(ep.id)}
                  />
                </div>

                <button
                  type="button"
                  onClick={() => onSelectEpisode(ep.id)}
                  className="min-w-0 flex-1 cursor-pointer text-left"
                >
                  <span className="flex items-center justify-between gap-1.5">
                    <span className="flex flex-wrap items-center gap-1">
                      <span
                        className={`font-mono text-xs font-semibold tabular-nums ${
                          ep.is_deleted ? "line-through" : ""
                        }`}
                      >
                        {formatEpisodeNumber(ep.episode_index)}
                      </span>
                      {ep.is_merged && (
                        <Badge
                          variant="outline"
                          className="border-amber-200 bg-amber-50 px-1 py-0 text-[10px] text-amber-700"
                        >
                          Merged ×{ep.clip_count}
                        </Badge>
                      )}
                      {ep.is_trimmed && (
                        <Badge
                          variant="outline"
                          className="border-blue-200 bg-blue-50 px-1 py-0 text-[10px] text-blue-700"
                        >
                          Trimmed
                        </Badge>
                      )}
                      {ep.is_deleted && (
                        <Badge
                          variant="outline"
                          className="border-slate-300 bg-white px-1 py-0 text-[10px] text-slate-500"
                        >
                          Deleted
                        </Badge>
                      )}
                    </span>
                    <span
                      className={`shrink-0 font-mono text-xs tabular-nums ${
                        isSelected ? "text-blue-700" : "text-slate-400"
                      }`}
                    >
                      {ep.duration_s.toFixed(1)}s
                    </span>
                  </span>
                  <span
                    className={`mt-1 block truncate text-xs ${
                      ep.is_deleted
                        ? "text-slate-400 line-through"
                        : isSelected
                          ? "text-blue-700"
                          : "text-slate-600"
                    }`}
                  >
                    {ep.task_summary}
                  </span>
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Compact Merge bar when 2+ episodes are checked */}
      {selectedMergeIds.length >= 2 && (
        <div className="flex items-center gap-1.5 border-t border-slate-200 bg-slate-50 p-2.5">
          <Button
            size="sm"
            disabled={isMutating}
            onClick={onMergeSelected}
            className="h-8 flex-1 bg-blue-600 text-xs font-medium text-white hover:bg-blue-700"
          >
            <GitMerge className="h-3.5 w-3.5" />
            <span>Merge Selected ({selectedMergeIds.length})</span>
          </Button>
          <Button
            variant="outline"
            size="icon"
            disabled={isMutating}
            onClick={onClearMergeSelection}
            title="Clear selection"
            aria-label="Clear merge selection"
            className="h-8 w-8 border-slate-200 bg-white text-slate-500 hover:bg-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </aside>
  );
});
