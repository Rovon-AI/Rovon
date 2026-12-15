import { RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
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
    <section className="space-y-2.5 rounded-md border border-slate-200 bg-slate-50 p-3 dark:border-neutral-800 dark:bg-neutral-950">
      <div className="flex items-center justify-between gap-2">
        <Badge
          variant="outline"
          className="border-slate-300 bg-white text-slate-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
        >
          Marked as Deleted
        </Badge>
        <span className="text-xs text-slate-500 dark:text-neutral-400">Excluded from export</span>
      </div>
      <Button
        variant="outline"
        size="sm"
        disabled={isMutating}
        onClick={() => onRestoreEpisode(targetId)}
        className="h-8 w-full border-slate-200 bg-white text-xs font-medium text-blue-700 hover:bg-blue-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-blue-400 dark:hover:bg-blue-950/60"
      >
        <RotateCcw className="h-3.5 w-3.5" />
        <span>Restore (Undo)</span>
      </Button>
    </section>
  );
}
