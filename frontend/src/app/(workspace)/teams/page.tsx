"use client";

import { Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useAppSession } from "@/components/AppSessionProvider";

export default function TeamsIndexRedirectPage() {
  const router = useRouter();
  const { selectedTeamId, teams, teamsLoading } = useAppSession();

  useEffect(() => {
    if (teamsLoading) {
      return;
    }
    const targetId = selectedTeamId || teams[0]?.id;
    if (targetId) {
      router.replace(`/teams/${encodeURIComponent(targetId)}`);
    } else {
      router.replace("/home");
    }
  }, [router, selectedTeamId, teams, teamsLoading]);

  return (
    <div className="flex h-64 items-center justify-center gap-2 text-xs text-zinc-500 dark:text-neutral-400">
      <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
      <span>Loading...</span>
    </div>
  );
}
