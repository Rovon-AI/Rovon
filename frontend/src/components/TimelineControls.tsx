"use client";

import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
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

function formatTimecode(frameIndex: number, fps: number): string {
  const safeFps = fps > 0 ? fps : 30;
  const totalSeconds = Math.max(0, frameIndex / safeFps);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${seconds.toFixed(3).padStart(6, "0")}`;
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
  const currentTimecode = formatTimecode(currentFrame, fps);
  const totalTimecode = formatTimecode(maxFrame, fps);

  return (
    <div className="border-t border-[#232d3b] bg-[#0f141b] px-4 py-2.5">
      {/* Seek slider */}
      <div className="mb-2 flex items-center gap-3">
        <input
          type="range"
          aria-label="Episode frame scrubber"
          min={0}
          max={maxFrame}
          step={1}
          value={Math.min(currentFrame, maxFrame)}
          disabled={disabled || totalFrames <= 0}
          onChange={(event) => onSeekFrame(Number(event.target.value))}
          className="h-1.5 w-full cursor-pointer accent-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
        />
      </div>

      {/* Transport & telemetry bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onStepFrame(-1)}
            disabled={disabled || currentFrame <= 0}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-[#2b3748] bg-[#161d27] text-slate-200 transition hover:border-cyan-400/60 hover:text-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
            title="1フレーム戻る (←)"
            aria-label="Previous frame"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            disabled={disabled}
            className="inline-flex h-7 items-center gap-1.5 rounded border border-cyan-500/60 bg-cyan-500/15 px-3 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:opacity-40"
            title="再生 / 一時停止 (Space)"
          >
            {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            <span>{isPlaying ? "一時停止" : "再生"}</span>
          </button>

          <button
            type="button"
            onClick={() => onStepFrame(1)}
            disabled={disabled || currentFrame >= maxFrame}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-[#2b3748] bg-[#161d27] text-slate-200 transition hover:border-cyan-400/60 hover:text-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
            title="1フレーム進む (→)"
            aria-label="Next frame"
          >
            <ChevronRight className="h-4 w-4" />
          </button>

          <div className="ml-2 flex items-center rounded border border-[#2b3748] bg-[#090c10] p-0.5">
            {PLAYBACK_RATES.map((rate) => {
              const active = playbackRate === rate;
              return (
                <button
                  key={rate}
                  type="button"
                  disabled={disabled}
                  onClick={() => onChangePlaybackRate(rate)}
                  className={`rounded px-2 py-0.5 font-mono-tech text-[11px] transition ${
                    active
                      ? "bg-cyan-500/25 font-semibold text-cyan-200"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {rate.toFixed(1)}x
                </button>
              );
            })}
          </div>
        </div>

        {/* Frame & timecode counters */}
        <div className="flex items-center gap-4 font-mono-tech text-xs">
          <div className="text-slate-300">
            <span className="text-slate-500">FRAME </span>
            <span className="font-semibold text-cyan-300">
              {String(currentFrame).padStart(4, "0")}
            </span>
            <span className="text-slate-500"> / {String(maxFrame).padStart(4, "0")}</span>
          </div>
          <div className="text-slate-300">
            <span>{currentTimecode}</span>
            <span className="text-slate-500"> / {totalTimecode}</span>
          </div>
          <div className="hidden text-[11px] text-slate-500 xl:block">
            Space: 再生 · ←/→: コマ送り · ↑/↓: EP切替
          </div>
        </div>
      </div>
    </div>
  );
}
