import { Trash2 } from "lucide-react";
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
import { Button } from "@/components/ui/button";

interface EpisodeDeleteButtonProps {
  episodeIndex: number;
  confirmBeforeDelete: boolean;
  disabled: boolean;
  compact?: boolean;
  onDelete: () => void;
}

export function EpisodeDeleteButton({
  episodeIndex,
  confirmBeforeDelete,
  disabled,
  compact = false,
  onDelete,
}: EpisodeDeleteButtonProps) {
  const button = (
    <Button
      variant="ghost"
      size={compact ? "icon-xs" : "icon-sm"}
      disabled={disabled}
      onClick={confirmBeforeDelete ? undefined : onDelete}
      title="Delete episode (Delete)"
      aria-label={`Delete episode ${episodeIndex}`}
      className={`rounded text-slate-600 hover:bg-rose-50 hover:text-rose-600 focus-visible:text-rose-600 dark:text-neutral-400 dark:hover:bg-rose-950/50 dark:hover:text-rose-400 ${
        compact ? "h-6 w-6" : "h-7 w-7"
      }`}
    >
      <Trash2 className={compact ? "h-5 w-5" : "h-3.5 w-3.5"} />
    </Button>
  );

  if (!confirmBeforeDelete) {
    return button;
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger render={button} />
      <AlertDialogContent className="rounded-md border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-sm font-semibold text-slate-900 dark:text-neutral-50">
            Delete Episode #{episodeIndex}?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
            This performs a non-destructive logical deletion. Source files remain untouched and
            the episode can be restored with Undo.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="border-t border-slate-100 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950">
          <AlertDialogCancel className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800">
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={onDelete}
            className="bg-rose-600 text-xs text-white hover:bg-rose-700"
          >
            Mark as Deleted
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
