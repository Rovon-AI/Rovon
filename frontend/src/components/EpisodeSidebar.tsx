import { Download, GitMerge, Loader2, Search, Upload, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { UserAvatar } from "@/components/UserAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { formatMessage, useLocale } from "@/lib/i18n";
import { computePinnedTopScrollOffset, computeVirtualWindow } from "@/lib/virtualList";
import type { EpisodeSummary, PresenceParticipant } from "@/types/rovon";

const EPISODE_ROW_HEIGHT_PX = 50;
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
  canImport?: boolean;
  canExport?: boolean;
  presenceByEpisode?: Map<string, PresenceParticipant[]>;
  episodeAutoLock?: boolean;
  onSearchChange: (query: string) => void;
  onSelectEpisode: (episodeId: string) => void;
  onToggleMergeId: (episodeId: string) => void;
  onClearMergeSelection: () => void;
  onMergeSelected: () => void;
  onOpenImport: () => void;
  onExportZip: () => void;
  onLoadMore: () => void;
  onClose?: () => void;
  className?: string;
}

interface EpisodeRowProps {
  episode: EpisodeSummary;
  isSelected: boolean;
  isCheckedForMerge: boolean;
  isMutating: boolean;
  canEdit: boolean;
  collaborators?: PresenceParticipant[];
  episodeAutoLock: boolean;
  onSelectEpisode: (episodeId: string) => void;
  onToggleMergeId: (episodeId: string) => void;
}

function formatEpisodeNumber(index: number): string {
  return `#${String(index).padStart(2, "0")}`;
}

function formatEpisodeStatsLabel(total: number, deleted: number): string {
  if (deleted <= 0) {
    return `${total} ${total === 1 ? "episode" : "episodes"}`;
  }
  return `${total} episodes (${deleted} deleted)`;
}

function EpisodeRowInner({
  episode,
  isSelected,
  isCheckedForMerge,
  isMutating,
  canEdit,
  collaborators,
  episodeAutoLock,
  onSelectEpisode,
  onToggleMergeId,
}: EpisodeRowProps) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;
  const lockHolder = episodeAutoLock
    ? collaborators?.find((participant) => participant.has_lock) ?? null
    : null;
  const mergeDisabled = isMutating || lockHolder !== null;
  const visibleCollabs = collaborators ? collaborators.slice(0, 2) : [];
  const extraCollabs = collaborators ? Math.max(0, collaborators.length - visibleCollabs.length) : 0;
  const collabTooltip = collaborators
    ? collaborators
        .map((p) => {
          const stateText = p.has_lock
            ? c.statusLocked
            : p.mode === "editing"
              ? c.statusEditing
              : c.statusViewing;
          return `${p.display_name} (@${p.username}) - ${stateText}`;
        })
        .join("\n")
    : undefined;

  const rowStyle = isSelected
    ? "border-l-blue-600 bg-blue-50/70 text-zinc-900 dark:border-l-blue-500 dark:bg-blue-950/50 dark:text-neutral-50"
    : episode.is_deleted
      ? "border-l-transparent bg-zinc-50 text-zinc-400 opacity-65 hover:bg-zinc-100 dark:bg-neutral-900/60 dark:text-neutral-500 dark:hover:bg-neutral-800/60"
      : "border-l-transparent bg-white text-zinc-900 hover:bg-zinc-50 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800/70";

  return (
    <div
      onClick={() => onSelectEpisode(episode.id)}
      className={`flex h-[50px] cursor-pointer select-none items-stretch border-b border-l-2 border-b-zinc-100 transition-colors duration-100 dark:border-b-neutral-800/80 ${rowStyle}`}
    >
      {canEdit && (
        <div
          onClick={(event) => event.stopPropagation()}
          className="flex shrink-0 items-center pl-1.5"
        >
          <label
            title={
              lockHolder
                ? formatMessage(c.mergeLockedTooltip, {
                    name: lockHolder.display_name,
                    username: lockHolder.username,
                  })
                : "Select for merge"
            }
            className="flex cursor-pointer select-none items-center justify-center rounded p-1.5 hover:bg-zinc-200/50 dark:hover:bg-neutral-700/50"
          >
            <Checkbox
              checked={isCheckedForMerge}
              disabled={mergeDisabled}
              aria-label={`Select episode ${episode.episode_index} for merge`}
              onCheckedChange={() => onToggleMergeId(episode.id)}
            />
          </label>
        </div>
      )}

      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onSelectEpisode(episode.id);
        }}
        className={`flex h-full min-w-0 flex-1 cursor-pointer select-none flex-col justify-center py-1.5 pr-3 ${
          canEdit ? "pl-1" : "pl-3"
        } text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500`}
      >
        <span className="flex items-center justify-between gap-1.5">
          <span className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden">
            <span
              className={`shrink-0 font-mono text-xs font-semibold tabular-nums ${
                episode.is_deleted ? "line-through" : ""
              }`}
            >
              {formatEpisodeNumber(episode.episode_index)}
            </span>
            {episode.is_merged && (
              <Badge
                variant="outline"
                className="shrink-0 border-amber-200 bg-amber-50 px-1 py-0 text-[10px] text-amber-700 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-300"
              >
                Merged ×{episode.clip_count}
              </Badge>
            )}
            {episode.is_trimmed && (
              <Badge
                variant="outline"
                className="shrink-0 border-blue-200 bg-blue-50 px-1 py-0 text-[10px] text-blue-700 dark:border-blue-800/80 dark:bg-blue-950/60 dark:text-blue-300"
              >
                Trimmed
              </Badge>
            )}
            {episode.is_deleted && (
              <Badge
                variant="outline"
                className="shrink-0 border-slate-300 bg-white px-1 py-0 text-[10px] text-slate-500 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-400"
              >
                Deleted
              </Badge>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {visibleCollabs.length > 0 && (
              <span
                title={collabTooltip}
                className="flex shrink-0 items-center -space-x-1"
              >
                {visibleCollabs.map((participant) => (
                  <span
                    key={participant.actor_id}
                    className={`inline-flex rounded-full ring-1 ${
                      participant.has_lock
                        ? "ring-amber-500 dark:ring-amber-400"
                        : participant.mode === "editing"
                          ? "ring-blue-600 dark:ring-blue-400"
                          : "ring-zinc-300 dark:ring-neutral-600"
                    }`}
                  >
                    <UserAvatar
                      displayName={participant.display_name}
                      username={participant.username}
                      avatarUrl={participant.avatar_url}
                      size="xs"
                      className="h-4 w-4 text-[9px]"
                    />
                  </span>
                ))}
                {extraCollabs > 0 && (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-zinc-200 bg-zinc-100 px-0.5 font-mono text-[9px] font-semibold text-zinc-700 tabular-nums dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                    +{extraCollabs}
                  </span>
                )}
              </span>
            )}
            <span
              className={`shrink-0 font-mono text-xs tabular-nums ${
                isSelected
                  ? "text-blue-700 dark:text-blue-300"
                  : "text-slate-400 dark:text-neutral-500"
              }`}
            >
              {episode.duration_s.toFixed(1)}s
            </span>
          </span>
        </span>
        <span
          className={`mt-1 block truncate text-xs ${
            episode.is_deleted
              ? "text-slate-400 line-through dark:text-neutral-500"
              : isSelected
                ? "text-blue-700 dark:text-blue-300"
                : "text-slate-600 dark:text-neutral-400"
          }`}
        >
          {episode.task_summary}
        </span>
      </button>
    </div>
  );
}

const EpisodeRow = memo(EpisodeRowInner);
EpisodeRow.displayName = "EpisodeRow";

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
  canImport = true,
  canExport = true,
  presenceByEpisode,
  episodeAutoLock = false,
  onSearchChange,
  onSelectEpisode,
  onToggleMergeId,
  onClearMergeSelection,
  onMergeSelected,
  onOpenImport,
  onExportZip,
  onLoadMore,
  onClose,
  className = "",
}: EpisodeSidebarProps) {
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
  const selectedEpisode = selectedIndex >= 0 ? visibleEpisodes[selectedIndex] : null;
  const bottomSlackPx =
    visibleEpisodes.length > 0 ? Math.max(0, viewportHeight - EPISODE_ROW_HEIGHT_PX) : 0;
  const isSelectedScrolledOut =
    selectedIndex >= 0 &&
    (selectedIndex * EPISODE_ROW_HEIGHT_PX < scrollTop - 2 ||
      (selectedIndex + 1) * EPISODE_ROW_HEIGHT_PX > scrollTop + viewportHeight + 2);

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
    const container = scrollContainerRef.current;
    if (!container || selectedIndex < 0 || isLoadingEpisodes) {
      return;
    }
    if (scrollRafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
    const targetTop = computePinnedTopScrollOffset(selectedIndex, EPISODE_ROW_HEIGHT_PX);
    if (Math.abs(container.scrollTop - targetTop) > 1) {
      container.scrollTop = targetTop;
    }
    setScrollTop((prev) => (prev === targetTop ? prev : targetTop));
  }, [selectedIndex, viewportHeight, isLoadingEpisodes]);

  const handlePinnedRowClick = useCallback(
    (episodeId: string) => {
      const container = scrollContainerRef.current;
      if (container && selectedIndex >= 0) {
        if (scrollRafRef.current !== null && typeof window !== "undefined") {
          window.cancelAnimationFrame(scrollRafRef.current);
          scrollRafRef.current = null;
        }
        const targetTop = computePinnedTopScrollOffset(selectedIndex, EPISODE_ROW_HEIGHT_PX);
        container.scrollTop = targetTop;
        setScrollTop(targetTop);
      }
      onSelectEpisode(episodeId);
    },
    [onSelectEpisode, selectedIndex],
  );

  return (
    <aside
      className={`flex h-full w-full flex-col border-r border-slate-200 bg-white lg:w-64 lg:shrink-0 dark:border-neutral-800 dark:bg-neutral-900 ${className}`}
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

      {/* Virtualized episode list with selected row pinned to the top */}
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
              style={{ height: `${virtualWindow.totalHeight + bottomSlackPx}px` }}
            >
              {selectedEpisode && isSelectedScrolledOut && (
                <div className="sticky top-0 z-20 h-0 overflow-visible">
                  <div className="shadow-xs">
                    <EpisodeRow
                      episode={selectedEpisode}
                      isSelected
                      isCheckedForMerge={selectedMergeSet.has(selectedEpisode.id)}
                      isMutating={isMutating}
                      canEdit={canEdit}
                      collaborators={presenceByEpisode?.get(selectedEpisode.id)}
                      episodeAutoLock={episodeAutoLock}
                      onSelectEpisode={handlePinnedRowClick}
                      onToggleMergeId={onToggleMergeId}
                    />
                  </div>
                </div>
              )}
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
                      collaborators={presenceByEpisode?.get(ep.id)}
                      episodeAutoLock={episodeAutoLock}
                      onSelectEpisode={onSelectEpisode}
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

      {/* Compact Merge bar when 2+ episodes are checked */}
      {canEdit && selectedMergeIds.length >= 2 && (
        <div className="flex select-none items-center gap-1.5 border-t border-slate-200 bg-slate-50 p-2.5 dark:border-neutral-800 dark:bg-neutral-950">
          <Button
            size="sm"
            disabled={isMutating}
            onClick={onMergeSelected}
            className="h-8 flex-1 bg-blue-600 text-xs font-medium text-white hover:bg-blue-700 dark:hover:bg-blue-500"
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
            className="h-8 w-8 border-slate-200 bg-white text-slate-500 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
    </aside>
  );
}

export const EpisodeSidebar = memo(EpisodeSidebarInner);
EpisodeSidebar.displayName = "EpisodeSidebar";
