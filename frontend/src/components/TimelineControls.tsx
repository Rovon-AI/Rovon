import {
  ArrowLeftToLine,
  ArrowRightToLine,
  BookmarkPlus,
  Loader2,
  Pause,
  Play,
  Scissors,
  StepBack,
  StepForward,
  Undo2,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { SubtaskLane } from "@/components/studio/SubtaskLane";
import { TimelineRateAndTelemetry } from "@/components/studio/TimelineRateAndTelemetry";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { clampNumber, DEFAULT_FPS } from "@/lib/clipPlayback";
import { useLocale } from "@/lib/i18n";
import type { PlaybackStore } from "@/lib/playbackStore";
import {
  findSubtaskIndexAtFrame,
  getEffectiveSubtasks,
  splitSubtaskAtFrame,
  updateSubtaskLabel,
} from "@/lib/subtasks";
import type { SubtaskItem } from "@/types/rovon";

const TOOLTIP_DELAY_MS = 50;

interface TimelineControlsProps {
  playbackStore: PlaybackStore;
  totalFrames: number;
  fps: number;
  disabled: boolean;
  isMutating?: boolean;
  canEdit?: boolean;
  clipBoundaries?: number[];
  subtasks?: SubtaskItem[];
  isTrimmed?: boolean;
  showTelemetryGraph: boolean;
  onToggleTelemetryGraph: () => void;
  onTrimStart: () => void;
  onTrimEnd: () => void;
  onSplit: () => void;
  onResetTrim: () => void;
  onUpdateSubtasks?: (next: SubtaskItem[]) => void;
  onSubtaskDraggingChange?: (dragging: boolean) => void;
}

function formatFrameLabel(frameIndex: number, totalFrames: number): string {
  const digits = Math.max(3, String(totalFrames).length);
  const currentText = String(frameIndex).padStart(digits, "0");
  const totalText = String(totalFrames).padStart(digits, "0");
  return `Frame ${currentText} / ${totalText}`;
}

function formatSecondsPair(frameIndex: number, totalFrames: number, fps: number): string {
  const safeFps = fps > 0 ? fps : DEFAULT_FPS;
  const currentSec = (Math.max(0, frameIndex) / safeFps).toFixed(2).padStart(5, "0");
  const totalSec = (Math.max(0, totalFrames) / safeFps).toFixed(2).padStart(5, "0");
  return `${currentSec}s / ${totalSec}s`;
}

export const TimelineControls = memo(function TimelineControls({
  playbackStore,
  totalFrames,
  fps,
  disabled,
  isMutating = false,
  canEdit = true,
  clipBoundaries = [],
  subtasks,
  isTrimmed = false,
  showTelemetryGraph,
  onToggleTelemetryGraph,
  onTrimStart,
  onTrimEnd,
  onSplit,
  onResetTrim,
  onUpdateSubtasks,
  onSubtaskDraggingChange,
}: TimelineControlsProps) {
  const status = useSyncExternalStore(
    playbackStore.subscribeStatus,
    playbackStore.getStatusSnapshot,
    playbackStore.getServerStatusSnapshot,
  );
  const { isPlaying, playbackRate } = status;

  const scrubberRef = useRef<HTMLInputElement | null>(null);
  const controlsRowRef = useRef<HTMLDivElement | null>(null);
  const labelInputRef = useRef<HTMLInputElement | null>(null);
  const [compactRate, setCompactRate] = useState(false);
  const frameLabelRef = useRef<HTMLSpanElement | null>(null);
  const secondsLabelRef = useRef<HTMLSpanElement | null>(null);
  const stepBackBtnRef = useRef<HTMLButtonElement | null>(null);
  const stepForwardBtnRef = useRef<HTMLButtonElement | null>(null);
  const trimStartBtnRef = useRef<HTMLButtonElement | null>(null);
  const trimEndBtnRef = useRef<HTMLButtonElement | null>(null);
  const splitBtnRef = useRef<HTMLButtonElement | null>(null);
  const addBoundaryBtnRef = useRef<HTMLButtonElement | null>(null);

  const effectiveSubtasks = useMemo(
    () => getEffectiveSubtasks(subtasks, totalFrames),
    [subtasks, totalFrames],
  );
  const effectiveSubtasksRef = useRef<SubtaskItem[]>(effectiveSubtasks);
  effectiveSubtasksRef.current = effectiveSubtasks;

  const [activeSegmentIndex, setActiveSegmentIndex] = useState<number>(() =>
    findSubtaskIndexAtFrame(effectiveSubtasks, playbackStore.getCurrentFrame()),
  );
  const [labelDraft, setLabelDraft] = useState<string>("");
  const isLabelFocusedRef = useRef<boolean>(false);
  const labelDirtyRef = useRef<boolean>(false);
  const editingSegmentIndexRef = useRef<number>(-1);
  const activeSegmentIndexRef = useRef<number>(activeSegmentIndex);
  activeSegmentIndexRef.current = activeSegmentIndex;

  const { messages } = useLocale();
  const tl = messages.studio.timeline;
  const maxFrame = Math.max(0, totalFrames - 1);
  const trackColor = isTrimmed ? "var(--rovon-brand-hover)" : "var(--rovon-brand)";
  const editLocked = disabled || isMutating || !canEdit;
  const canResetTrim = !editLocked && isTrimmed;

  useEffect(() => {
    const idx = findSubtaskIndexAtFrame(effectiveSubtasks, playbackStore.getCurrentFrame());
    setActiveSegmentIndex(idx);
    if (!isLabelFocusedRef.current && !labelDirtyRef.current) {
      setLabelDraft(idx >= 0 ? (effectiveSubtasks[idx]?.label ?? "") : "");
    }
  }, [effectiveSubtasks, playbackStore]);

  const syncDomToFrame = useCallback(
    (frameIndex: number) => {
      const clamped = clampNumber(frameIndex, 0, maxFrame);
      const progressPct = maxFrame > 0 ? (clamped / maxFrame) * 100 : 0;

      const scrubber = scrubberRef.current;
      if (scrubber) {
        scrubber.value = String(clamped);
        scrubber.style.background = `linear-gradient(to right, ${trackColor} ${progressPct}%, var(--rovon-scrubber-track) ${progressPct}%)`;
      }
      if (frameLabelRef.current) {
        frameLabelRef.current.textContent = formatFrameLabel(clamped, totalFrames);
      }
      if (secondsLabelRef.current) {
        secondsLabelRef.current.textContent = formatSecondsPair(clamped, totalFrames, fps);
      }
      if (stepBackBtnRef.current) {
        stepBackBtnRef.current.disabled = disabled || clamped <= 0;
      }
      if (stepForwardBtnRef.current) {
        stepForwardBtnRef.current.disabled = disabled || clamped >= maxFrame;
      }
      if (trimStartBtnRef.current) {
        trimStartBtnRef.current.disabled =
          editLocked || totalFrames <= 1 || clamped <= 0;
      }
      if (trimEndBtnRef.current) {
        trimEndBtnRef.current.disabled =
          editLocked || totalFrames <= 1 || clamped >= maxFrame;
      }
      if (splitBtnRef.current) {
        splitBtnRef.current.disabled =
          editLocked || clamped <= 0 || clamped >= maxFrame;
      }
      if (addBoundaryBtnRef.current) {
        const segs = effectiveSubtasksRef.current;
        const onExistingBoundary = segs.some((s) => s.start_frame === clamped);
        addBoundaryBtnRef.current.disabled =
          editLocked || !onUpdateSubtasks || totalFrames < 2 || clamped <= 0 || clamped >= totalFrames || onExistingBoundary;
      }

      const nextIdx = findSubtaskIndexAtFrame(effectiveSubtasksRef.current, clamped);
      if (nextIdx !== activeSegmentIndexRef.current) {
        activeSegmentIndexRef.current = nextIdx;
        setActiveSegmentIndex(nextIdx);
        if (!isLabelFocusedRef.current && !labelDirtyRef.current) {
          setLabelDraft(nextIdx >= 0 ? (effectiveSubtasksRef.current[nextIdx]?.label ?? "") : "");
        }
      }
    },
    [disabled, editLocked, fps, maxFrame, onUpdateSubtasks, totalFrames, trackColor],
  );

  useEffect(() => {
    syncDomToFrame(playbackStore.getCurrentFrame());
    return playbackStore.subscribeFrame((frame) => {
      syncDomToFrame(frame);
    });
  }, [playbackStore, syncDomToFrame]);

  useEffect(() => {
    const node = controlsRowRef.current;
    if (!node) return;

    const updateCompactRate = () => setCompactRate(node.clientWidth < 860);
    updateCompactRate();
    if (typeof ResizeObserver === "undefined") {
      if (typeof window !== "undefined") {
        window.addEventListener("resize", updateCompactRate);
        return () => window.removeEventListener("resize", updateCompactRate);
      }
      return;
    }

    const observer = new ResizeObserver(updateCompactRate);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const commitLabelDraft = useCallback(
    (segmentIdx: number, draft: string) => {
      labelDirtyRef.current = false;
      if (!onUpdateSubtasks || editLocked || segmentIdx < 0) return;
      const updated = updateSubtaskLabel(subtasks, totalFrames, segmentIdx, draft);
      if (updated !== null) {
        onUpdateSubtasks(updated);
      }
    },
    [editLocked, onUpdateSubtasks, subtasks, totalFrames],
  );

  const handleAddBoundaryClick = useCallback(() => {
    if (!onUpdateSubtasks || editLocked) return;
    const frame = playbackStore.getLiveFrame();
    const next = splitSubtaskAtFrame(subtasks, totalFrames, frame);
    if (next) {
      onUpdateSubtasks(next);
    }
  }, [editLocked, onUpdateSubtasks, playbackStore, subtasks, totalFrames]);

  const handleLabelKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        labelDirtyRef.current = false;
        const currentLabel =
          activeSegmentIndex >= 0 ? (effectiveSubtasks[activeSegmentIndex]?.label ?? "") : "";
        setLabelDraft(currentLabel);
        event.currentTarget.blur();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const segs = effectiveSubtasksRef.current;
        const currentIdx = findSubtaskIndexAtFrame(segs, playbackStore.getLiveFrame());
        commitLabelDraft(currentIdx, labelDraft);
        const nextIdx = currentIdx + 1;
        if (nextIdx < segs.length) {
          const nextSeg = segs[nextIdx];
          setActiveSegmentIndex(nextIdx);
          setLabelDraft(nextSeg.label);
          playbackStore.seekToFrame(nextSeg.start_frame);
          // Keep focus in the label input for continuous keyboard-only labeling.
          labelInputRef.current?.focus();
        } else {
          // On the last segment, save and blur so Space/playback shortcuts resume immediately.
          event.currentTarget.blur();
        }
      }
    },
    [activeSegmentIndex, commitLabelDraft, effectiveSubtasks, labelDraft, playbackStore],
  );

  const handleCommitSubtasks = useCallback(
    (next: SubtaskItem[]) => {
      if (!onUpdateSubtasks || editLocked) return;
      onUpdateSubtasks(next);
    },
    [editLocked, onUpdateSubtasks],
  );

  const showSubtaskLane = Boolean(onUpdateSubtasks) && totalFrames > 0;
  const activeSegment = activeSegmentIndex >= 0 ? effectiveSubtasks[activeSegmentIndex] : null;
  const timelineInsetStyle = {
    paddingLeft: "var(--rovon-timeline-inset-left, 24px)",
    paddingRight: "var(--rovon-timeline-inset-right, 24px)",
  };

  return (
    <TooltipProvider delay={TOOLTIP_DELAY_MS}>
      <div className="flex shrink-0 select-none flex-col justify-center gap-1.5 border-t border-neutral-200 bg-white pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:pb-2 dark:border-neutral-800 dark:bg-neutral-900">
        {showSubtaskLane && (
          <div style={timelineInsetStyle} className="w-full">
            <SubtaskLane
              playbackStore={playbackStore}
              segments={effectiveSubtasks}
              totalFrames={totalFrames}
              activeSegmentIndex={activeSegmentIndex}
              disabled={disabled || isMutating}
              canEdit={canEdit}
              onCommitSubtasks={handleCommitSubtasks}
              onDraggingChange={onSubtaskDraggingChange}
            />
          </div>
        )}

        <div style={timelineInsetStyle} className="relative flex w-full items-center py-0.5 md:py-0">
          <div className="relative flex w-full items-center">
            <input
              ref={scrubberRef}
              type="range"
              aria-label="Episode frame scrubber"
              min={0}
              max={maxFrame}
              step={1}
              defaultValue={0}
              disabled={disabled || totalFrames <= 0}
              onChange={(event) => playbackStore.seekToFrame(Number(event.target.value))}
              style={{
                background: `linear-gradient(to right, ${trackColor} 0%, var(--rovon-scrubber-track) 0%)`,
              }}
              className="rovon-scrubber w-full"
            />

            {maxFrame > 0 &&
              clipBoundaries
                .filter((boundary) => boundary > 0 && boundary <= maxFrame)
                .map((boundary) => (
                  <span
                    key={boundary}
                    aria-hidden="true"
                    title={`Clip boundary at frame #${boundary}`}
                    style={{ left: `${(boundary / maxFrame) * 100}%` }}
                    className="pointer-events-none absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-amber-500"
                  />
                ))}
          </div>
        </div>

        <div
          ref={controlsRowRef}
          className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-2 px-3 sm:px-4 md:flex-nowrap md:gap-3 md:px-6"
        >
          {/* Left (desktop): Playback transport + curation edit icon toolbar */}
          <div className="order-3 flex w-full items-center justify-between sm:justify-start md:order-1 md:w-auto md:shrink-0">
            <div className="flex items-center gap-1 sm:gap-1.5">
              <Button
                ref={stepBackBtnRef}
                variant="ghost"
                size="icon"
                onClick={() => playbackStore.stepFrame(-1)}
                disabled={disabled}
                title="Previous frame (←)"
                aria-label="Previous frame"
                className="h-9 w-9 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
              >
                <StepBack className="h-4 w-4" />
              </Button>

              <Button
                size="icon"
                onClick={playbackStore.togglePlay}
                disabled={disabled}
                title="Play / Pause (Space)"
                aria-label={isPlaying ? "Pause" : "Play"}
                className="h-9 w-9 rounded bg-[#0a4c95] text-white hover:bg-[#083c78] md:h-8 md:w-8 dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </Button>

              <Button
                ref={stepForwardBtnRef}
                variant="ghost"
                size="icon"
                onClick={() => playbackStore.stepFrame(1)}
                disabled={disabled}
                title="Next frame (→)"
                aria-label="Next frame"
                className="h-9 w-9 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
              >
                <StepForward className="h-4 w-4" />
              </Button>
            </div>

            <div aria-hidden="true" className="mx-2 h-5 w-px bg-neutral-200 sm:mx-2.5 dark:bg-neutral-800" />

            <div className="flex items-center gap-0.5 sm:gap-1" role="group" aria-label="Trim range actions">
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    ref={trimStartBtnRef}
                    variant="ghost"
                    size="icon"
                    onClick={onTrimStart}
                    disabled={editLocked}
                    aria-label={tl.trimStart}
                    className="h-9 w-9 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <ArrowRightToLine className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{tl.trimStart}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    ref={trimEndBtnRef}
                    variant="ghost"
                    size="icon"
                    onClick={onTrimEnd}
                    disabled={editLocked}
                    aria-label={tl.trimEnd}
                    className="h-9 w-9 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <ArrowLeftToLine className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{tl.trimEnd}</TooltipContent>
              </Tooltip>

              <div aria-hidden="true" className="mx-1 h-5 w-px bg-neutral-200 dark:bg-neutral-800" />
            </div>

            <div className="flex items-center gap-0.5 sm:gap-1" role="group" aria-label="Split, subtask, and reset actions">
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    ref={splitBtnRef}
                    variant="ghost"
                    size="icon"
                    onClick={onSplit}
                    disabled={editLocked}
                    aria-label={tl.splitEpisode}
                    className="h-9 w-9 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <Scissors className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{tl.splitEpisode}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    ref={addBoundaryBtnRef}
                    variant="ghost"
                    size="icon"
                    onClick={handleAddBoundaryClick}
                    disabled={editLocked || !onUpdateSubtasks}
                    aria-label={tl.addSubtaskBoundary}
                    className="h-9 w-9 rounded text-teal-700 hover:bg-teal-50 hover:text-teal-900 md:h-8 md:w-8 dark:text-teal-300 dark:hover:bg-teal-950/60 dark:hover:text-teal-100"
                  >
                    <BookmarkPlus className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{tl.addSubtaskBoundary}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={onResetTrim}
                    disabled={!canResetTrim}
                    aria-label={tl.resetTrim}
                    className="h-9 w-9 rounded text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <Undo2 className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{tl.resetTrim}</TooltipContent>
              </Tooltip>

              {isMutating && (
                <Loader2
                  aria-label="Applying edit"
                  className="ml-1 h-3.5 w-3.5 animate-spin text-[#0a4c95] dark:text-blue-400"
                />
              )}
            </div>
          </div>

          {/* Center (desktop): Subtask label input for the segment under the playhead */}
          {onUpdateSubtasks && (
            <div className="order-4 flex min-w-0 flex-1 items-center justify-center md:order-2">
              <div className="flex w-full max-w-64 items-center gap-1.5">
                {activeSegment && (
                  <span className="hidden shrink-0 rounded bg-teal-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-teal-800 sm:inline dark:bg-teal-950/70 dark:text-teal-200">
                    {activeSegmentIndex + 1}/{effectiveSubtasks.length}
                  </span>
                )}
                <input
                  ref={labelInputRef}
                  type="text"
                  value={labelDraft}
                  disabled={disabled || !canEdit || !activeSegment}
                  readOnly={isMutating}
                  placeholder={tl.subtaskLabelPlaceholder}
                  aria-label={tl.subtaskLabelAria}
                  onFocus={() => {
                    isLabelFocusedRef.current = true;
                    editingSegmentIndexRef.current = activeSegmentIndexRef.current;
                  }}
                  onChange={(event) => {
                    labelDirtyRef.current = true;
                    setLabelDraft(event.target.value);
                  }}
                  onBlur={() => {
                    isLabelFocusedRef.current = false;
                    const targetIdx =
                      editingSegmentIndexRef.current >= 0
                        ? editingSegmentIndexRef.current
                        : activeSegmentIndexRef.current;
                    editingSegmentIndexRef.current = -1;
                    if (labelDirtyRef.current) {
                      commitLabelDraft(targetIdx, labelDraft);
                    }
                  }}
                  onKeyDown={handleLabelKeyDown}
                  className="h-7 min-w-0 flex-1 rounded border border-neutral-200 bg-white px-2 text-xs text-neutral-900 placeholder:text-neutral-400 focus:border-teal-600 focus:outline-none focus:ring-1 focus:ring-teal-600/30 disabled:cursor-not-allowed disabled:bg-neutral-50 disabled:text-neutral-400 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus:border-teal-400 dark:disabled:bg-neutral-900"
                />
              </div>
            </div>
          )}

          {/* Right-middle (desktop): Directly-mutated 60fps counters */}
          <div className="order-1 flex shrink-0 items-center gap-1.5 whitespace-nowrap font-mono text-[11px] tabular-nums text-neutral-600 sm:gap-2 md:order-3 md:text-xs dark:text-neutral-300">
            <span ref={frameLabelRef}>{formatFrameLabel(0, totalFrames)}</span>
            <span className="hidden text-neutral-300 xl:inline dark:text-neutral-700">|</span>
            <span ref={secondsLabelRef} className="hidden xl:inline">
              {formatSecondsPair(0, totalFrames, fps)}
            </span>
          </div>

          <TimelineRateAndTelemetry
            playbackRate={playbackRate}
            compactRate={compactRate}
            disabled={disabled}
            showTelemetryGraph={showTelemetryGraph}
            playbackStore={playbackStore}
            onToggleTelemetryGraph={onToggleTelemetryGraph}
          />
        </div>
      </div>
    </TooltipProvider>
  );
});
