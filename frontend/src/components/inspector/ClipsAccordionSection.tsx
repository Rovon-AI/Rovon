import { ArrowDown, ArrowUp, Unlink } from "lucide-react";
import { AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import type { ResolvedClip } from "@/types/rovon";

export function ClipsAccordionSection({
  episodeId,
  clips,
  editDisabled,
  onReorderClips,
  onUnmergeClip,
}: {
  episodeId: string;
  clips: ResolvedClip[];
  editDisabled: boolean;
  onReorderClips: (episodeId: string, clipIndices: number[]) => void;
  onUnmergeClip: (episodeId: string, clipIndex: number) => void;
}) {
  const moveClip = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= clips.length) {
      return;
    }
    const order = clips.map((_, idx) => idx);
    [order[index], order[target]] = [order[target], order[index]];
    onReorderClips(episodeId, order);
  };

  return (
    <AccordionItem value="clips">
      <AccordionTrigger>
        <span className="flex items-center gap-2">
          <span>Clips</span>
          <span className="text-xs font-normal tabular-nums text-neutral-500 dark:text-neutral-400">
            {clips.length}
          </span>
        </span>
      </AccordionTrigger>
      <AccordionContent className="space-y-1.5">
        {clips.map((clip, idx) => (
          <div
            key={`${clip.source_episode_id}:${clip.clip_index}:${clip.start_frame}:${clip.end_frame}`}
            className="flex items-center justify-between gap-2 rounded-sm bg-neutral-50 px-2.5 py-2 dark:bg-neutral-900"
          >
            <div className="min-w-0">
              <div className="flex items-baseline gap-2 text-xs">
                <span className="font-medium text-neutral-900 dark:text-neutral-100">
                  Clip {idx + 1}
                </span>
                <span className="tabular-nums text-neutral-500 dark:text-neutral-400">
                  Source #{String(clip.source_episode_index).padStart(2, "0")}
                </span>
              </div>
              <div className="font-mono text-[11px] tabular-nums text-neutral-500 dark:text-neutral-400">
                [{clip.start_frame}..{clip.end_frame}f] ({clip.frame_count}f)
              </div>
            </div>

            {clips.length >= 2 && (
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  disabled={editDisabled || idx === 0}
                  onClick={() => moveClip(idx, -1)}
                  title="Move clip up"
                  aria-label={`Move clip ${idx + 1} up`}
                  className="border-neutral-200 bg-white text-neutral-600 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800"
                >
                  <ArrowUp className="h-3 w-3" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  disabled={editDisabled || idx === clips.length - 1}
                  onClick={() => moveClip(idx, 1)}
                  title="Move clip down"
                  aria-label={`Move clip ${idx + 1} down`}
                  className="border-neutral-200 bg-white text-neutral-600 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800"
                >
                  <ArrowDown className="h-3 w-3" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  disabled={editDisabled}
                  onClick={() => onUnmergeClip(episodeId, idx)}
                  title="Extract clip into a separate episode"
                  aria-label={`Unmerge clip ${idx + 1}`}
                  className="border-neutral-200 bg-white text-neutral-600 hover:text-rose-600 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-rose-400"
                >
                  <Unlink className="h-3 w-3" />
                </Button>
              </div>
            )}
          </div>
        ))}
      </AccordionContent>
    </AccordionItem>
  );
}
