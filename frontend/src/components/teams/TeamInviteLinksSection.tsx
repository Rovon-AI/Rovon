import { AlertCircle, Check, Copy, Link2, Loader2, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CreateInviteLinkDialog } from "@/components/teams/CreateInviteLinkDialog";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  createTeamInvite,
  fetchTeamInvites,
  isAbortError,
  revealTeamInviteLink,
  revokeTeamInvite,
} from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import { buildInviteUrl, copyTextToClipboard } from "@/lib/inviteToken";
import type { TeamInviteSummary, TeamSummary } from "@/types/rovon";

const MAX_ACTIVE_INVITES = 25;

interface TeamInviteLinksSectionProps {
  team: TeamSummary;
  serverInviteLinksEnabled: boolean;
}

export function TeamInviteLinksSection({
  team,
  serverInviteLinksEnabled,
}: TeamInviteLinksSectionProps) {
  const { messages } = useLocale();
  const ti = messages.teamsPage.invites;
  const t = messages.team;

  const [invites, setInvites] = useState<TeamInviteSummary[]>([]);
  const [showInactive, setShowInactive] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [dialogOpen, setDialogOpen] = useState<boolean>(false);
  const [manualCopyUrl, setManualCopyUrl] = useState<string>("");

  const teamAllowsLinks = team.allow_invite_links !== false;
  const isOwnerOrAdmin = team.my_role === "owner" || team.my_role === "admin";
  const invitesEnabled = serverInviteLinksEnabled && teamAllowsLinks && isOwnerOrAdmin;
  const canGrantEditor = Boolean(team.my_permissions.can_edit);

  const loadInvites = useCallback(async (signal?: AbortSignal) => {
    setIsLoading(true);
    setErrorMessage("");
    try {
      const list = await fetchTeamInvites(team.id, true, signal);
      if (!signal?.aborted) {
        setInvites(list);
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
  }, [team.id]);

  useEffect(() => {
    setShowInactive(false);
    setErrorMessage("");
    setManualCopyUrl("");
    const controller = new AbortController();
    void loadInvites(controller.signal);
    return () => controller.abort();
  }, [loadInvites]);

  const activeCount = useMemo(
    () => invites.filter((item) => item.status === "active").length,
    [invites],
  );

  const visibleInvites = useMemo(
    () => (showInactive ? invites : invites.filter((item) => item.status === "active")),
    [invites, showInactive],
  );

  const handleCopyInvite = async (invite: TeamInviteSummary) => {
    setBusyId(invite.id);
    setErrorMessage("");
    try {
      const res = await revealTeamInviteLink(team.id, invite.id);
      const url = buildInviteUrl(res.invite_path, res.invite_url);
      const ok = await copyTextToClipboard(url);
      if (ok) {
        setCopiedId(invite.id);
        window.setTimeout(() => {
          setCopiedId((prev) => (prev === invite.id ? null : prev));
        }, 2000);
      } else {
        setManualCopyUrl(url);
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : ti.copyFailed);
    } finally {
      setBusyId(null);
    }
  };

  const handleRevoke = async (inviteId: string) => {
    setBusyId(inviteId);
    setErrorMessage("");
    try {
      await revokeTeamInvite(team.id, inviteId);
      await loadInvites();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const statusBadge = (status: TeamInviteSummary["status"]) => {
    switch (status) {
      case "active":
        return (
          <Badge variant="secondary" className="bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
            {ti.statusActive}
          </Badge>
        );
      case "expired":
        return <Badge variant="secondary">{ti.statusExpired}</Badge>;
      case "exhausted":
        return <Badge variant="secondary">{ti.statusExhausted}</Badge>;
      default:
        return (
          <Badge variant="secondary" className="bg-rose-500/10 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300">
            {ti.statusRevoked}
          </Badge>
        );
    }
  };

  return (
    <section className="rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-neutral-200 px-5 py-4 dark:border-neutral-800">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Link2 className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
            <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
              {ti.sectionTitle}
            </h2>
            <span className="text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
              {formatMessage(ti.activeCount, { count: activeCount, max: MAX_ACTIVE_INVITES })}
            </span>
          </div>
          <p className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
            {ti.sectionSubtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-400">
            <input
              type="checkbox"
              checked={showInactive}
              onChange={(e) => setShowInactive(e.target.checked)}
              className="rounded border-neutral-300 dark:border-neutral-700"
            />
            <span>{ti.showInactive}</span>
          </label>

          <Button
            type="button"
            size="sm"
            disabled={!invitesEnabled || activeCount >= MAX_ACTIVE_INVITES}
            onClick={() => setDialogOpen(true)}
            className="h-9 gap-1.5 rounded bg-[#0a4c95] px-3.5 text-xs font-semibold text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>{ti.createButton}</span>
          </Button>
        </div>
      </div>

      {!serverInviteLinksEnabled && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>{ti.disabledServerNotice}</span>
        </div>
      )}

      {serverInviteLinksEnabled && !teamAllowsLinks && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>{ti.disabledTeamNotice}</span>
        </div>
      )}

      {serverInviteLinksEnabled && teamAllowsLinks && !isOwnerOrAdmin && (
        <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-5 py-2.5 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>{ti.ownerAdminOnlyNotice}</span>
        </div>
      )}

      {errorMessage && (
        <div className="flex items-center gap-2 border-b border-rose-200 bg-rose-50 px-5 py-2.5 text-xs text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
          <span>{errorMessage}</span>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center justify-center gap-2 py-8 text-xs text-neutral-500 dark:text-neutral-400">
          <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
          <span>Loading...</span>
        </div>
      ) : visibleInvites.length === 0 ? (
        <div className="px-5 py-6 text-center text-xs text-neutral-500 dark:text-neutral-400">
          {showInactive ? ti.emptyAll : ti.emptyActive}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              <tr>
                <th className="px-5 py-2.5">{ti.colLabel}</th>
                <th className="px-4 py-2.5">{ti.colRole}</th>
                <th className="px-4 py-2.5">{ti.colUses}</th>
                <th className="px-4 py-2.5">{ti.colExpires}</th>
                <th className="px-4 py-2.5">{ti.colStatus}</th>
                <th className="px-5 py-2.5 text-right">{ti.colActions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {visibleInvites.map((invite) => {
                const isBusy = busyId === invite.id;
                const isCopied = copiedId === invite.id;
                return (
                  <tr key={invite.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-800/50">
                    <td className="px-5 py-3">
                      <div className="font-medium text-neutral-950 dark:text-neutral-100">
                        {invite.label || ti.noLabel}
                      </div>
                      <div className="font-mono text-xs text-neutral-500 dark:text-neutral-400">
                        ••••{invite.token_hint}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-neutral-700 dark:text-neutral-300">
                      {invite.role === "editor" ? t.roleEditor : t.roleViewer}
                    </td>
                    <td className="px-4 py-3 text-xs tabular-nums text-neutral-700 dark:text-neutral-300">
                      {invite.use_count} / {invite.max_uses ?? ti.unlimitedUses}
                    </td>
                    <td className="px-4 py-3 text-xs tabular-nums text-neutral-600 dark:text-neutral-400">
                      {invite.expires_at ? formatIsoDate(invite.expires_at) : ti.neverExpires}
                    </td>
                    <td className="px-4 py-3">{statusBadge(invite.status)}</td>
                    <td className="px-5 py-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {invite.can_copy && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={isBusy}
                            onClick={() => void handleCopyInvite(invite)}
                            className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-2.5 text-xs dark:border-neutral-700 dark:bg-neutral-950"
                          >
                            {isBusy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
                            ) : isCopied ? (
                              <Check className="h-3.5 w-3.5 text-emerald-600" strokeWidth={1.75} />
                            ) : (
                              <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                            )}
                            <span>{isCopied ? ti.copied : ti.copyButton}</span>
                          </Button>
                        )}
                        {invite.status !== "revoked" && (
                          <AlertDialog>
                            <AlertDialogTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={isBusy}
                                  className="h-8 gap-1 rounded px-2 text-xs text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:text-rose-400 dark:hover:bg-rose-950/60"
                                />
                              }
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                              <span>{ti.revokeButton}</span>
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>{ti.revokeConfirmTitle}</AlertDialogTitle>
                                <AlertDialogDescription>{ti.revokeConfirmBody}</AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                                <AlertDialogAction
                                  onClick={() => void handleRevoke(invite.id)}
                                  className="bg-rose-600 text-white hover:bg-rose-700"
                                >
                                  {ti.revokeButton}
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <CreateInviteLinkDialog
        open={dialogOpen}
        canGrantEditor={canGrantEditor}
        onOpenChange={setDialogOpen}
        onCreate={async (payload) => {
          const res = await createTeamInvite(team.id, payload);
          await loadInvites();
          return res;
        }}
      />

      <Dialog
        open={Boolean(manualCopyUrl)}
        onOpenChange={(open) => {
          if (!open) {
            setManualCopyUrl("");
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{ti.createdTitle}</DialogTitle>
            <DialogDescription>{ti.createdHint}</DialogDescription>
          </DialogHeader>
          <Input
            readOnly
            value={manualCopyUrl}
            aria-label="Invite link URL"
            className="font-mono text-xs"
            onFocus={(e) => e.currentTarget.select()}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setManualCopyUrl("")}>
              {ti.doneButton}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
