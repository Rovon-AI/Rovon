import { RotateCcw, Trash2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export function EpisodeLifecycleSection({
  targetId,
  episodeIndex,
  isDeleted,
  isMutating,
  confirmBeforeDelete,
  onDeleteEpisode,
  onRestoreEpisode,
}: {
  targetId: string;
  episodeIndex: number;
  isDeleted: boolean;
  isMutating: boolean;
  confirmBeforeDelete: boolean;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
}) {
  if (isDeleted) {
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

  if (!confirmBeforeDelete) {
    return (
      <section>
        <Button
          variant="outline"
          size="sm"
          disabled={isMutating}
          onClick={() => onDeleteEpisode(targetId)}
          className="h-8 w-full border-rose-200 bg-white text-xs font-medium text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:border-rose-900/80 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/60 dark:hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete Episode</span>
        </Button>
      </section>
    );
  }

  return (
    <section>
      <AlertDialog>
        <AlertDialogTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              disabled={isMutating}
              className="h-8 w-full border-rose-200 bg-white text-xs font-medium text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:border-rose-900/80 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/60 dark:hover:text-rose-300"
            />
          }
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete Episode</span>
        </AlertDialogTrigger>
        <AlertDialogContent className="border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm font-semibold text-slate-900 dark:text-neutral-50">
              Delete Episode #{episodeIndex}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
              This performs a non-destructive logical deletion. Source Parquet and MP4 files
              remain untouched on disk, and you can restore this episode at any time via
              Undo. Deleted episodes are excluded when exporting a clean ZIP.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="border-t border-slate-100 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950">
            <AlertDialogCancel className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => onDeleteEpisode(targetId)}
              className="bg-rose-600 text-xs text-white hover:bg-rose-700"
            >
              Mark as Deleted
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
