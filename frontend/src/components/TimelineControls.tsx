"use client";

import {
  Activity,
  ArrowLeftToLine,
  ArrowRightToLine,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  StepBack,
  StepForward,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { clampNumber, DEFAULT_FPS } from "@/lib/clipPlayback";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { PlaybackRate } from "@/types/ticklab";

const PLAYBACK_RATES: readonly PlaybackRate[] = [0.5, 1, 1.5, 2];
const TOOLTIP_DELAY_MS = 200;

interface TimelineControlsProps {
  playbackStore: PlaybackStore;
  totalFrames: number;
  fps: number;
  disabled: boolean;
  isMutating?: boolean;
  canEdit?: boolean;
  clipBoundaries?: number[];
  isTrimmed?: boolean;
  showTelemetryGraph: boolean;
  onToggleTelemetryGraph: () => void;
  onTrimStart: () => void;
  onTrimEnd: () => void;
  onSplit: () => void;
  onResetTrim: () => void;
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

function formatRateLabel(rate: PlaybackRate): string {
  return rate === 0.5 ? "0.5x" : `${rate}x`;
}

export const TimelineControls = memo(function TimelineControls({
  playbackStore,
  totalFrames,
  fps,
  disabled,
  isMutating = false,
  canEdit = true,
  clipBoundaries = [],
  isTrimmed = false,
  showTelemetryGraph,
  onToggleTelemetryGraph,
  onTrimStart,
  onTrimEnd,
  onSplit,
  onResetTrim,
}: TimelineControlsProps) {
  const status = useSyncExternalStore(
    playbackStore.subscribeStatus,
    playbackStore.getStatusSnapshot,
    playbackStore.getServerStatusSnapshot,
  );
  const { isPlaying, playbackRate } = status;

  const scrubberRef = useRef<HTMLInputElement | null>(null);
  const frameLabelRef = useRef<HTMLSpanElement | null>(null);
  const secondsLabelRef = useRef<HTMLSpanElement | null>(null);
  const stepBackBtnRef = useRef<HTMLButtonElement | null>(null);
  const stepForwardBtnRef = useRef<HTMLButtonElement | null>(null);
  const trimStartBtnRef = useRef<HTMLButtonElement | null>(null);
  const trimEndBtnRef = useRef<HTMLButtonElement | null>(null);
  const splitBtnRef = useRef<HTMLButtonElement | null>(null);

  const maxFrame = Math.max(0, totalFrames - 1);
  const trackColor = isTrimmed ? "#1d4ed8" : "#2563eb";
  const editLocked = disabled || isMutating || !canEdit;
  const canResetTrim = !editLocked && isTrimmed;

  const syncDomToFrame = useCallback(
    (frameIndex: number) => {
      const clamped = clampNumber(frameIndex, 0, maxFrame);
      const progressPct = maxFrame > 0 ? (clamped / maxFrame) * 100 : 0;

      const scrubber = scrubberRef.current;
      if (scrubber) {
        scrubber.value = String(clamped);
        scrubber.style.background = `linear-gradient(to right, ${trackColor} ${progressPct}%, var(--ticklab-scrubber-track) ${progressPct}%)`;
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
    },
    [disabled, editLocked, fps, maxFrame, totalFrames, trackColor],
  );

  useEffect(() => {
    syncDomToFrame(playbackStore.getCurrentFrame());
    return playbackStore.subscribeFrame((frame) => {
      syncDomToFrame(frame);
    });
  }, [playbackStore, syncDomToFrame]);

  return (
    <TooltipProvider delay={TOOLTIP_DELAY_MS}>
      <div className="flex shrink-0 select-none flex-col justify-center gap-2 border-t border-slate-200 bg-white px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4 md:h-16 md:gap-1.5 md:px-6 md:py-0 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="relative flex w-full items-center py-1 md:py-0">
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
              background: `linear-gradient(to right, ${trackColor} 0%, var(--ticklab-scrubber-track) 0%)`,
            }}
            className="ticklab-scrubber w-full"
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

        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2 md:grid md:grid-cols-[1fr_auto_1fr] md:items-center md:gap-3">
          {/* Left (desktop) / Row 2 (mobile): Playback transport + spaced curation edit icon toolbar */}
          <div className="order-3 flex w-full items-center justify-between sm:justify-start md:order-1 md:w-auto md:justify-self-start">
            <div className="flex items-center gap-1 sm:gap-1.5">
              <Button
                ref={stepBackBtnRef}
                variant="ghost"
                size="icon"
                onClick={() => playbackStore.stepFrame(-1)}
                disabled={disabled}
                title="Previous frame (←)"
                aria-label="Previous frame"
                className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800"
              >
                <StepBack className="h-4 w-4" />
              </Button>

              <Button
                size="icon"
                onClick={playbackStore.togglePlay}
                disabled={disabled}
                title="Play / Pause (Space)"
                aria-label={isPlaying ? "Pause" : "Play"}
                className="h-9 w-9 rounded-md bg-blue-600 text-white hover:bg-blue-700 md:h-8 md:w-8 dark:hover:bg-blue-500"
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
                className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800"
              >
                <StepForward className="h-4 w-4" />
              </Button>
            </div>

            <div aria-hidden="true" className="mx-2 h-5 w-px bg-slate-200 sm:mx-3 dark:bg-neutral-800" />

            <div className="flex items-center gap-0.5 sm:gap-1" role="group" aria-label="Curation edit actions">
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    ref={trimStartBtnRef}
                    variant="ghost"
                    size="icon"
                    onClick={onTrimStart}
                    disabled={editLocked}
                    aria-label="現在位置から開始 (I)"
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <ArrowRightToLine className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>現在位置から開始 (I)</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    ref={trimEndBtnRef}
                    variant="ghost"
                    size="icon"
                    onClick={onTrimEnd}
                    disabled={editLocked}
                    aria-label="現在位置で終了 (O)"
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <ArrowLeftToLine className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>現在位置で終了 (O)</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    ref={splitBtnRef}
                    variant="ghost"
                    size="icon"
                    onClick={onSplit}
                    disabled={editLocked}
                    aria-label="現在位置で分割 (S)"
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <Scissors className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>現在位置で分割 (S)</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={onResetTrim}
                    disabled={!canResetTrim}
                    aria-label="トリムをリセット"
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-neutral-50"
                  >
                    <RotateCcw className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>トリムをリセット</TooltipContent>
              </Tooltip>

              {isMutating && (
                <Loader2
                  aria-label="Applying edit"
                  className="ml-1 h-3.5 w-3.5 animate-spin text-blue-600 dark:text-blue-400"
                />
              )}
            </div>
          </div>

          {/* Center (desktop) / Row 1 left (mobile): Directly-mutated 60fps counters */}
          <div className="order-1 flex items-center gap-2 whitespace-nowrap font-mono text-[11px] tabular-nums text-slate-600 sm:gap-3 sm:text-xs md:order-2 md:justify-center md:gap-4 dark:text-neutral-300">
            <span ref={frameLabelRef}>{formatFrameLabel(0, totalFrames)}</span>
            <span className="text-slate-300 dark:text-neutral-700">|</span>
            <span ref={secondsLabelRef}>{formatSecondsPair(0, totalFrames, fps)}</span>
          </div>

          {/* Right (desktop) / Row 1 right (mobile): Telemetry graph toggle + Speed selector */}
          <div className="order-2 flex items-center justify-end gap-1.5 md:order-3 md:justify-self-end">
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <Button
                  variant="outline"
                  size="icon"
                  onClick={onToggleTelemetryGraph}
                  aria-label={showTelemetryGraph ? "波形グラフを非表示" : "波形グラフを表示"}
                  aria-pressed={showTelemetryGraph}
                  className={`h-7 w-7 border-slate-200 dark:border-neutral-700 ${
                    showTelemetryGraph
                      ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
                      : "bg-white text-slate-500 hover:bg-slate-100 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
                  }`}
                >
                  <Activity className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {showTelemetryGraph ? "波形グラフを非表示" : "波形グラフを表示"}
              </TooltipContent>
            </Tooltip>

            <div className="inline-flex items-center rounded-md border border-slate-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
              {PLAYBACK_RATES.map((rate) => {
                const isActive = playbackRate === rate;
                return (
                  <Button
                    key={rate}
                    variant={isActive ? "default" : "ghost"}
                    size="xs"
                    disabled={disabled}
                    onClick={() => playbackStore.setPlaybackRate(rate)}
                    className={`h-6 rounded px-2 font-mono text-xs tabular-nums ${
                      isActive
                        ? "bg-slate-900 text-white hover:bg-slate-900 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-white"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                    }`}
                  >
                    {formatRateLabel(rate)}
                  </Button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
});
