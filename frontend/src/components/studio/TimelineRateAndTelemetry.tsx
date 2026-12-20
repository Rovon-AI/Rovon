import { Activity, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useLocale } from "@/lib/i18n";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { PlaybackRate } from "@/types/rovon";

const PLAYBACK_RATES: readonly PlaybackRate[] = [0.5, 1, 1.5, 2];

function formatRateLabel(rate: PlaybackRate): string {
  return `${rate}x`;
}

interface TimelineRateAndTelemetryProps {
  playbackRate: PlaybackRate;
  compactRate: boolean;
  disabled: boolean;
  showTelemetryGraph: boolean;
  playbackStore: PlaybackStore;
  onToggleTelemetryGraph: () => void;
}

export function TimelineRateAndTelemetry({
  playbackRate,
  compactRate,
  disabled,
  showTelemetryGraph,
  playbackStore,
  onToggleTelemetryGraph,
}: TimelineRateAndTelemetryProps) {
  const { messages } = useLocale();
  const tl = messages.studio.timeline;
  const telemetryLabel = showTelemetryGraph ? tl.hideTelemetry : tl.showTelemetry;

  return (
    <div className="order-2 flex shrink-0 items-center justify-end gap-1.5 md:order-4 md:justify-self-end">
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>
          <Button
            variant="outline"
            size="icon"
            onClick={onToggleTelemetryGraph}
            aria-label={telemetryLabel}
            aria-pressed={showTelemetryGraph}
            className={`h-7 w-7 rounded border-neutral-200 dark:border-neutral-700 ${
              showTelemetryGraph
                ? "bg-[#0a4c95]/10 text-[#0a4c95] hover:bg-[#0a4c95]/15 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
                : "bg-white text-neutral-500 hover:bg-neutral-100 hover:text-neutral-950 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{telemetryLabel}</TooltipContent>
      </Tooltip>

      {compactRate ? (
        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                disabled={disabled}
                aria-label={`Playback speed ${formatRateLabel(playbackRate)}`}
                className="h-7 gap-1 rounded border-neutral-200 bg-white px-2 font-mono text-xs tabular-nums dark:border-neutral-700 dark:bg-neutral-950"
              />
            }
          >
            {formatRateLabel(playbackRate)}
            <ChevronDown className="h-3 w-3" />
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-auto min-w-28 gap-0.5 rounded-md border border-neutral-200 bg-white p-1 dark:border-neutral-700 dark:bg-neutral-900"
          >
            {PLAYBACK_RATES.map((rate) => (
              <PopoverClose
                key={rate}
                render={
                  <Button
                    variant={playbackRate === rate ? "secondary" : "ghost"}
                    size="sm"
                    disabled={disabled}
                    aria-pressed={playbackRate === rate}
                    onClick={() => playbackStore.setPlaybackRate(rate)}
                    className="h-7 w-full justify-start rounded px-2 font-mono text-xs tabular-nums"
                  />
                }
              >
                {formatRateLabel(rate)}
              </PopoverClose>
            ))}
          </PopoverContent>
        </Popover>
      ) : (
        <div className="inline-flex items-center rounded border border-neutral-200 bg-white p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
          {PLAYBACK_RATES.map((rate) => {
            const isActive = playbackRate === rate;
            return (
              <Button
                key={rate}
                variant={isActive ? "default" : "ghost"}
                size="xs"
                disabled={disabled}
                aria-pressed={isActive}
                onClick={() => playbackStore.setPlaybackRate(rate)}
                className={`h-6 rounded px-2 font-mono text-xs tabular-nums ${
                  isActive
                    ? "bg-neutral-900 text-white hover:bg-neutral-900 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-white"
                    : "text-neutral-600 hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                }`}
              >
                {formatRateLabel(rate)}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
