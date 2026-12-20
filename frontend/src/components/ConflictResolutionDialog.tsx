import { AlertTriangle, Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/UserAvatar";
import { buildConflictSummary, type PendingConflictAction } from "@/lib/collaboration";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { EditConflictReason, EpisodeDetail } from "@/types/rovon";

export interface EditConflictDialogState {
  action: PendingConflictAction;
  serverEpisode: EpisodeDetail | null;
  reason?: EditConflictReason | null;
}

interface ConflictResolutionDialogProps {
  conflict: EditConflictDialogState | null;
  isResolving: boolean;
  onAdoptLatest: () => void;
  onOverwriteWithMine: () => void;
  onSkipHistoryConflict: () => void;
}

export function ConflictResolutionDialog({
  conflict,
  isResolving,
  onAdoptLatest,
  onOverwriteWithMine,
  onSkipHistoryConflict,
}: ConflictResolutionDialogProps) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;

  if (!conflict) {
    return null;
  }

  const summary = buildConflictSummary(
    conflict.action,
    conflict.serverEpisode,
    conflict.reason ?? null,
  );
  const latestUser = conflict.serverEpisode?.updated_by_user ?? null;

  const conflictDescription = summary.isHistoryConflict
    ? c.conflictModalHistoryDesc
    : summary.isEpisodeMissing
      ? c.conflictModalMissingDesc
      : summary.reason === "deleted"
        ? c.conflictModalDeletedDesc
        : summary.reason === "structure_changed"
          ? c.conflictModalStructureDesc
          : c.conflictModalDesc;

  const fieldLabel = (field: string) => {
    switch (field) {
      case "task":
        return c.conflictFieldTask;
      case "subtasks":
        return "Subtasks";
      case "frames":
        return c.conflictFieldFrames;
      case "status":
        return c.conflictFieldStatus;
      case "clips":
        return c.conflictFieldClips;
      default:
        return c.conflictFieldOperation;
    }
  };

  return (
    <AlertDialog open={Boolean(conflict)}>
      <AlertDialogContent className="max-w-lg rounded-md border border-zinc-200 bg-white p-0 shadow-lg dark:border-neutral-800 dark:bg-neutral-900">
        <AlertDialogHeader className="border-b border-zinc-100 px-5 py-4 dark:border-neutral-800">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" strokeWidth={1.75} />
            <AlertDialogTitle className="text-sm font-semibold text-zinc-950 dark:text-neutral-50">
              {c.conflictModalTitle}
            </AlertDialogTitle>
          </div>
          <AlertDialogDescription className="mt-1 text-xs leading-relaxed text-zinc-600 dark:text-neutral-400">
            {conflictDescription}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="space-y-3 px-5 py-4">
          {latestUser && (
            <div className="flex items-center gap-2 rounded border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs text-zinc-700 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-300">
              <UserAvatar
                displayName={latestUser.display_name}
                username={latestUser.username}
                avatarUrl={latestUser.avatar_url}
                size="xs"
                className="h-5 w-5 text-[10px]"
              />
              <span>
                {formatMessage(c.conflictModalLatestEditor, {
                  name: latestUser.display_name,
                  username: latestUser.username,
                })}
              </span>
            </div>
          )}

          <div className="overflow-hidden rounded border border-zinc-200 dark:border-neutral-800">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-semibold tracking-wider text-zinc-500 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
                <tr>
                  <th className="w-24 px-3 py-2">{c.conflictColField}</th>
                  <th className="px-3 py-2">{c.conflictColMine}</th>
                  <th className="px-3 py-2">{c.conflictColServer}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-neutral-800">
                {summary.diffRows.map((row) => (
                  <tr key={row.field}>
                    <td className="px-3 py-2 font-medium text-zinc-600 dark:text-neutral-400">
                      {fieldLabel(row.field)}
                    </td>
                    <td className="max-w-[160px] break-words bg-blue-50/40 px-3 py-2 font-mono text-[11px] text-zinc-900 dark:bg-blue-950/30 dark:text-neutral-100">
                      {row.localValue}
                    </td>
                    <td className="max-w-[160px] break-words bg-amber-50/40 px-3 py-2 font-mono text-[11px] text-zinc-900 dark:bg-amber-950/30 dark:text-neutral-100">
                      {row.serverValue}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <AlertDialogFooter className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-100 bg-zinc-50 px-5 py-3 dark:border-neutral-800 dark:bg-neutral-950">
          <Button
            type="button"
            variant={!summary.canOverwrite && !summary.isHistoryConflict ? "default" : "outline"}
            size="sm"
            disabled={isResolving}
            onClick={onAdoptLatest}
            className={
              !summary.canOverwrite && !summary.isHistoryConflict
                ? "h-8 rounded bg-[#0a4c95] px-3 text-xs font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
                : "h-8 rounded border-zinc-300 bg-white px-3 text-xs font-medium text-zinc-800 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            }
          >
            {c.conflictAdoptLatest}
          </Button>

          {summary.isHistoryConflict && (
            <Button
              type="button"
              size="sm"
              disabled={isResolving}
              onClick={onSkipHistoryConflict}
              className="h-8 rounded bg-[#0a4c95] px-3 text-xs font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isResolving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              <span>{c.conflictSkipHistory}</span>
            </Button>
          )}

          {summary.canOverwrite && (
            <Button
              type="button"
              size="sm"
              disabled={isResolving}
              onClick={onOverwriteWithMine}
              className="h-8 rounded bg-[#0a4c95] px-3 text-xs font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isResolving && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
              <span>{c.conflictOverwrite}</span>
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
