import { Loader2 } from "lucide-react";
import { useEffect } from "react";
import { useNavigate } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import { DEFAULT_DEMO_DATASET_ID, IS_DEMO_MODE } from "@/demo/isDemoMode";
import { useLocale } from "@/lib/i18n";

export default function RootRedirectPage() {
  const navigate = useNavigate();
  const { messages } = useLocale();
  const { authStatus } = useAppSession();

  useEffect(() => {
    if (authStatus === "authenticated") {
      navigate(IS_DEMO_MODE ? `/datasets/${DEFAULT_DEMO_DATASET_ID}` : "/home", {
        replace: true,
      });
    } else if (authStatus === "unauthenticated") {
      navigate("/login", { replace: true });
    }
  }, [authStatus, navigate]);

  return (
    <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-600 dark:bg-neutral-950 dark:text-neutral-400">
      <div className="flex items-center gap-2 text-xs">
        <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
        <span>{messages.status.checkingAuth}</span>
      </div>
    </div>
  );
}
