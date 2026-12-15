import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatMessage, useLocale } from "@/lib/i18n";
import { formatByteSize } from "@/lib/storageFormat";
import type { TeamStorageBreakdown } from "@/types/rovon";

interface StorageTeamsTableProps {
  teams: TeamStorageBreakdown[];
  isClearing: boolean;
  onRequestClearTeam: (teamId: string) => void;
}

export function StorageTeamsTable({
  teams,
  isClearing,
  onRequestClearTeam,
}: StorageTeamsTableProps) {
  const { messages } = useLocale();
  const st = messages.settings.storage;

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-100">
          {st.teamsTitle}
        </h3>
        <p className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
          {st.teamsDescription}
        </p>
      </div>

      <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
            <tr>
              <th className="px-4 py-3">{st.colTeam}</th>
              <th className="px-4 py-3 text-right">{st.colDatasets}</th>
              <th className="px-4 py-3 text-right">{st.colManagedSize}</th>
              <th className="px-4 py-3 text-right">{st.colSpriteCache}</th>
              <th className="px-4 py-3 text-right">{st.colTelemetryCache}</th>
              <th className="px-4 py-3 text-right">{st.colAction}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {teams.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-4 py-6 text-center text-sm text-neutral-500 dark:text-neutral-400"
                >
                  {st.teamsEmpty}
                </td>
              </tr>
            ) : (
              teams.map((team) => (
                <tr
                  key={team.team_id}
                  className="transition-colors duration-100 hover:bg-neutral-50/70 dark:hover:bg-neutral-800/40"
                >
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-neutral-950 dark:text-neutral-100">
                        {team.team_name}
                      </span>
                      {team.is_personal && (
                        <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] font-semibold text-neutral-700 ring-1 ring-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:ring-neutral-700">
                          {st.personalBadge}
                        </span>
                      )}
                      <span className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-neutral-600 uppercase dark:bg-neutral-800 dark:text-neutral-400">
                        {team.my_role}
                      </span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-xs text-neutral-800 tabular-nums dark:text-neutral-200">
                    <div>{team.dataset_count}</div>
                    {team.linked_dataset_count > 0 && (
                      <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                        {formatMessage(st.linkedShortMeta, {
                          count: team.linked_dataset_count,
                        })}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-xs font-medium text-neutral-900 tabular-nums dark:text-neutral-100">
                    {formatByteSize(team.managed_dataset_bytes)}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-xs text-neutral-800 tabular-nums dark:text-neutral-200">
                    <div>{formatByteSize(team.sprite_cache_bytes)}</div>
                    <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                      {formatMessage(st.fileCountMeta, {
                        count: team.sprite_cache_files,
                      })}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-xs text-neutral-800 tabular-nums dark:text-neutral-200">
                    <div>{formatByteSize(team.telemetry_cache_bytes)}</div>
                    <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                      {formatMessage(st.fileCountMeta, {
                        count: team.telemetry_cache_files,
                      })}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {team.can_clear_cache ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          isClearing ||
                          team.sprite_cache_files + team.telemetry_cache_files === 0
                        }
                        onClick={() => onRequestClearTeam(team.team_id)}
                        className="h-7 gap-1 rounded border-neutral-300 bg-white px-2.5 text-xs font-semibold text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
                      >
                        <Trash2 className="h-3 w-3" strokeWidth={1.75} />
                        <span>{st.clearTeamButton}</span>
                      </Button>
                    ) : (
                      <span className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                        {st.viewOnlyLabel}
                      </span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
