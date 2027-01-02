import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useLocale } from "@/lib/i18n";
import type { PlaybackStore } from "@/lib/playbackStore";
import {
  findSubtaskIndexAtFrame,
  moveSubtaskBoundary,
  removeSubtaskBoundary,
} from "@/lib/subtasks";
import type { SubtaskItem } from "@/types/rovon";

const MIN_LABEL_WIDTH_PCT = 5;

export interface SubtaskLaneProps {
  playbackStore: PlaybackStore;
  segments: readonly SubtaskItem[];
  totalFrames: number;
  activeSegmentIndex: number;
  disabled: boolean;
  canEdit: boolean;
  onCommitSubtasks: (next: SubtaskItem[]) => void;
  onDraggingChange?: (dragging: boolean) => void;
}

interface DragState {
  boundaryIndex: number;
  previewSegments: SubtaskItem[];
  currentFrame: number;
}

function frameToPercent(frame: number, totalFrames: number): number {
  const maxFrame = Math.max(1, totalFrames - 1);
  return Math.max(0, Math.min(100, (frame / maxFrame) * 100));
}

function spanWidthPercent(startFrame: number, endFrame: number, totalFrames: number): number {
  if (totalFrames <= 0) return 0;
  return Math.max(0, ((endFrame - startFrame) / totalFrames) * 100);
}

function spanLeftPercent(startFrame: number, totalFrames: number): number {
  if (totalFrames <= 0) return 0;
  return Math.max(0, (startFrame / totalFrames) * 100);
}

export const SubtaskLane = memo(function SubtaskLane({
  playbackStore,
  segments,
  totalFrames,
  activeSegmentIndex,
  disabled,
  canEdit,
  onCommitSubtasks,
  onDraggingChange,
}: SubtaskLaneProps) {
  const { messages } = useLocale();
  const tl = messages.studio.timeline;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const playheadRef = useRef<HTMLDivElement | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [selectedBoundaryIndex, setSelectedBoundaryIndex] = useState<number | null>(null);
  const dragStateRef = useRef<DragState | null>(null);
  dragStateRef.current = dragState;

  const displayedSegments = dragState ? dragState.previewSegments : segments;

  useEffect(() => {
    const syncPlayhead = (frame: number) => {
      const el = playheadRef.current;
      if (!el) return;
      el.style.left = `${frameToPercent(frame, totalFrames)}%`;
    };
    syncPlayhead(playbackStore.getCurrentFrame());
    return playbackStore.subscribeFrame(syncPlayhead);
  }, [playbackStore, totalFrames]);

  useEffect(() => {
    if (selectedBoundaryIndex !== null && selectedBoundaryIndex >= segments.length) {
      setSelectedBoundaryIndex(null);
    }
  }, [segments.length, selectedBoundaryIndex]);

  const clientXToFrame = useCallback(
    (clientX: number): number => {
      const node = trackRef.current;
      if (!node || totalFrames <= 1) return 0;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return Math.round(ratio * totalFrames);
    },
    [totalFrames],
  );

  const handleBoundaryPointerDown = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>, boundaryIndex: number) => {
      if (disabled || !canEdit) return;
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      setSelectedBoundaryIndex(boundaryIndex);
      const initialFrame = segments[boundaryIndex]?.start_frame ?? 0;
      const nextDrag: DragState = {
        boundaryIndex,
        previewSegments: segments.map((s) => ({ ...s })),
        currentFrame: initialFrame,
      };
      dragStateRef.current = nextDrag;
      setDragState(nextDrag);
      onDraggingChange?.(true);
    },
    [canEdit, disabled, onDraggingChange, segments],
  );

  const handleBoundaryPointerMove = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      const active = dragStateRef.current;
      if (!active) return;
      const targetFrame = clientXToFrame(event.clientX);
      const moved = moveSubtaskBoundary(segments, active.boundaryIndex, targetFrame);
      if (!moved) return;
      const nextFrame = moved[active.boundaryIndex].start_frame;
      const nextDrag: DragState = {
        boundaryIndex: active.boundaryIndex,
        previewSegments: moved,
        currentFrame: nextFrame,
      };
      dragStateRef.current = nextDrag;
      setDragState(nextDrag);
      playbackStore.seekToFrame(nextFrame);
    },
    [clientXToFrame, playbackStore, segments],
  );

  const handleBoundaryPointerUp = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      const active = dragStateRef.current;
      if (!active) return;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      dragStateRef.current = null;
      setDragState(null);
      onDraggingChange?.(false);

      const originalFrame = segments[active.boundaryIndex]?.start_frame;
      const finalFrame = active.previewSegments[active.boundaryIndex]?.start_frame;
      if (originalFrame !== undefined && finalFrame !== undefined && originalFrame !== finalFrame) {
        onCommitSubtasks(active.previewSegments);
      }
    },
    [onCommitSubtasks, onDraggingChange, segments],
  );

  const handleBoundaryKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLButtonElement>, boundaryIndex: number) => {
      if (disabled || !canEdit) return;
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        const merged = removeSubtaskBoundary(segments, boundaryIndex);
        if (merged !== null) {
          setSelectedBoundaryIndex(null);
          onCommitSubtasks(merged);
        }
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        const delta = event.key === "ArrowLeft" ? -1 : 1;
        const currFrame = segments[boundaryIndex]?.start_frame ?? 0;
        const moved = moveSubtaskBoundary(segments, boundaryIndex, currFrame + delta);
        if (moved) {
          onCommitSubtasks(moved);
          playbackStore.seekToFrame(moved[boundaryIndex].start_frame);
        }
      }
    },
    [canEdit, disabled, onCommitSubtasks, playbackStore, segments],
  );

  const handleBoundaryContextMenu = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>, boundaryIndex: number) => {
      if (disabled || !canEdit) return;
      event.preventDefault();
      event.stopPropagation();
      const merged = removeSubtaskBoundary(segments, boundaryIndex);
      if (merged !== null) {
        setSelectedBoundaryIndex(null);
        onCommitSubtasks(merged);
      }
    },
    [canEdit, disabled, onCommitSubtasks, segments],
  );

  const resolvedActiveIndex =
    dragState !== null
      ? findSubtaskIndexAtFrame(dragState.previewSegments, dragState.currentFrame)
      : activeSegmentIndex;

  return (
    <div
      data-testid="subtask-lane"
      className="flex h-7 w-full shrink-0 items-center"
    >
      <div
        ref={trackRef}
        className="relative h-6 w-full rounded-sm border border-teal-200/80 bg-teal-50/40 dark:border-teal-900/60 dark:bg-teal-950/25"
      >
        {displayedSegments.map((seg, idx) => {
          const leftPct = spanLeftPercent(seg.start_frame, totalFrames);
          const widthPct = spanWidthPercent(seg.start_frame, seg.end_frame, totalFrames);
          const isActive = idx === resolvedActiveIndex;
          const displayLabel = seg.label || tl.subtaskUnlabeled;
          const tooltipText = `${displayLabel} (#${seg.start_frame}–#${seg.end_frame - 1})`;

          return (
            <button
              key={seg.id}
              type="button"
              disabled={disabled}
              onClick={() => {
                setSelectedBoundaryIndex(null);
                playbackStore.seekToFrame(seg.start_frame);
              }}
              title={tooltipText}
              aria-label={tooltipText}
              style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
              className={`absolute inset-y-0 flex items-center overflow-hidden border-r border-teal-300/70 px-1.5 text-left text-[11px] font-medium transition-colors last:border-r-0 dark:border-teal-800/70 ${
                isActive
                  ? "bg-teal-500/20 text-teal-950 ring-1 ring-inset ring-teal-600/80 dark:bg-teal-500/25 dark:text-teal-50 dark:ring-teal-400/80"
                  : seg.label
                    ? "bg-teal-100/60 text-teal-900 hover:bg-teal-200/60 dark:bg-teal-900/35 dark:text-teal-200 dark:hover:bg-teal-900/55"
                    : "bg-transparent text-teal-700/70 hover:bg-teal-100/40 dark:text-teal-400/70 dark:hover:bg-teal-900/30"
              }`}
            >
              {widthPct >= MIN_LABEL_WIDTH_PCT && (
                <span className="truncate leading-none">{displayLabel}</span>
              )}
            </button>
          );
        })}

        {displayedSegments.slice(1).map((seg, offset) => {
          const boundaryIndex = offset + 1;
          const leftPct = spanLeftPercent(seg.start_frame, totalFrames);
          const isDragging = dragState?.boundaryIndex === boundaryIndex;
          const isSelected = selectedBoundaryIndex === boundaryIndex;

          return (
            <button
              key={`boundary-${seg.id}`}
              type="button"
              role="slider"
              aria-label={tl.subtaskBoundaryHandle}
              aria-valuemin={displayedSegments[boundaryIndex - 1].start_frame + 1}
              aria-valuemax={seg.end_frame - 1}
              aria-valuenow={seg.start_frame}
              disabled={disabled || !canEdit}
              title={canEdit ? `${tl.subtaskBoundaryHandle} (#${seg.start_frame})` : `#${seg.start_frame}`}
              onPointerDown={(e) => handleBoundaryPointerDown(e, boundaryIndex)}
              onPointerMove={handleBoundaryPointerMove}
              onPointerUp={handleBoundaryPointerUp}
              onPointerCancel={handleBoundaryPointerUp}
              onKeyDown={(e) => handleBoundaryKeyDown(e, boundaryIndex)}
              onContextMenu={(e) => handleBoundaryContextMenu(e, boundaryIndex)}
              style={{ left: `${leftPct}%` }}
              className={`group absolute inset-y-0 z-10 w-2.5 -translate-x-1/2 touch-none focus:outline-none ${
                canEdit && !disabled ? "cursor-col-resize" : "cursor-default"
              }`}
            >
              <span
                aria-hidden="true"
                className={`mx-auto block h-full rounded-full transition-colors ${
                  isDragging
                    ? "w-1 bg-teal-600 dark:bg-teal-300"
                    : isSelected
                      ? "w-1 bg-teal-500 ring-2 ring-teal-400/50 dark:bg-teal-400"
                      : "w-0.5 bg-teal-600/80 group-hover:w-1 group-hover:bg-teal-700 dark:bg-teal-400/80 dark:group-hover:bg-teal-300"
                }`}
              />
              {isDragging && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-neutral-900 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white shadow dark:bg-neutral-100 dark:text-neutral-950"
                >
                  #{dragState.currentFrame}
                </span>
              )}
            </button>
          );
        })}

        {/* Direct-DOM 60fps playhead indicator aligned with timeline and telemetry graph */}
        <div
          ref={playheadRef}
          aria-hidden="true"
          style={{ left: "0%" }}
          className="pointer-events-none absolute inset-y-0 z-20 w-0.5 -translate-x-1/2 bg-[#0a4c95] dark:bg-blue-400"
        />
      </div>
    </div>
  );
});
