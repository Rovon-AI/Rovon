import { ArrowRightLeft, Loader2, Trash2 } from "lucide-react";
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
import { formatMessage, useLocale } from "@/lib/i18n";
import type { TeamSummary } from "@/types/rovon";

interface TeamDatasetsBulkBarProps {
  selectedCount: number;
  totalCount: number;
  canMove: boolean;
  canDelete: boolean;
  destinationTeams: TeamSummary[];
  targetTeamId: string;
  isBusy: boolean;
  onClearSelection: () => void;
  onTargetTeamChange: (teamId: string) => void;
  onMove: () => void;
  onDelete: () => void;
}

export function TeamDatasetsBulkBar({
  selectedCount,
  totalCount,
  canMove,
  canDelete,
  destinationTeams,
  targetTeamId,
  isBusy,
  onClearSelection,
  onTargetTeamChange,
  onMove,
  onDelete,
}: TeamDatasetsBulkBarProps) {
  const { messages } = useLocale();
  const t = messages.team;
  const td = messages.teamsPage.datasets;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-neutral-200 bg-neutral-50 px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-300">
        <span className="font-mono font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
          {selectedCount}
        </span>
        <span>{formatMessage(td.selectedCount, { total: totalCount })}</span>
        {selectedCount > 0 && (
          <button
            type="button"
            onClick={onClearSelection}
            className="ml-1 text-sm font-semibold text-[#0a4c95] hover:underline dark:text-blue-400"
          >
            {td.clearSelection}
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {canMove && destinationTeams.length > 0 && (
          <div className="flex items-center gap-1.5">
            <select
              aria-label={t.moveDatasetLabel}
              value={targetTeamId}
              disabled={isBusy || selectedCount === 0}
              onChange={(event) => onTargetTeamChange(event.target.value)}
              className="h-9 max-w-[200px] rounded border border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-900 outline-none focus:border-[#0a4c95] disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:focus:border-blue-500"
            >
              {destinationTeams.map((dest) => (
                <option key={dest.id} value={dest.id}>
                  {dest.name}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBusy || selectedCount === 0 || !targetTeamId}
              onClick={onMove}
              className="h-9 gap-1.5 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              {isBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
              ) : (
                <ArrowRightLeft className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
              )}
              <span>{td.moveSelected}</span>
            </Button>
          </div>
        )}

        {canDelete && (
          <AlertDialog>
            <AlertDialogTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isBusy || selectedCount === 0}
                  className="h-9 gap-1.5 rounded border-rose-300 bg-white px-3.5 text-sm font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:bg-neutral-950 dark:text-rose-400 dark:hover:bg-rose-950/60"
                />
              }
            >
              <Trash2 className="h-4 w-4" strokeWidth={1.75} />
              <span>{td.deleteSelected}</span>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {formatMessage(td.deleteConfirmTitle, { count: selectedCount })}
                </AlertDialogTitle>
                <AlertDialogDescription>{td.deleteConfirmBody}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                <AlertDialogAction
                  onClick={onDelete}
                  className="bg-rose-600 text-white hover:bg-rose-700"
                >
                  {t.deleteDatasetButton}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
    </div>
  );
}
