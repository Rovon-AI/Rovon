import { Download, GitMerge, Loader2, RotateCcw, Search, Trash2, Upload, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EpisodeRow, type EpisodeSelectModifiers } from "@/components/studio/EpisodeRow";
import { resolveBulkSelectionPlan } from "@/components/studio/episodeSelectionModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { resolvePrimaryPreviewCameraKey } from "@/lib/episodeHoverPreview";
import { formatMessage, useLocale } from "@/lib/i18n";
import { computeScrollTargetForIndex, computeVirtualWindow } from "@/lib/virtualList";
import type { CameraInfo, EpisodeSummary, PresenceParticipant } from "@/types/rovon";

const EPISODE_ROW_HEIGHT_PX = 56;
const VIRTUAL_OVERSCAN_ROWS = 8;
const LOAD_MORE_THRESHOLD_ROWS = 40;
// Why fixed SSR fallback: ensures deterministic initial render before post-mount ResizeObserver runs.
const DEFAULT_VIEWPORT_HEIGHT_PX = 600;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface EpisodeSidebarProps {
  episodes: EpisodeSummary[];
  datasetCameras?: CameraInfo[];
  cacheVersion?: number;
  selectedEpisodeId: string;
  focusedEpisodeId?: string;
  selectedDatasetId: string;
  selectedMergeIds: string[];
  searchQuery: string;
  showDeleted: boolean;
  exportableCount: number;
  totalMatchingCount: number;
  deletedCount: number;
  hasMore: boolean;
  isLoadingMore: boolean;
  isLoadingEpisodes: boolean;
  isExporting: boolean;
  exportProgress?: number | null;
  isMutating: boolean;
  canEdit?: boolean;
  canImport?: boolean;
  canExport?: boolean;
  presenceByEpisode?: Map<string, PresenceParticipant[]>;
  onSearchChange: (query: string) => void;
  onSelectEpisode: (episodeId: string, modifiers?: EpisodeSelectModifiers) => void;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
  onToggleMergeId: (episodeId: string) => void;
  onClearMergeSelection: () => void;
  onMergeSelected: () => void;
  onBulkDeleteSelected: () => void;
  onBulkRestoreSelected: () => void;
  onResetSelected?: () => void;
  onOpenImport: () => void;
  onExportZip: () => void;
  onLoadMore: () => void;
  onClose?: () => void;
  className?: string;
}

function formatEpisodeStatsLabel(total: number, deleted: number): string {
  if (deleted <= 0) {
    return `${total} ${total === 1 ? "episode" : "episodes"}`;
  }
  return `${total} episodes (${deleted} deleted)`;
}

function EpisodeSidebarInner({
  episodes,
  datasetCameras = [],
  cacheVersion = 0,
  selectedEpisodeId,
  focusedEpisodeId = "",
  selectedDatasetId,
  selectedMergeIds,
  searchQuery,
  showDeleted,
  exportableCount,
  totalMatchingCount,
  deletedCount,
  hasMore,
  isLoadingMore,
  isLoadingEpisodes,
  isExporting,
  exportProgress = null,
  isMutating,
  canEdit = true,
  canImport = true,
  canExport = true,
  presenceByEpisode,
  onSearchChange,
  onSelectEpisode,
  onDeleteEpisode,
  onRestoreEpisode,
  onToggleMergeId,
  onClearMergeSelection,
  onMergeSelected,
  onBulkDeleteSelected,
  onBulkRestoreSelected,
  onResetSelected,
  onOpenImport,
  onExportZip,
  onLoadMore,
  onClose,
  className = "",
}: EpisodeSidebarProps) {
  const { messages } = useLocale();
  const bulkActions = messages.studio.bulkActions;
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState<number>(0);
  const [viewportHeight, setViewportHeight] = useState<number>(DEFAULT_VIEWPORT_HEIGHT_PX);

  const selectedMergeSet = useMemo(() => new Set(selectedMergeIds), [selectedMergeIds]);
  const primaryCameraKey = useMemo(
    () => resolvePrimaryPreviewCameraKey(datasetCameras),
    [datasetCameras],
  );
  const visibleEpisodes = useMemo(
    () => (showDeleted ? episodes : episodes.filter((ep) => !ep.is_deleted)),
    [episodes, showDeleted],
  );
  const bulkPlan = useMemo(
    () => resolveBulkSelectionPlan(visibleEpisodes, selectedMergeIds),
    [visibleEpisodes, selectedMergeIds],
  );

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }
    const updateHeight = () => {
      const nextHeight = container.clientHeight;
      if (nextHeight > 0) {
        setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      }
    };
    updateHeight();

    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(updateHeight);
    observer.observe(container);
    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null || typeof window === "undefined") {
      return;
    }
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const container = scrollContainerRef.current;
      if (!container) {
        return;
      }
      const nextTop = container.scrollTop;
      setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
    });
  }, []);

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow(
        scrollTop,
        viewportHeight,
        visibleEpisodes.length,
        EPISODE_ROW_HEIGHT_PX,
        VIRTUAL_OVERSCAN_ROWS,
      ),
    [scrollTop, viewportHeight, visibleEpisodes.length],
  );

  const visibleRows = useMemo(
    () => visibleEpisodes.slice(virtualWindow.startIndex, virtualWindow.endIndex),
    [visibleEpisodes, virtualWindow.startIndex, virtualWindow.endIndex],
  );

  const scrollTargetId = focusedEpisodeId || selectedEpisodeId;
  const scrollTargetIndex = useMemo(
    () => (scrollTargetId ? visibleEpisodes.findIndex((ep) => ep.id === scrollTargetId) : -1),
    [visibleEpisodes, scrollTargetId],
  );
  const lastScrolledEpisodeIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (
      hasMore &&
      !isLoadingMore &&
      !isLoadingEpisodes &&
      visibleEpisodes.length > 0 &&
      virtualWindow.endIndex >= visibleEpisodes.length - LOAD_MORE_THRESHOLD_ROWS
    ) {
      onLoadMore();
    }
  }, [
    hasMore,
    isLoadingEpisodes,
    isLoadingMore,
    onLoadMore,
    virtualWindow.endIndex,
    visibleEpisodes.length,
  ]);

  useIsomorphicLayoutEffect(() => {
    if (!scrollTargetId) {
      lastScrolledEpisodeIdRef.current = null;
      return;
    }
    const container = scrollContainerRef.current;
    if (!container || scrollTargetIndex < 0 || isLoadingEpisodes) {
      return;
    }
    if (lastScrolledEpisodeIdRef.current === scrollTargetId) {
      return;
    }
    lastScrolledEpisodeIdRef.current = scrollTargetId;

    const targetTop = computeScrollTargetForIndex(
      scrollTargetIndex,
      container.scrollTop,
      viewportHeight,
      EPISODE_ROW_HEIGHT_PX,
    );
    if (targetTop === null) {
      return;
    }
    if (scrollRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
    if (Math.abs(container.scrollTop - targetTop) > 1) {
      container.scrollTop = targetTop;
    }
    setScrollTop((prev) => (prev === targetTop ? prev : targetTop));
  }, [scrollTargetId, scrollTargetIndex, viewportHeight, isLoadingEpisodes]);

  return (
    <aside
      className={`flex h-full w-full flex-col border-r border-neutral-200 bg-white lg:w-[284px] lg:shrink-0 dark:border-neutral-800 dark:bg-neutral-900 ${className}`}
    >
      {onClose && (
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-neutral-200 px-3 dark:border-neutral-800">
          <span className="text-sm font-semibold text-neutral-800 dark:text-neutral-200">
            Episodes
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close episodes drawer"
            className="text-neutral-500 hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}
      {/* Top Import / Export actions */}
      <div className="grid select-none grid-cols-2 gap-2 border-b border-neutral-200 p-3 dark:border-neutral-800">
        <Button
          variant="outline"
          size="sm"
          disabled={!canImport}
          onClick={onOpenImport}
          className="h-8 rounded border-neutral-200 bg-white text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
        >
          <Upload className="h-3.5 w-3.5" />
          <span>Import</span>
        </Button>

        <Button
          variant="outline"
          size="sm"
          disabled={!canExport || !selectedDatasetId || exportableCount === 0 || isExporting}
          onClick={onExportZip}
          title={
            exportableCount === 0
              ? "No active episodes to export"
              : "Export curated active episodes as ZIP or push to Hugging Face Hub"
          }
          className="h-8 rounded border-neutral-200 bg-white text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
        >
          {isExporting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
          <span>
            {isExporting
              ? exportProgress !== null
                ? `Exporting ${exportProgress}%`
                : "Exporting"
              : "Export"}
          </span>
        </Button>
      </div>

      {/* Search & count */}
      <div className="border-b border-neutral-200 p-3 dark:border-neutral-800">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-400 dark:text-neutral-500" />
          <Input
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Search episodes..."
            className="h-8 rounded border-neutral-200 bg-neutral-50 pl-8 pr-2 text-xs text-neutral-950 placeholder:text-neutral-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
          />
        </div>
        <div className="mt-2 select-none font-mono text-xs tabular-nums text-neutral-500 dark:text-neutral-400">
          {formatEpisodeStatsLabel(totalMatchingCount, showDeleted ? deletedCount : 0)}
        </div>
      </div>

      {/* Virtualized episode list */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="flex-1 select-none overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
        >
          {isLoadingEpisodes ? (
            <div className="px-4 py-6 text-center text-xs text-neutral-500 dark:text-neutral-400">
              Loading...
            </div>
          ) : visibleEpisodes.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-neutral-500 dark:text-neutral-400">
              No matching episodes
            </div>
          ) : (
            <div
              className="relative w-full"
              style={{ height: `${virtualWindow.totalHeight}px` }}
            >
              {visibleRows.map((ep, offsetIdx) => {
                const rowIdx = virtualWindow.startIndex + offsetIdx;
                return (
                  <div
                    key={ep.id}
                    className="absolute inset-x-0 top-0"
                    style={{ transform: `translateY(${rowIdx * EPISODE_ROW_HEIGHT_PX}px)` }}
                  >
                    <EpisodeRow
                      episode={ep}
                      primaryCameraKey={primaryCameraKey}
                      cacheVersion={cacheVersion}
                      isSelected={ep.id === selectedEpisodeId}
                      isFocused={Boolean(
                        focusedEpisodeId && ep.id === focusedEpisodeId && ep.id !== selectedEpisodeId,
                      )}
                      isCheckedForMerge={selectedMergeSet.has(ep.id)}
                      isMutating={isMutating}
                      canEdit={canEdit}
                      collaborators={presenceByEpisode?.get(ep.id)}
                      onSelectEpisode={onSelectEpisode}
                      onDeleteEpisode={onDeleteEpisode}
                      onRestoreEpisode={onRestoreEpisode}
                      onToggleMergeId={onToggleMergeId}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {isLoadingMore && (
        <div className="flex items-center justify-center gap-1.5 border-t border-neutral-100 py-2 text-xs text-neutral-500 dark:border-neutral-800 dark:text-neutral-400">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>Loading more...</span>
        </div>
      )}

      {/* Compact bulk action bar when 1+ visible episodes are checked */}
      {canEdit && bulkPlan && (() => {
        const isRestoreMode = bulkPlan.mode === "restore";
        const mergeTargetCount = isRestoreMode ? 0 : bulkPlan.activeIds.length;
        const primaryActionButton = isRestoreMode ? (
          <Button
            variant="outline"
            size="sm"
            disabled={isMutating || bulkPlan.targetIds.length < 1}
            onClick={onBulkRestoreSelected}
            className="h-8 flex-1 rounded border-[#0a4c95]/30 bg-[#0a4c95]/8 px-2 text-xs font-medium text-[#0a4c95] hover:bg-[#0a4c95]/15 dark:border-blue-800/80 dark:bg-blue-950/50 dark:text-blue-300 dark:hover:bg-blue-950"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>
              {formatMessage(bulkActions.restoreSelected, {
                count: bulkPlan.targetIds.length,
              })}
            </span>
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={isMutating || bulkPlan.targetIds.length < 1}
            onClick={onBulkDeleteSelected}
            className="h-8 flex-1 rounded border-rose-200 bg-rose-50 px-2 text-xs font-medium text-rose-700 hover:bg-rose-100 hover:text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>
              {formatMessage(bulkActions.deleteSelected, {
                count: bulkPlan.targetIds.length,
              })}
            </span>
          </Button>
        );
        const totalSelectedVisibleCount = bulkPlan.activeIds.length + bulkPlan.deletedIds.length;
        return (
          <div className="flex select-none flex-col gap-1.5 border-t border-neutral-200 bg-neutral-50 p-2.5 dark:border-neutral-800 dark:bg-neutral-950">
            <div className="flex items-center gap-1.5">
              {primaryActionButton}

              <Button
                size="sm"
                disabled={isMutating || isRestoreMode || mergeTargetCount < 2}
                onClick={onMergeSelected}
                className="h-8 flex-1 rounded bg-[#0a4c95] px-2 text-xs font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                <GitMerge className="h-3.5 w-3.5" />
                <span>
                  {formatMessage(bulkActions.mergeSelected, {
                    count: mergeTargetCount,
                  })}
                </span>
              </Button>
              <Button
                variant="outline"
                size="icon"
                disabled={isMutating}
                onClick={onClearMergeSelection}
                title={bulkActions.clearSelection}
                aria-label={bulkActions.clearSelection}
                className="h-8 w-8 shrink-0 rounded border-neutral-200 bg-white text-neutral-500 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </div>
            {onResetSelected && (
              <Button
                variant="outline"
                size="sm"
                disabled={isMutating || totalSelectedVisibleCount < 1}
                onClick={onResetSelected}
                className="h-7 w-full gap-1.5 rounded border-rose-200 bg-rose-50/60 px-2 text-xs font-medium text-rose-700 hover:bg-rose-100 hover:text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
              >
                <RotateCcw className="h-3 w-3" />
                <span>
                  {formatMessage(bulkActions.resetSelected, {
                    count: totalSelectedVisibleCount,
                  })}
                </span>
              </Button>
            )}
          </div>
        );
      })()}
    </aside>
  );
}

export const EpisodeSidebar = memo(EpisodeSidebarInner);
EpisodeSidebar.displayName = "EpisodeSidebar";
