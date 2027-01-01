import { Loader2 } from "lucide-react";
import { useEffect } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import { CurationStudio } from "@/components/CurationStudio";
import { useLocale } from "@/lib/i18n";

export default function DatasetStudioPage() {
  const params = useParams<{ datasetId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { messages } = useLocale();
  const { authStatus, authSession, authConfig, logout, isLoggingOut } = useAppSession();

  const datasetId = params.datasetId ?? "";
  const initialEpisodeId = searchParams.get("episode") ?? undefined;

  useEffect(() => {
    if (authStatus === "unauthenticated") {
      const next = datasetId ? `/datasets/${encodeURIComponent(datasetId)}` : "/home";
      navigate(`/login?next=${encodeURIComponent(next)}`, { replace: true });
    }
  }, [authStatus, datasetId, navigate]);

  if (authStatus !== "authenticated" || !authSession) {
    return (
      <div className="flex h-dvh w-screen items-center justify-center bg-neutral-50 text-neutral-600 dark:bg-neutral-950 dark:text-neutral-400">
        <div className="flex items-center gap-2 text-xs">
          <Loader2 className="h-4 w-4 animate-spin text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
          <span>{messages.status.checkingAuth}</span>
        </div>
      </div>
    );
  }

  return (
    <CurationStudio
      key={`${authSession.user.id}:${datasetId}`}
      initialDatasetId={datasetId}
      initialEpisodeId={initialEpisodeId}
      authSession={authSession}
      supportsLocalScan={authConfig.supports_local_scan !== false}
      isLoggingOut={isLoggingOut}
      onLogout={() => {
        void logout();
      }}
    />
  );
}
