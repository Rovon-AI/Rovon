"use client";

import { Loader2 } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useEffect } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { CurationStudio } from "@/components/CurationStudio";
import { useLocale } from "@/lib/i18n";

export default function DatasetStudioPage() {
  const params = useParams<{ datasetId: string }>();
  const router = useRouter();
  const { messages } = useLocale();
  const { authStatus, authSession, logout, isLoggingOut } = useAppSession();

  const rawDatasetId = params?.datasetId;
  const datasetId =
    typeof rawDatasetId === "string"
      ? decodeURIComponent(rawDatasetId)
      : Array.isArray(rawDatasetId) && rawDatasetId[0]
        ? decodeURIComponent(rawDatasetId[0])
        : "";

  useEffect(() => {
    if (authStatus === "unauthenticated") {
      const next = datasetId ? `/datasets/${encodeURIComponent(datasetId)}` : "/home";
      router.replace(`/login?next=${encodeURIComponent(next)}`);
    }
  }, [authStatus, datasetId, router]);

  if (authStatus !== "authenticated" || !authSession) {
    return (
      <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-600 dark:bg-neutral-950 dark:text-neutral-400">
        <div className="flex items-center gap-2 text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
          <span>{messages.status.checkingAuth}</span>
        </div>
      </div>
    );
  }

  return (
    <CurationStudio
      key={`${authSession.user.id}:${datasetId}`}
      initialDatasetId={datasetId}
      authSession={authSession}
      isLoggingOut={isLoggingOut}
      onLogout={() => {
        void logout();
      }}
    />
  );
}
