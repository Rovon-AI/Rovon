"use client";

import {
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
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { PlaybackRate } from "@/types/ticklab";

const PLAYBACK_RATES: readonly PlaybackRate[] = [0.5, 1, 2];
const TOOLTIP_DELAY_MS = 200;

interface TimelineControlsProps {
  currentFrame: number;
  totalFrames: number;
  fps: number;
  isPlaying: boolean;
  playbackRate: PlaybackRate;
  disabled: boolean;
  isMutating?: boolean;
  clipBoundaries?: number[];
  isTrimmed?: boolean;
  onTogglePlay: () => void;
  onStepFrame: (delta: number) => void;
  onSeekFrame: (frameIndex: number) => void;
  onChangePlaybackRate: (rate: PlaybackRate) => void;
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
  const safeFps = fps > 0 ? fps : 30;
  const currentSec = (Math.max(0, frameIndex) / safeFps).toFixed(2).padStart(5, "0");
  const totalSec = (Math.max(0, totalFrames) / safeFps).toFixed(2).padStart(5, "0");
  return `${currentSec}s / ${totalSec}s`;
}

function formatRateLabel(rate: PlaybackRate): string {
  return rate === 0.5 ? "0.5x" : `${rate}x`;
}

export function TimelineControls({
  currentFrame,
  totalFrames,
  fps,
  isPlaying,
  playbackRate,
  disabled,
  isMutating = false,
  clipBoundaries = [],
  isTrimmed = false,
  onTogglePlay,
  onStepFrame,
  onSeekFrame,
  onChangePlaybackRate,
  onTrimStart,
  onTrimEnd,
  onSplit,
  onResetTrim,
}: TimelineControlsProps) {
  const maxFrame = Math.max(0, totalFrames - 1);
  const clampedFrame = Math.min(Math.max(0, currentFrame), maxFrame);
  const progressPct = maxFrame > 0 ? (clampedFrame / maxFrame) * 100 : 0;
  const trackColor = isTrimmed ? "#1d4ed8" : "#2563eb";

  const canTrimStart = !disabled && !isMutating && totalFrames > 1 && clampedFrame > 0;
  const canTrimEnd = !disabled && !isMutating && totalFrames > 1 && clampedFrame < maxFrame;
  const canSplit = !disabled && !isMutating && clampedFrame > 0 && clampedFrame < maxFrame;
  const canResetTrim = !disabled && !isMutating && isTrimmed;

  return (
    <TooltipProvider delay={TOOLTIP_DELAY_MS}>
      <div className="flex shrink-0 flex-col justify-center gap-2 border-t border-slate-200 bg-white px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-4 md:h-16 md:gap-1.5 md:px-6 md:py-0">
        <div className="relative flex w-full items-center py-1 md:py-0">
          <input
            type="range"
            aria-label="Episode frame scrubber"
            min={0}
            max={maxFrame}
            step={1}
            value={clampedFrame}
            disabled={disabled || totalFrames <= 0}
            onChange={(event) => onSeekFrame(Number(event.target.value))}
            style={{
              background: `linear-gradient(to right, ${trackColor} ${progressPct}%, #e2e8f0 ${progressPct}%)`,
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
          <div className="order-3 flex w-full items-center justify-between sm:justify-start md:order-1 md:w-auto">
            <div className="flex items-center gap-1 sm:gap-1.5">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => onStepFrame(-1)}
                disabled={disabled || clampedFrame <= 0}
                title="Previous frame (←)"
                aria-label="Previous frame"
                className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 md:h-8 md:w-8"
              >
                <StepBack className="h-4 w-4" />
              </Button>

              <Button
                size="icon"
                onClick={onTogglePlay}
                disabled={disabled}
                title="Play / Pause (Space)"
                aria-label={isPlaying ? "Pause" : "Play"}
                className="h-9 w-9 rounded-md bg-blue-600 text-white hover:bg-blue-700 md:h-8 md:w-8"
              >
                {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </Button>

              <Button
                variant="ghost"
                size="icon"
                onClick={() => onStepFrame(1)}
                disabled={disabled || clampedFrame >= maxFrame}
                title="Next frame (→)"
                aria-label="Next frame"
                className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 md:h-8 md:w-8"
              >
                <StepForward className="h-4 w-4" />
              </Button>
            </div>

            <div aria-hidden="true" className="mx-2 h-5 w-px bg-slate-200 sm:mx-3" />

            <div className="flex items-center gap-0.5 sm:gap-1" role="group" aria-label="Curation edit actions">
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={onTrimStart}
                    disabled={!canTrimStart}
                    aria-label="現在位置から開始 (I)"
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8"
                  >
                    <ArrowRightToLine className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>現在位置から開始 (I)</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={onTrimEnd}
                    disabled={!canTrimEnd}
                    aria-label="現在位置で終了 (O)"
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8"
                  >
                    <ArrowLeftToLine className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>現在位置で終了 (O)</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex" />}>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={onSplit}
                    disabled={!canSplit}
                    aria-label="現在位置で分割 (S)"
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8"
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
                    className="h-9 w-9 rounded-md text-slate-600 hover:bg-slate-100 hover:text-slate-900 md:h-8 md:w-8"
                  >
                    <RotateCcw className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>トリムをリセット</TooltipContent>
              </Tooltip>

              {isMutating && (
                <Loader2
                  aria-label="Applying edit"
                  className="ml-1 h-3.5 w-3.5 animate-spin text-blue-600"
                />
              )}
            </div>
          </div>

          {/* Center (desktop) / Row 1 left (mobile): Frame & duration counters */}
          <div className="order-1 flex items-center gap-2 font-mono text-[11px] tabular-nums text-slate-600 sm:gap-3 sm:text-xs md:order-2 md:justify-center md:gap-4">
            <span>{formatFrameLabel(clampedFrame, totalFrames)}</span>
            <span className="text-slate-300">|</span>
            <span>{formatSecondsPair(clampedFrame, totalFrames, fps)}</span>
          </div>

          {/* Right (desktop) / Row 1 right (mobile): Speed selector */}
          <div className="order-2 flex items-center justify-end md:order-3">
            <div className="inline-flex items-center rounded-md border border-slate-200 bg-white p-0.5">
              {PLAYBACK_RATES.map((rate) => {
                const isActive = playbackRate === rate;
                return (
                  <Button
                    key={rate}
                    variant={isActive ? "default" : "ghost"}
                    size="xs"
                    disabled={disabled}
                    onClick={() => onChangePlaybackRate(rate)}
                    className={`h-6 rounded px-2 font-mono text-xs tabular-nums ${
                      isActive
                        ? "bg-slate-900 text-white hover:bg-slate-900"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"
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
}
