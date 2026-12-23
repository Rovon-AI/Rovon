import { Database, FolderInput, Settings, Users } from "lucide-react";
import { Link } from "react-router";
import { useLocale } from "@/lib/i18n";
import type { TeamSummary } from "@/types/rovon";

interface HomeQuickAccessGridProps {
  datasetCount: number;
  canImport: boolean;
  selectedTeamId: string;
  activeTeam: TeamSummary | null;
  teamHref: string;
  onOpenImport: () => void;
}

export function HomeQuickAccessGrid({
  datasetCount,
  canImport,
  selectedTeamId,
  activeTeam,
  teamHref,
  onOpenImport,
}: HomeQuickAccessGridProps) {
  const { messages } = useLocale();
  const hp = messages.homePage;

  return (
    <section className="space-y-3">
      <h2 className="text-base font-semibold tracking-tight text-neutral-950 dark:text-neutral-50">
        {hp.quickAccessHeading}
      </h2>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Link
          to="/datasets"
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-4 transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95]/30 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70 dark:focus-visible:ring-blue-500/30"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              <Database className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
              <span>{messages.nav.datasets}</span>
            </span>
            <span className="text-sm font-semibold text-neutral-700 tabular-nums dark:text-neutral-200">
              {datasetCount}
            </span>
          </div>
          <p className="mt-2 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
            {hp.quickDatasetsDesc}
          </p>
        </Link>

        <button
          type="button"
          disabled={!canImport || !selectedTeamId}
          onClick={onOpenImport}
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-4 text-left transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95]/30 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-neutral-200 disabled:hover:bg-white dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70 dark:focus-visible:ring-blue-500/30 dark:disabled:hover:border-neutral-800 dark:disabled:hover:bg-neutral-900"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              <FolderInput className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
              <span>{messages.home.importButton}</span>
            </span>
            {!canImport && (
              <span className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                {messages.team.readOnlyBadge}
              </span>
            )}
          </div>
          <p className="mt-2 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
            {hp.quickImportDesc}
          </p>
        </button>

        <Link
          to={teamHref}
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-4 transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95]/30 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70 dark:focus-visible:ring-blue-500/30"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              <Users className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
              <span>{messages.nav.team}</span>
            </span>
            {activeTeam && (
              <span className="text-sm font-semibold text-neutral-700 tabular-nums dark:text-neutral-200">
                {activeTeam.member_count}
              </span>
            )}
          </div>
          <p className="mt-2 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
            {hp.quickTeamDesc}
          </p>
        </Link>

        <Link
          to="/settings"
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-4 transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95]/30 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70 dark:focus-visible:ring-blue-500/30"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              <Settings className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
              <span>{messages.nav.settings}</span>
            </span>
          </div>
          <p className="mt-2 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
            {hp.quickSettingsDesc}
          </p>
        </Link>
      </div>
    </section>
  );
}
