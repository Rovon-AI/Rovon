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
    <section className="space-y-3.5">
      <h2 className="text-base font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
        {hp.quickAccessHeading}
      </h2>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Link
          to="/datasets"
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-5 transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70"
        >
          <div className="flex items-start justify-between gap-3">
            <Database
              className="h-7 w-7 text-[#0a4c95] transition-colors duration-100 dark:text-blue-400"
              strokeWidth={1.75}
            />
            <span className="font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
              {datasetCount}
            </span>
          </div>
          <div className="mt-5">
            <div className="text-base font-bold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              {messages.nav.datasets}
            </div>
            <p className="mt-1 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
              {hp.quickDatasetsDesc}
            </p>
          </div>
        </Link>

        <button
          type="button"
          disabled={!canImport || !selectedTeamId}
          onClick={onOpenImport}
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-5 text-left transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-neutral-200 disabled:hover:bg-white dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70 dark:disabled:hover:border-neutral-800 dark:disabled:hover:bg-neutral-900"
        >
          <div className="flex items-start justify-between gap-3">
            <FolderInput className="h-7 w-7 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
            {!canImport && (
              <span className="rounded border border-neutral-300 bg-neutral-100 px-1.5 py-0.5 text-[11px] font-semibold text-neutral-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-400">
                {messages.team.readOnlyBadge}
              </span>
            )}
          </div>
          <div className="mt-5">
            <div className="text-base font-bold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              {messages.home.importButton}
            </div>
            <p className="mt-1 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
              {hp.quickImportDesc}
            </p>
          </div>
        </button>

        <Link
          to={teamHref}
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-5 transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70"
        >
          <div className="flex items-start justify-between gap-3">
            <Users className="h-7 w-7 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
            {activeTeam && (
              <span className="font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                {activeTeam.member_count}
              </span>
            )}
          </div>
          <div className="mt-5">
            <div className="text-base font-bold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              {messages.nav.team}
            </div>
            <p className="mt-1 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
              {hp.quickTeamDesc}
            </p>
          </div>
        </Link>

        <Link
          to="/settings"
          className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-5 transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70"
        >
          <div className="flex items-start justify-between gap-3">
            <Settings className="h-7 w-7 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
          </div>
          <div className="mt-5">
            <div className="text-base font-bold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
              {messages.nav.settings}
            </div>
            <p className="mt-1 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
              {hp.quickSettingsDesc}
            </p>
          </div>
        </Link>
      </div>
    </section>
  );
}
