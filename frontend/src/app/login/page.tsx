"use client";

import { Loader2 } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect } from "react";
import { sanitizeNextPath, useAppSession } from "@/components/AppSessionProvider";
import { AuthGate } from "@/components/AuthGate";
import { useLocale } from "@/lib/i18n";

function LoginPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { messages } = useLocale();
  const {
    authStatus,
    authConfig,
    authNoticeKind,
    retryAuth,
    onAuthenticated,
  } = useAppSession();

  const nextPath = sanitizeNextPath(searchParams?.get("next"));

  useEffect(() => {
    if (authStatus === "authenticated") {
      router.replace(nextPath);
    }
  }, [authStatus, nextPath, router]);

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
        router.replace(nextPath);
      }}
    />
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-500 dark:bg-neutral-950 dark:text-neutral-400">
          <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
        </div>
      }
    >
      <LoginPageContent />
    </Suspense>
  );
}
