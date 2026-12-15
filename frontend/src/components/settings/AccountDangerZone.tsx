import { AlertTriangle, ExternalLink } from "lucide-react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import type { TeamSummary } from "@/types/rovon";

interface AccountDangerZoneProps {
  isDevAccount: boolean;
  ownedSharedTeams: TeamSummary[];
  isDeletingAccount: boolean;
  onOpenDeleteDialog: () => void;
}

export function AccountDangerZone({
  isDevAccount,
  ownedSharedTeams,
  isDeletingAccount,
  onOpenDeleteDialog,
}: AccountDangerZoneProps) {
  const { messages } = useLocale();
  const a = messages.settings.account;

  return (
    <section className="overflow-hidden rounded border border-rose-300 bg-white dark:border-rose-900/80 dark:bg-neutral-900">
      <div className="border-b border-rose-200 bg-rose-50 px-5 py-3 dark:border-rose-900/80 dark:bg-rose-950/50">
        <h2 className="text-xs font-bold tracking-wider text-rose-900 uppercase dark:text-rose-300">
          {a.dangerZoneTitle}
        </h2>
      </div>

      <div className="space-y-4 p-5">
        <div>
          <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
            {a.deleteAccountTitle}
          </h3>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {a.deleteAccountDesc}
          </p>
        </div>

        {isDevAccount && (
          <div className="rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
            {a.devDeleteDisabled}
          </div>
        )}

        {ownedSharedTeams.length > 0 && (
          <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-4 dark:border-amber-800/80 dark:bg-amber-950/40">
            <div className="flex items-center gap-2 text-sm font-semibold text-amber-950 dark:text-amber-200">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" strokeWidth={1.75} />
              <span>{a.transferRequiredTitle}</span>
            </div>
            <p className="text-xs text-amber-900 dark:text-amber-300/90">
              {a.transferRequiredDesc}
            </p>
            <ul className="space-y-1.5 pt-1">
              {ownedSharedTeams.map((team) => (
                <li
                  key={team.id}
                  className="flex items-center justify-between rounded border border-amber-200 bg-white px-3 py-2 text-sm dark:border-amber-800/60 dark:bg-neutral-900"
                >
                  <span className="font-semibold text-neutral-900 dark:text-neutral-100">{team.name}</span>
                  <Link
                    to={`/teams/${encodeURIComponent(team.id)}`}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-[#0a4c95] hover:underline dark:text-blue-400"
                  >
                    <span>{a.openTeamSettings}</span>
                    <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={ownedSharedTeams.length > 0 || isDevAccount || isDeletingAccount}
            onClick={onOpenDeleteDialog}
            className="h-9 rounded border-rose-300 bg-white px-4 text-sm font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/60"
          >
            {a.deleteAccountButton}
          </Button>
        </div>
      </div>
    </section>
  );
}
