import { Clock, Lock, Users } from "lucide-react";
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
import type { PresenceParticipant } from "@/types/rovon";

export function CollaborationBanners({
  episodeId,
  liveEpisodeIndex,
  lockedByOther,
  otherEditorsOnEpisode,
  isIdleReleased,
  idleWarningSecondsLeft,
  takenOverByOwnOtherTab,
  canForceRelease,
  hasBaseEditPermission,
  episodeAutoLock,
  onContinueEditing,
  onResumeEditing,
  onForceReleaseLock,
}: {
  episodeId: string;
  liveEpisodeIndex: number;
  lockedByOther: PresenceParticipant | null;
  otherEditorsOnEpisode: PresenceParticipant[];
  isIdleReleased: boolean;
  idleWarningSecondsLeft: number | null;
  takenOverByOwnOtherTab: boolean;
  canForceRelease: boolean;
  hasBaseEditPermission: boolean;
  episodeAutoLock: boolean;
  onContinueEditing?: () => void;
  onResumeEditing?: () => void;
  onForceReleaseLock?: (episodeId: string) => void;
}) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;

  return (
    <>
      {lockedByOther && (
        <div className="border-b border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900/80 dark:bg-amber-950/40 dark:text-amber-200">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-start gap-2">
              <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-400" strokeWidth={1.75} />
              <div className="min-w-0">
                <div className="font-semibold">
                  {formatMessage(c.lockedByBannerTitle, {
                    name: lockedByOther.display_name,
                    username: lockedByOther.username,
                  })}
                </div>
                <p className="mt-0.5 text-[11px] text-amber-800/90 dark:text-amber-300/90">
                  {c.lockedByBannerDesc}
                </p>
              </div>
            </div>
            {canForceRelease && onForceReleaseLock && (
              <AlertDialog>
                <AlertDialogTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="h-6 shrink-0 rounded border-amber-300 bg-white px-2 text-[11px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-950"
                    />
                  }
                >
                  {c.forceUnlockButton}
                </AlertDialogTrigger>
                <AlertDialogContent className="border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
                  <AlertDialogHeader>
                    <AlertDialogTitle className="text-sm font-semibold">
                      {c.forceUnlockConfirmTitle}
                    </AlertDialogTitle>
                    <AlertDialogDescription className="text-xs leading-relaxed text-slate-600 dark:text-neutral-400">
                      {formatMessage(c.forceUnlockConfirmBody, {
                        name: lockedByOther.display_name,
                        username: lockedByOther.username,
                        episode: liveEpisodeIndex,
                      })}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel className="text-xs">
                      {messages.common.cancel}
                    </AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => onForceReleaseLock(episodeId)}
                      className="bg-amber-600 text-xs text-white hover:bg-amber-700"
                    >
                      {c.forceUnlockButton}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </div>
        </div>
      )}

      {!lockedByOther && (isIdleReleased || takenOverByOwnOtherTab) && (
        <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs text-zinc-800 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-200">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="font-semibold">
                {takenOverByOwnOtherTab ? c.takenOverTitle : c.idleReleasedTitle}
              </div>
              <p className="mt-0.5 text-[11px] text-zinc-600 dark:text-neutral-400">
                {takenOverByOwnOtherTab ? c.takenOverDesc : c.idleReleasedDesc}
              </p>
            </div>
            {hasBaseEditPermission && onResumeEditing && (
              <Button
                type="button"
                size="xs"
                onClick={onResumeEditing}
                className="h-6 shrink-0 rounded bg-[#0a4c95] px-2 text-[11px] font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {c.resumeEditingButton}
              </Button>
            )}
          </div>
        </div>
      )}

      {!lockedByOther &&
        !isIdleReleased &&
        !takenOverByOwnOtherTab &&
        idleWarningSecondsLeft !== null && (
          <div className="border-b border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900/80 dark:bg-amber-950/40 dark:text-amber-200">
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2">
                <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-400" strokeWidth={1.75} />
                <div className="min-w-0">
                  <div className="font-semibold">{c.idleWarningTitle}</div>
                  <p className="mt-0.5 font-mono text-[11px] tabular-nums text-amber-800 dark:text-amber-300">
                    {formatMessage(c.idleWarningDesc, { seconds: idleWarningSecondsLeft })}
                  </p>
                </div>
              </div>
              {onContinueEditing && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={onContinueEditing}
                  className="h-6 shrink-0 rounded border-amber-300 bg-white px-2 text-[11px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-950"
                >
                  {c.continueEditingButton}
                </Button>
              )}
            </div>
          </div>
        )}

      {!episodeAutoLock && otherEditorsOnEpisode.length > 0 && (
        <div className="flex items-center gap-2 border-b border-blue-200 bg-blue-50/70 px-3 py-2 text-[11px] text-blue-900 dark:border-blue-900/80 dark:bg-blue-950/40 dark:text-blue-200">
          <Users className="h-3.5 w-3.5 shrink-0 text-blue-700 dark:text-blue-400" strokeWidth={1.75} />
          <span className="truncate">
            {formatMessage(c.softConcurrentBanner, {
              names: otherEditorsOnEpisode.map((p) => `@${p.username}`).join(", "),
            })}
          </span>
        </div>
      )}
    </>
  );
}
