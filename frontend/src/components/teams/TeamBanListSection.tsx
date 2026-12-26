import { AlertCircle, Ban, Loader2, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { formatIsoDate } from "@/components/teams/teamPermissions";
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
import { Input } from "@/components/ui/input";
import { UserAvatar } from "@/components/UserAvatar";
import { banTeamUser, fetchTeamBans, isAbortError, unbanTeamUser } from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { TeamBanSummary } from "@/types/rovon";

interface TeamBanListSectionProps {
  teamId: string;
  refreshNonce?: number;
  onBanChanged?: () => Promise<void> | void;
}

export function TeamBanListSection({
  teamId,
  refreshNonce = 0,
  onBanChanged,
}: TeamBanListSectionProps) {
  const { messages } = useLocale();
  const tb = messages.teamsPage.bans;
  const t = messages.team;

  const [bans, setBans] = useState<TeamBanSummary[]>([]);
  const [usernameInput, setUsernameInput] = useState<string>("");
  const [reasonInput, setReasonInput] = useState<string>("");
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>("");

  const loadBans = useCallback(async (signal?: AbortSignal) => {
    setIsLoading(true);
    setErrorMessage("");
    try {
      const list = await fetchTeamBans(teamId, signal);
      if (!signal?.aborted) {
        setBans(list);
      }
    } catch (err) {
      if (!signal?.aborted && !isAbortError(err)) {
        setErrorMessage(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!signal?.aborted) {
        setIsLoading(false);
      }
    }
  }, [teamId]);

  useEffect(() => {
    setErrorMessage("");
    const controller = new AbortController();
    void loadBans(controller.signal);
    return () => controller.abort();
  }, [loadBans, refreshNonce]);

  const handleBanSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const cleaned = usernameInput.trim();
    if (!cleaned) {
      return;
    }
    setIsSubmitting(true);
    setErrorMessage("");
    try {
      await banTeamUser(teamId, {
        username: cleaned,
        reason: reasonInput.trim() || null,
      });
      setUsernameInput("");
      setReasonInput("");
      await loadBans();
      await onBanChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUnban = async (userId: string) => {
    setBusyUserId(userId);
    setErrorMessage("");
    try {
      await unbanTeamUser(teamId, userId);
      await loadBans();
      await onBanChanged?.();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyUserId(null);
    }
  };

  return (
    <section className="rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <div className="border-b border-neutral-200 px-5 py-4 dark:border-neutral-800">
        <div className="flex items-center gap-2">
          <Ban className="h-4 w-4 text-rose-600 dark:text-rose-400" strokeWidth={1.75} />
          <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
            {tb.sectionTitle}
          </h2>
        </div>
        <p className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
          {tb.sectionSubtitle}
        </p>

        <form onSubmit={(e) => void handleBanSubmit(e)} className="mt-4 flex flex-wrap gap-2">
          <Input
            value={usernameInput}
            onChange={(e) => setUsernameInput(e.target.value)}
            placeholder={tb.usernamePlaceholder}
            disabled={isSubmitting}
            className="h-9 min-w-[180px] max-w-xs flex-1 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-950"
          />
          <Input
            value={reasonInput}
            maxLength={200}
            onChange={(e) => setReasonInput(e.target.value)}
            placeholder={tb.reasonPlaceholder}
            disabled={isSubmitting}
            className="h-9 min-w-[200px] flex-1 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-950"
          />
          <Button
            type="submit"
            size="sm"
            disabled={isSubmitting || !usernameInput.trim()}
            className="h-9 gap-1.5 rounded bg-rose-600 px-3.5 text-xs font-semibold text-white hover:bg-rose-700"
          >
            {isSubmitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
            ) : (
              <Ban className="h-3.5 w-3.5" strokeWidth={1.75} />
            )}
            <span>{tb.banButton}</span>
          </Button>
        </form>
      </div>

      {errorMessage && (
        <div className="flex items-center gap-2 border-b border-rose-200 bg-rose-50 px-5 py-2.5 text-xs text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>{errorMessage}</span>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center gap-2 py-6 text-xs text-neutral-500 dark:text-neutral-400">
          <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
          <span>Loading...</span>
        </div>
      ) : bans.length === 0 ? (
        <div className="px-5 py-6 text-center text-xs text-neutral-500 dark:text-neutral-400">
          {tb.empty}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              <tr>
                <th className="px-5 py-2.5">{tb.colUser}</th>
                <th className="px-4 py-2.5">{tb.colReason}</th>
                <th className="px-4 py-2.5">{tb.colBannedBy}</th>
                <th className="px-4 py-2.5">{tb.colDate}</th>
                <th className="px-5 py-2.5 text-right">{tb.colActions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {bans.map((ban) => (
                <tr key={ban.user_id} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/50">
                  <td className="px-5 py-3">
                    <div className="flex items-center gap-2.5">
                      <UserAvatar
                        displayName={ban.display_name}
                        username={ban.username}
                        avatarUrl={ban.avatar_url}
                        size="sm"
                      />
                      <div>
                        <div className="text-sm font-medium text-neutral-950 dark:text-neutral-100">
                          {ban.display_name}
                        </div>
                        <div className="text-xs text-neutral-500 dark:text-neutral-400">
                          @{ban.username}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-xs text-neutral-700 dark:text-neutral-300">
                    {ban.reason || tb.noReason}
                  </td>
                  <td className="px-4 py-3 text-xs text-neutral-600 dark:text-neutral-400">
                    {ban.banned_by_username ? `@${ban.banned_by_username}` : "—"}
                  </td>
                  <td className="px-4 py-3 text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
                    {formatIsoDate(ban.created_at)}
                  </td>
                  <td className="px-5 py-3 text-right">
                    <AlertDialog>
                      <AlertDialogTrigger
                        render={
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busyUserId === ban.user_id}
                            className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-2.5 text-xs dark:border-neutral-700 dark:bg-neutral-950"
                          />
                        }
                      >
                        <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" strokeWidth={1.75} />
                        <span>{tb.unbanButton}</span>
                      </AlertDialogTrigger>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>{tb.unbanConfirmTitle}</AlertDialogTitle>
                          <AlertDialogDescription>
                            {formatMessage(tb.unbanConfirmBody, { username: ban.username })}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                          <AlertDialogAction onClick={() => void handleUnban(ban.user_id)}>
                            {tb.unbanButton}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
