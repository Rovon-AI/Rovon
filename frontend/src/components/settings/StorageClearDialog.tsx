import { AlertTriangle, Loader2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { formatMessage, useLocale } from "@/lib/i18n";
import { formatByteSize, getClearTargetPreview } from "@/lib/storageFormat";
import type { CacheClearTarget, StorageSummaryResponse } from "@/types/rovon";

export interface PendingClearAction {
  target: CacheClearTarget;
  teamId: string | null;
}

interface StorageClearDialogProps {
  summary: StorageSummaryResponse | null;
  pendingClear: PendingClearAction | null;
  isClearing: boolean;
  clearDialogError: string;
  onOpenChange: (open: boolean) => void;
  onConfirmClear: () => void;
}

export function StorageClearDialog({
  summary,
  pendingClear,
  isClearing,
  clearDialogError,
  onOpenChange,
  onConfirmClear,
}: StorageClearDialogProps) {
  const { messages } = useLocale();
  const st = messages.settings.storage;

  const getTargetLabel = (target: CacheClearTarget): string => {
    if (target === "sprites") return st.targetSpritesLabel;
    if (target === "telemetry") return st.targetTelemetryLabel;
    if (target === "objects") return st.targetObjectsLabel;
    return st.targetAllLabel;
  };

  const dialogPreview =
    summary && pendingClear
      ? getClearTargetPreview(summary, pendingClear.target, pendingClear.teamId)
      : null;

  return (
    <Dialog open={pendingClear !== null} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={!isClearing} className="sm:max-w-md">
        <DialogHeader>
          <div className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
            <AlertTriangle className="h-5 w-5 shrink-0" strokeWidth={1.75} />
            <DialogTitle className="text-base font-bold text-neutral-950 dark:text-neutral-50">
              {st.clearDialogTitle}
            </DialogTitle>
          </div>
          <DialogDescription className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
            {pendingClear?.target === "objects"
              ? st.clearDialogScopeObjects
              : pendingClear?.teamId !== null && dialogPreview?.teamName
                ? formatMessage(st.clearDialogScopeTeam, {
                    teamName: dialogPreview.teamName,
                  })
                : formatMessage(st.clearDialogScopeAll, {
                    count: dialogPreview?.teamCount ?? 0,
                  })}
          </DialogDescription>
        </DialogHeader>

        {pendingClear && dialogPreview && (
          <div className="space-y-3">
            <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-neutral-50 text-xs dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-950">
              <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                <span className="font-medium text-neutral-600 dark:text-neutral-400">
                  {st.clearDialogTargetLabel}
                </span>
                <span className="font-semibold text-neutral-950 dark:text-neutral-100">
                  {getTargetLabel(pendingClear.target)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                <span className="font-medium text-neutral-600 dark:text-neutral-400">
                  {st.clearDialogEstimateLabel}
                </span>
                <span className="font-mono font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                  {formatMessage(st.clearDialogEstimateValue, {
                    bytes: formatByteSize(dialogPreview.bytes),
                    files: dialogPreview.files,
                  })}
                </span>
              </div>
            </div>

            <p className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
              {st.clearDialogSafeNote}
            </p>

            {clearDialogError && (
              <div
                role="alert"
                className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
              >
                {clearDialogError}
              </div>
            )}
          </div>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isClearing}
            onClick={() => onOpenChange(false)}
            className="h-9 rounded"
          >
            {st.clearDialogCancel}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={isClearing}
            onClick={onConfirmClear}
            className="h-9 gap-1.5 rounded bg-neutral-900 text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-neutral-200"
          >
            {isClearing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
            ) : (
              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
            <span>{isClearing ? st.clearingButton : st.clearDialogConfirm}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
