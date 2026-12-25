import { AlertCircle, CheckCircle2, Link2, Loader2, LogOut, ShieldAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import { LanguagePopover } from "@/components/LanguagePopover";
import { ThemeModeControl } from "@/components/ThemeModeControl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError, acceptInvite, previewInvite } from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import {
  clearInviteTokenFromUrl,
  clearPendingInviteToken,
  extractInviteTokenFromHash,
  readPendingInviteToken,
  savePendingInviteToken,
} from "@/lib/inviteToken";
import { formatIsoDate } from "@/components/teams/teamPermissions";
import type { InvitePreviewResponse } from "@/types/rovon";

type PageState =
  | { kind: "loading" }
  | { kind: "missing_token" }
  | { kind: "invalid" }
  | { kind: "rate_limited" }
  | { kind: "preview"; data: InvitePreviewResponse; token: string };

export default function InviteAcceptPage() {
  const navigate = useNavigate();
  const { messages } = useLocale();
  const ti = messages.teamsPage.inviteAccept;
  const t = messages.team;
  const {
    authStatus,
    authConfig,
    refreshTeams,
    selectTeam,
    logout,
    isLoggingOut,
  } = useAppSession();

  const [state, setState] = useState<PageState>({ kind: "loading" });
  const [isAccepting, setIsAccepting] = useState<boolean>(false);
  const [acceptError, setAcceptError] = useState<string>("");

  useEffect(() => {
    if (authStatus === "checking") {
      return;
    }

    const fromHash = extractInviteTokenFromHash(window.location.hash);
    if (fromHash) {
      savePendingInviteToken(fromHash);
      clearInviteTokenFromUrl();
    } else if (window.location.hash) {
      clearInviteTokenFromUrl();
      clearPendingInviteToken();
      setState({ kind: "invalid" });
      return;
    }

    const token = fromHash ?? readPendingInviteToken();
    if (!token) {
      setState({ kind: "missing_token" });
      return;
    }

    let active = true;
    const controller = new AbortController();
    setState({ kind: "loading" });
    previewInvite(token, controller.signal)
      .then((data) => {
        if (!active) {
          return;
        }
        if (data.already_member) {
          clearPendingInviteToken();
        }
        setState({ kind: "preview", data, token });
      })
      .catch((err) => {
        if (!active) {
          return;
        }
        if (err instanceof ApiError && err.status === 429) {
          setState({ kind: "rate_limited" });
          return;
        }
        clearPendingInviteToken();
        setState({ kind: "invalid" });
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [authStatus]);

  const handleGoToLogin = () => {
    // Never place the invite token in the /login URL query; it stays in sessionStorage only.
    navigate("/login?next=%2Finvites", { replace: false });
  };

  const handleAccept = async (token: string) => {
    setIsAccepting(true);
    setAcceptError("");
    try {
      const res = await acceptInvite(token);
      clearPendingInviteToken();
      clearInviteTokenFromUrl();
      await refreshTeams(res.team_id);
      selectTeam(res.team_id);
      navigate(`/teams/${encodeURIComponent(res.team_id)}`, { replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setAcceptError(ti.rateLimited);
      } else if (err instanceof ApiError && err.status === 404) {
        clearPendingInviteToken();
        setState({ kind: "invalid" });
      } else {
        setAcceptError(err instanceof Error ? err.message : ti.invalidDesc);
      }
    } finally {
      setIsAccepting(false);
    }
  };

  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-zinc-50 px-4 py-8 text-zinc-900 dark:bg-neutral-950 dark:text-neutral-100">
      <div className="w-full max-w-md space-y-4">
        <div className="flex items-center justify-end gap-2">
          <ThemeModeControl compact />
          <LanguagePopover />
        </div>

        <div className="flex flex-col items-center text-center">
          <img
            src="/images/rovon-logo.png"
            alt="Rovon"
            className="mb-2 h-9 w-auto object-contain dark:invert dark:hue-rotate-180"
          />
          <p className="text-xs font-medium text-zinc-500 dark:text-neutral-400">{ti.pageTitle}</p>
        </div>

        <div className="rounded-lg border border-zinc-200 bg-white p-6 dark:border-neutral-800 dark:bg-neutral-900">
          {state.kind === "loading" && (
            <div className="flex flex-col items-center gap-2 py-6 text-sm text-neutral-500 dark:text-neutral-400">
              <Loader2 className="h-5 w-5 animate-spin" strokeWidth={1.75} />
              <span>{ti.loading}</span>
            </div>
          )}

          {state.kind === "missing_token" && (
            <div className="space-y-4 text-center">
              <Link2 className="mx-auto h-7 w-7 text-neutral-400" strokeWidth={1.75} />
              <div>
                <h1 className="text-base font-semibold text-neutral-950 dark:text-neutral-50">
                  {ti.missingTokenTitle}
                </h1>
                <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                  {ti.missingTokenDesc}
                </p>
              </div>
              <Button variant="outline" onClick={() => navigate("/home")} className="w-full">
                {ti.goHome}
              </Button>
            </div>
          )}

          {(state.kind === "invalid" || state.kind === "rate_limited") && (
            <div className="space-y-4 text-center">
              <AlertCircle className="mx-auto h-7 w-7 text-rose-500" strokeWidth={1.75} />
              <div>
                <h1 className="text-base font-semibold text-neutral-950 dark:text-neutral-50">
                  {ti.invalidTitle}
                </h1>
                <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                  {state.kind === "rate_limited" ? ti.rateLimited : ti.invalidDesc}
                </p>
              </div>
              <Button
                variant="outline"
                onClick={() => navigate(authStatus === "authenticated" ? "/home" : "/login")}
                className="w-full"
              >
                {authStatus === "authenticated" ? ti.goHome : ti.backToLogin}
              </Button>
            </div>
          )}

          {state.kind === "preview" && (
            <div className="space-y-5">
              <div className="space-y-2 text-center">
                <h1 className="text-lg font-semibold text-neutral-950 dark:text-neutral-50">
                  {state.data.team_name}
                </h1>
                <div className="flex flex-wrap items-center justify-center gap-3 text-xs text-neutral-600 dark:text-neutral-400">
                  <div className="flex items-center gap-1.5">
                    <span>{ti.invitedRoleLabel}:</span>
                    <Badge
                      variant="secondary"
                      className="bg-blue-500/10 text-[#0a4c95] dark:bg-blue-500/15 dark:text-blue-300"
                    >
                      {state.data.role === "editor" ? t.roleEditor : t.roleViewer}
                    </Badge>
                  </div>
                  <span>
                    {ti.expiresAtLabel}:{" "}
                    {state.data.expires_at ? formatIsoDate(state.data.expires_at) : ti.neverExpires}
                  </span>
                </div>
              </div>

              {acceptError && (
                <div className="flex items-center gap-2 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                  <span>{acceptError}</span>
                </div>
              )}

              {!state.data.authenticated ? (
                <div className="space-y-3">
                  <p className="text-center text-xs text-neutral-600 dark:text-neutral-400">
                    {authConfig.registration_enabled ? ti.signInHint : ti.signInOnlyHint}
                  </p>
                  <Button
                    type="button"
                    onClick={handleGoToLogin}
                    className="w-full bg-[#0a4c95] text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
                  >
                    {ti.signInToJoin}
                  </Button>
                </div>
              ) : state.data.is_dev_account ? (
                <div className="space-y-3">
                  <div className="flex items-start gap-2 rounded border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                    <div>
                      <div className="font-semibold">{ti.devBlockedTitle}</div>
                      <p className="mt-0.5">{ti.devBlockedDesc}</p>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={isLoggingOut}
                    onClick={() => void logout()}
                    className="w-full gap-1.5"
                  >
                    <LogOut className="h-4 w-4" strokeWidth={1.75} />
                    <span>{ti.logoutButton}</span>
                  </Button>
                </div>
              ) : state.data.already_member ? (
                <div className="space-y-3 text-center">
                  <div className="flex items-center justify-center gap-1.5 text-sm font-medium text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" strokeWidth={1.75} />
                    <span>{ti.alreadyMemberTitle}</span>
                  </div>
                  <p className="text-xs text-neutral-600 dark:text-neutral-400">
                    {formatMessage(ti.alreadyMemberDesc, { teamName: state.data.team_name })}
                  </p>
                  <Button
                    type="button"
                    onClick={() => {
                      if (state.data.team_id) {
                        clearPendingInviteToken();
                        selectTeam(state.data.team_id);
                        navigate(`/teams/${encodeURIComponent(state.data.team_id)}`, {
                          replace: true,
                        });
                        return;
                      }
                      void handleAccept(state.token);
                    }}
                    disabled={isAccepting}
                    className="w-full bg-[#0a4c95] text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
                  >
                    {ti.openTeamButton}
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  disabled={isAccepting}
                  onClick={() => void handleAccept(state.token)}
                  className="w-full gap-2 bg-[#0a4c95] text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
                >
                  {isAccepting && <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />}
                  <span>{isAccepting ? ti.joining : ti.joinButton}</span>
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
