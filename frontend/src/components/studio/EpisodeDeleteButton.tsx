import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";

interface EpisodeDeleteButtonProps {
  episodeIndex: number;
  disabled: boolean;
  compact?: boolean;
  onDelete: () => void;
}

export function EpisodeDeleteButton({
  episodeIndex,
  disabled,
  compact = false,
  onDelete,
}: EpisodeDeleteButtonProps) {
  const button = (
    <Button
      variant="ghost"
      size="icon-sm"
      disabled={disabled}
      onClick={onDelete}
      title="Delete episode (Delete)"
      aria-label={`Delete episode ${episodeIndex}`}
      className="inline-flex items-center justify-center rounded text-slate-600 hover:bg-rose-50 hover:text-rose-600 focus-visible:text-rose-600 dark:text-neutral-400 dark:hover:bg-rose-950/50 dark:hover:text-rose-400"
    >
      <Trash2 className={compact ? "h-4 w-4" : "h-3.5 w-3.5"} />
    </Button>
  );

  return button;
}
