import { Loader2 } from "lucide-react";
import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { sanitizeNextPath, useAppSession } from "@/components/AppSessionProvider";
import { AuthGate } from "@/components/AuthGate";
import { useLocale } from "@/lib/i18n";

export default function LoginPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { messages } = useLocale();
  const {
    authStatus,
    authConfig,
    authNoticeKind,
    retryAuth,
    onAuthenticated,
  } = useAppSession();

  const nextPath = sanitizeNextPath(searchParams.get("next"));

  useEffect(() => {
    if (authStatus === "authenticated") {
      navigate(nextPath, { replace: true });
    }
  }, [authStatus, navigate, nextPath]);

  if (authStatus === "checking" || authStatus === "authenticated") {
    return (
      <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-600 dark:bg-neutral-950 dark:text-neutral-400">
        <div className="flex items-center gap-2 text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
          <span>{messages.status.checkingAuth}</span>
        </div>
      </div>
    );
  }

  const noticeTone = authNoticeKind === "deleted" ? "success" : "warning";
  const noticeMessage =
    authNoticeKind === "deleted"
      ? messages.status.accountDeleted
      : authNoticeKind === "expired"
        ? messages.status.sessionExpired
        : authNoticeKind === "timeout"
          ? messages.status.authCheckTimeout
          : authNoticeKind === "connection"
            ? messages.status.connectionFailed
            : "";

  return (
    <AuthGate
      config={authConfig}
      noticeMessage={noticeMessage}
      noticeTone={noticeTone}
      onRetryConnection={
        authNoticeKind === "timeout" || authNoticeKind === "connection" ? retryAuth : undefined
      }
      onAuthenticated={async (session) => {
        await onAuthenticated(session);
        navigate(nextPath, { replace: true });
      }}
    />
  );
}
