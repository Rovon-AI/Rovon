import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";

export function EpisodeLifecycleSection({
  targetId,
  isDeleted,
  isMutating,
  onRestoreEpisode,
}: {
  targetId: string;
  isDeleted: boolean;
  isMutating: boolean;
  onRestoreEpisode: (episodeId: string) => void;
}) {
  if (!isDeleted) return null;

  return (
    <section className="space-y-2.5 rounded-sm bg-neutral-50 p-3 dark:bg-neutral-900">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-neutral-800 dark:text-neutral-200">
          Marked as deleted
        </span>
        <span className="text-neutral-500 dark:text-neutral-400">Excluded from export</span>
      </div>
      <Button
        variant="outline"
        size="sm"
        disabled={isMutating}
        onClick={() => onRestoreEpisode(targetId)}
        className="h-8 w-full border-neutral-200 bg-white text-xs font-medium text-[#0a4c95] hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-blue-400 dark:hover:bg-neutral-800"
      >
        <RotateCcw className="h-3.5 w-3.5" />
        <span>Restore (Undo)</span>
      </Button>
    </section>
  );
}
