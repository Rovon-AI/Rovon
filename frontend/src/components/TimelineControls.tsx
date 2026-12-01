"use client";

import { Pause, Play, StepBack, StepForward } from "lucide-react";
import type { PlaybackRate } from "@/types/ticklab";

const PLAYBACK_RATES: readonly PlaybackRate[] = [0.5, 1, 2];

interface TimelineControlsProps {
  currentFrame: number;
  totalFrames: number;
  fps: number;
  isPlaying: boolean;
  playbackRate: PlaybackRate;
  disabled: boolean;
  onTogglePlay: () => void;
  onStepFrame: (delta: number) => void;
  onSeekFrame: (frameIndex: number) => void;
  onChangePlaybackRate: (rate: PlaybackRate) => void;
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
  onTogglePlay,
  onStepFrame,
  onSeekFrame,
  onChangePlaybackRate,
}: TimelineControlsProps) {
  const maxFrame = Math.max(0, totalFrames - 1);
  const clampedFrame = Math.min(Math.max(0, currentFrame), maxFrame);
  const progressPct = maxFrame > 0 ? (clampedFrame / maxFrame) * 100 : 0;

  return (
    <div className="flex h-16 shrink-0 flex-col justify-center gap-1.5 border-t border-slate-200 bg-white px-6">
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
          background: `linear-gradient(to right, #2563eb ${progressPct}%, #e2e8f0 ${progressPct}%)`,
        }}
        className="ticklab-scrubber w-full"
      />

      <div className="grid grid-cols-3 items-center">
        {/* Left: Playback transport */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onStepFrame(-1)}
            disabled={disabled || clampedFrame <= 0}
            title="Previous frame (←)"
            aria-label="Previous frame"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <StepBack className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            disabled={disabled}
            title="Play / Pause (Space)"
            aria-label={isPlaying ? "Pause" : "Play"}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-blue-600 text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={() => onStepFrame(1)}
            disabled={disabled || clampedFrame >= maxFrame}
            title="Next frame (→)"
            aria-label="Next frame"
            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <StepForward className="h-4 w-4" />
          </button>
        </div>

        {/* Center: Frame & duration counters */}
        <div className="flex items-center justify-center gap-4 font-mono text-xs tabular-nums text-slate-600">
          <span>{formatFrameLabel(clampedFrame, totalFrames)}</span>
          <span className="text-slate-300">|</span>
          <span>{formatSecondsPair(clampedFrame, totalFrames, fps)}</span>
        </div>

        {/* Right: Speed selector */}
        <div className="flex items-center justify-end">
          <div className="inline-flex items-center rounded-md border border-slate-200 bg-white p-0.5">
            {PLAYBACK_RATES.map((rate) => {
              const isActive = playbackRate === rate;
              return (
                <button
                  key={rate}
                  type="button"
                  disabled={disabled}
                  onClick={() => onChangePlaybackRate(rate)}
                  className={`rounded px-2 py-0.5 font-mono text-xs tabular-nums transition-colors ${
                    isActive
                      ? "bg-slate-900 text-white"
                      : "text-slate-500 hover:bg-slate-100"
                  }`}
                >
                  {formatRateLabel(rate)}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
