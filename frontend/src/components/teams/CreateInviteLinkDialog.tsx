import { Check, Copy, Link2, Loader2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/lib/i18n";
import { buildInviteUrl, copyTextToClipboard } from "@/lib/inviteToken";
import type {
  CreateTeamInvitePayload,
  CreateTeamInviteResponse,
  InviteExpiryPreset,
  InviteRole,
} from "@/types/rovon";

type UsagePolicyMode = "once" | "limited" | "unlimited";

interface CreateInviteLinkDialogProps {
  open: boolean;
  canGrantEditor: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (payload: CreateTeamInvitePayload) => Promise<CreateTeamInviteResponse>;
}

export function CreateInviteLinkDialog({
  open,
  canGrantEditor,
  onOpenChange,
  onCreate,
}: CreateInviteLinkDialogProps) {
  const { messages } = useLocale();
  const ti = messages.teamsPage.invites;
  const t = messages.team;

  const [role, setRole] = useState<InviteRole>("viewer");
  const [expiresIn, setExpiresIn] = useState<InviteExpiryPreset>("7d");
  const [usageMode, setUsageMode] = useState<UsagePolicyMode>("once");
  const [maxUsesInput, setMaxUsesInput] = useState<string>("5");
  const [label, setLabel] = useState<string>("");
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [createdUrl, setCreatedUrl] = useState<string>("");
  const [copied, setCopied] = useState<boolean>(false);

  const resetState = () => {
    setRole("viewer");
    setExpiresIn("7d");
    setUsageMode("once");
    setMaxUsesInput("5");
    setLabel("");
    setErrorMessage("");
    setCreatedUrl("");
    setCopied(false);
    setIsSubmitting(false);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      resetState();
    }
    onOpenChange(nextOpen);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMessage("");

    let maxUses: number | null = 1;
    if (usageMode === "unlimited") {
      maxUses = null;
    } else if (usageMode === "limited") {
      const parsed = Number.parseInt(maxUsesInput, 10);
      if (!Number.isFinite(parsed) || parsed < 2 || parsed > 1000) {
        setErrorMessage("Enter a number between 2 and 1000.");
        return;
      }
      maxUses = parsed;
    }

    setIsSubmitting(true);
    try {
      const res = await onCreate({
        role: canGrantEditor ? role : "viewer",
        expires_in: expiresIn,
        max_uses: maxUses,
        label: label.trim() || null,
      });
      setCreatedUrl(buildInviteUrl(res.invite_path, res.invite_url));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCopy = async () => {
    if (!createdUrl) {
      return;
    }
    const ok = await copyTextToClipboard(createdUrl);
    if (ok) {
      setCopied(true);
      setErrorMessage("");
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      setErrorMessage(ti.copyFailed);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-md">
        {createdUrl ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Link2 className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
                <span>{ti.createdTitle}</span>
              </DialogTitle>
              <DialogDescription>{ti.createdHint}</DialogDescription>
            </DialogHeader>

            <div className="space-y-3 py-2">
              <div className="flex gap-2">
                <Input
                  readOnly
                  value={createdUrl}
                  aria-label="Invite link URL"
                  className="font-mono text-xs"
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  type="button"
                  onClick={() => void handleCopy()}
                  className="shrink-0 gap-1.5 bg-[#0a4c95] text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
                >
                  {copied ? (
                    <>
                      <Check className="h-4 w-4" strokeWidth={1.75} />
                      <span>{ti.copied}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-4 w-4" strokeWidth={1.75} />
                      <span>{ti.copyButton}</span>
                    </>
                  )}
                </Button>
              </div>
              {errorMessage && (
                <p className="text-xs text-rose-600 dark:text-rose-400">{errorMessage}</p>
              )}
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => handleOpenChange(false)}>
                {ti.doneButton}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)}>
            <DialogHeader>
              <DialogTitle>{ti.dialogTitle}</DialogTitle>
              <DialogDescription>{ti.dialogDesc}</DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
                  {ti.roleLabel}
                </label>
                <select
                  aria-label={ti.roleLabel}
                  value={canGrantEditor ? role : "viewer"}
                  disabled={isSubmitting || !canGrantEditor}
                  onChange={(e) => setRole(e.target.value as InviteRole)}
                  className="h-9 w-full rounded border border-neutral-300 bg-white px-3 text-sm text-neutral-900 outline-none focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                >
                  <option value="viewer">{t.roleViewer}</option>
                  {canGrantEditor && <option value="editor">{t.roleEditor}</option>}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
                  {ti.expiryLabel}
                </label>
                <select
                  aria-label={ti.expiryLabel}
                  value={expiresIn}
                  disabled={isSubmitting}
                  onChange={(e) => setExpiresIn(e.target.value as InviteExpiryPreset)}
                  className="h-9 w-full rounded border border-neutral-300 bg-white px-3 text-sm text-neutral-900 outline-none focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                >
                  <option value="1h">{ti.expiry1h}</option>
                  <option value="24h">{ti.expiry24h}</option>
                  <option value="7d">{ti.expiry7d}</option>
                  <option value="30d">{ti.expiry30d}</option>
                  <option value="never">{ti.expiryNever}</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
                  {ti.usagePolicyLabel}
                </label>
                <select
                  aria-label={ti.usagePolicyLabel}
                  value={usageMode}
                  disabled={isSubmitting}
                  onChange={(e) => setUsageMode(e.target.value as UsagePolicyMode)}
                  className="h-9 w-full rounded border border-neutral-300 bg-white px-3 text-sm text-neutral-900 outline-none focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                >
                  <option value="once">{ti.usageOnce}</option>
                  <option value="limited">{ti.usageLimited}</option>
                  <option value="unlimited">{ti.usageUnlimited}</option>
                </select>
              </div>

              {usageMode === "limited" && (
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
                    {ti.maxUsesInputLabel}
                  </label>
                  <Input
                    type="number"
                    min={2}
                    max={1000}
                    value={maxUsesInput}
                    disabled={isSubmitting}
                    onChange={(e) => setMaxUsesInput(e.target.value)}
                  />
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
                  {ti.labelInputLabel}
                </label>
                <Input
                  value={label}
                  maxLength={64}
                  disabled={isSubmitting}
                  placeholder={ti.labelPlaceholder}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </div>

              {errorMessage && (
                <p className="text-xs text-rose-600 dark:text-rose-400">{errorMessage}</p>
              )}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={isSubmitting}
                onClick={() => handleOpenChange(false)}
              >
                {t.cancel}
              </Button>
              <Button
                type="submit"
                disabled={isSubmitting}
                className="gap-1.5 bg-[#0a4c95] text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
                <span>{ti.submitCreate}</span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
