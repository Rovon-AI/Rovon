import { Loader2 } from "lucide-react";
import { useEffect } from "react";
import { useNavigate } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";

export default function TeamsIndexPage() {
  const navigate = useNavigate();
  const { selectedTeamId, teams, teamsLoading } = useAppSession();

  useEffect(() => {
    if (teamsLoading) {
      return;
    }
    const targetId = selectedTeamId || teams[0]?.id;
    if (targetId) {
      navigate(`/teams/${encodeURIComponent(targetId)}`, { replace: true });
    } else {
      navigate("/home", { replace: true });
    }
  }, [navigate, selectedTeamId, teams, teamsLoading]);

  return (
    <div className="flex h-64 items-center justify-center gap-2 text-xs text-zinc-500 dark:text-neutral-400">
      <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
      <span>Loading...</span>
    </div>
  );
}
