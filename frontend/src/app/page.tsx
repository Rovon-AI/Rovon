"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { useLocale } from "@/lib/i18n";

export default function RootRedirectPage() {
  const router = useRouter();
  const { messages } = useLocale();
  const { authStatus } = useAppSession();

  useEffect(() => {
    if (authStatus === "authenticated") {
      router.replace("/home");
    } else if (authStatus === "unauthenticated") {
      router.replace("/login");
    }
  }, [authStatus, router]);

  return (
    <div className="flex h-dvh w-screen items-center justify-center bg-zinc-50 text-zinc-600 dark:bg-neutral-950 dark:text-neutral-400">
      <div className="flex items-center gap-2 text-xs">
        <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
        <span>{messages.status.checkingAuth}</span>
      </div>
    </div>
  );
}
