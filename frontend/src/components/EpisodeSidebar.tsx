import { Download, GitMerge, Loader2, Search, Trash2, Upload, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { EpisodeRow } from "@/components/studio/EpisodeRow";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatMessage, useLocale } from "@/lib/i18n";
import { computeScrollTargetForIndex, computeVirtualWindow } from "@/lib/virtualList";
import type { EpisodeSummary, PresenceParticipant } from "@/types/rovon";

const EPISODE_ROW_HEIGHT_PX = 56;
const VIRTUAL_OVERSCAN_ROWS = 8;
const LOAD_MORE_THRESHOLD_ROWS = 40;
// Why fixed SSR fallback: ensures deterministic initial render before post-mount ResizeObserver runs.
const DEFAULT_VIEWPORT_HEIGHT_PX = 600;
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface EpisodeSidebarProps {
  episodes: EpisodeSummary[];
  selectedEpisodeId: string;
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
  confirmBeforeDelete: boolean;
  canImport?: boolean;
  canExport?: boolean;
  presenceByEpisode?: Map<string, PresenceParticipant[]>;
  episodeAutoLock?: boolean;
  onSearchChange: (query: string) => void;
  onSelectEpisode: (episodeId: string) => void;
  onDeleteEpisode: (episodeId: string) => void;
  onToggleMergeId: (episodeId: string) => void;
  onClearMergeSelection: () => void;
  onMergeSelected: () => void;
  onBulkDeleteSelected: () => void;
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
  selectedEpisodeId,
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
  confirmBeforeDelete,
  canImport = true,
  canExport = true,
  presenceByEpisode,
  episodeAutoLock = false,
  onSearchChange,
  onSelectEpisode,
  onDeleteEpisode,
  onToggleMergeId,
  onClearMergeSelection,
  onMergeSelected,
  onBulkDeleteSelected,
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
  const visibleEpisodes = useMemo(
    () => (showDeleted ? episodes : episodes.filter((ep) => !ep.is_deleted)),
    [episodes, showDeleted],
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

  const selectedIndex = useMemo(
    () => (selectedEpisodeId ? visibleEpisodes.findIndex((ep) => ep.id === selectedEpisodeId) : -1),
    [visibleEpisodes, selectedEpisodeId],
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
    if (!selectedEpisodeId) {
      lastScrolledEpisodeIdRef.current = null;
      return;
    }
    const container = scrollContainerRef.current;
    if (!container || selectedIndex < 0 || isLoadingEpisodes) {
      return;
    }
    if (lastScrolledEpisodeIdRef.current === selectedEpisodeId) {
      return;
    }
    lastScrolledEpisodeIdRef.current = selectedEpisodeId;

    const targetTop = computeScrollTargetForIndex(
      selectedIndex,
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
  }, [selectedEpisodeId, selectedIndex, viewportHeight, isLoadingEpisodes]);

  return (
    <aside
      className={`flex h-full w-full flex-col border-r border-slate-200 bg-white lg:w-[284px] lg:shrink-0 dark:border-neutral-800 dark:bg-neutral-900 ${className}`}
    >
      {onClose && (
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 px-3 dark:border-neutral-800">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-neutral-400">
            Episodes
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close episodes drawer"
            className="text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}
      {/* Top Import / Export actions */}
      <div className="grid select-none grid-cols-2 gap-2 border-b border-slate-200 p-3 dark:border-neutral-800">
        <Button
          variant="outline"
          size="sm"
          disabled={!canImport}
          onClick={onOpenImport}
          className="h-8 border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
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
              : "Export curated active episodes as a clean LeRobot ZIP"
          }
          className="h-8 border-slate-200 bg-white text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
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
      <div className="border-b border-slate-200 p-3 dark:border-neutral-800">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400 dark:text-neutral-500" />
          <Input
            type="text"
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Search episodes..."
            className="h-8 border-slate-200 bg-slate-50 pl-8 pr-2 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
          />
        </div>
        <div className="mt-2 select-none font-mono text-xs tabular-nums text-slate-500 dark:text-neutral-400">
          {formatEpisodeStatsLabel(totalMatchingCount, showDeleted ? deletedCount : 0)}
        </div>
      </div>

      {/* Virtualized episode list */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="flex-1 select-none overflow-y-auto [scrollbar-gutter:stable]"
        >
          {isLoadingEpisodes ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500 dark:text-neutral-400">
              Loading...
            </div>
          ) : visibleEpisodes.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500 dark:text-neutral-400">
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
                      isSelected={ep.id === selectedEpisodeId}
                      isCheckedForMerge={selectedMergeSet.has(ep.id)}
                      isMutating={isMutating}
                      canEdit={canEdit}
                      confirmBeforeDelete={confirmBeforeDelete}
                      collaborators={presenceByEpisode?.get(ep.id)}
                      episodeAutoLock={episodeAutoLock}
                      onSelectEpisode={onSelectEpisode}
                      onDeleteEpisode={onDeleteEpisode}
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
        <div className="flex items-center justify-center gap-1.5 border-t border-slate-100 py-2 text-[11px] text-slate-400 dark:border-neutral-800 dark:text-neutral-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          <span>Loading more...</span>
        </div>
      )}

      {/* Compact bulk action bar when 1+ episodes are checked */}
      {canEdit && selectedMergeIds.length >= 1 && (() => {
        const deleteButton = (
          <Button
            variant="outline"
            size="sm"
            disabled={isMutating}
            onClick={confirmBeforeDelete ? undefined : onBulkDeleteSelected}
            className="h-8 flex-1 border-rose-200 bg-rose-50 px-2 text-xs font-medium text-rose-700 hover:bg-rose-100 hover:text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300 dark:hover:bg-rose-950"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>
              {formatMessage(bulkActions.deleteSelected, {
                count: selectedMergeIds.length,
              })}
            </span>
          </Button>
        );
        return (
          <div className="flex select-none items-center gap-1.5 border-t border-slate-200 bg-slate-50 p-2.5 dark:border-neutral-800 dark:bg-neutral-950">
            {confirmBeforeDelete ? (
              <AlertDialog>
                <AlertDialogTrigger render={deleteButton} />
                <AlertDialogContent className="rounded-md border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
                  <AlertDialogHeader>
                    <AlertDialogTitle className="text-sm font-semibold text-slate-900 dark:text-neutral-50">
                      {formatMessage(bulkActions.bulkDeleteConfirmTitle, {
                        count: selectedMergeIds.length,
                      })}
                    </AlertDialogTitle>
                    <AlertDialogDescription className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
                      {bulkActions.bulkDeleteConfirmDesc}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter className="border-t border-slate-100 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950">
                    <AlertDialogCancel className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800">
                      {bulkActions.cancel}
                    </AlertDialogCancel>
                    <AlertDialogAction
                      onClick={onBulkDeleteSelected}
                      className="bg-rose-600 text-xs text-white hover:bg-rose-700"
                    >
                      {bulkActions.bulkDeleteConfirmAction}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            ) : (
              deleteButton
            )}

            <Button
              size="sm"
              disabled={isMutating || selectedMergeIds.length < 2}
              onClick={onMergeSelected}
              className="h-8 flex-1 bg-blue-600 px-2 text-xs font-medium text-white hover:bg-blue-700 dark:hover:bg-blue-500"
            >
              <GitMerge className="h-3.5 w-3.5" />
              <span>
                {formatMessage(bulkActions.mergeSelected, {
                  count: selectedMergeIds.length,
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
              className="h-8 w-8 shrink-0 border-slate-200 bg-white text-slate-500 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        );
      })()}
    </aside>
  );
}

export const EpisodeSidebar = memo(EpisodeSidebarInner);
EpisodeSidebar.displayName = "EpisodeSidebar";
