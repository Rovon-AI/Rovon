import { Activity, AlertCircle, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchTeamActivity } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import type { TeamAuditCategory, TeamAuditLogEntry } from "@/types/rovon";
import {
  formatAuditActionLabel,
  formatAuditActorName,
  formatAuditDetails,
  formatAuditTimestamp,
} from "./teamActivityFormat";

const ACTIVITY_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 250;

interface TeamActivityTabProps {
  teamId: string;
}

export function TeamActivityTab({ teamId }: TeamActivityTabProps) {
  const { messages } = useLocale();
  const a = messages.teamsPage.activity;
  const [filterText, setFilterText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [actionFilter, setActionFilter] = useState<"all" | TeamAuditCategory>("all");
  const [items, setItems] = useState<TeamAuditLogEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(filterText.trim());
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [filterText]);

  useEffect(() => {
    const controller = new AbortController();
    setIsLoading(true);
    setErrorMessage(null);

    fetchTeamActivity(
      teamId,
      {
        category: actionFilter === "all" ? undefined : actionFilter,
        q: debouncedQuery || undefined,
        offset: 0,
        limit: ACTIVITY_PAGE_SIZE,
      },
      controller.signal,
    )
      .then((res) => {
        setItems(res.items);
        setHasMore(res.has_more);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        setErrorMessage(err instanceof Error && err.message ? err.message : a.loadError);
        setItems([]);
        setHasMore(false);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => controller.abort();
  }, [teamId, actionFilter, debouncedQuery, a.loadError]);

  const handleLoadMore = async () => {
    if (isLoadingMore || !hasMore) {
      return;
    }
    setIsLoadingMore(true);
    setErrorMessage(null);
    try {
      const res = await fetchTeamActivity(teamId, {
        category: actionFilter === "all" ? undefined : actionFilter,
        q: debouncedQuery || undefined,
        offset: items.length,
        limit: ACTIVITY_PAGE_SIZE,
      });
      setItems((prev) => [...prev, ...res.items]);
      setHasMore(res.has_more);
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error && err.message ? err.message : a.loadError);
    } finally {
      setIsLoadingMore(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative w-72">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-neutral-400 dark:text-neutral-500"
            strokeWidth={1.75}
          />
          <Input
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
            placeholder={a.searchPlaceholder}
            className="h-9 rounded border-neutral-300 bg-white pl-9 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
          />
        </div>

        <select
          aria-label={a.filterAria}
          value={actionFilter}
          onChange={(event) =>
            setActionFilter(event.target.value as "all" | TeamAuditCategory)
          }
          className="h-9 rounded border border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-800 outline-none focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:focus:border-blue-500"
        >
          <option value="all">{a.filterAll}</option>
          <option value="member">{a.filterMember}</option>
          <option value="dataset">{a.filterDataset}</option>
          <option value="team">{a.filterTeam}</option>
        </select>
      </div>

      {errorMessage && (
        <div className="flex items-center gap-2 rounded border border-rose-200 bg-rose-50 px-4 py-2.5 text-sm font-medium text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={1.75} />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Audit log table */}
      <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-medium text-neutral-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
            <tr>
              <th className="w-48 px-5 py-3">{a.colTimestamp}</th>
              <th className="px-4 py-3">{a.colActor}</th>
              <th className="px-4 py-3">{a.colAction}</th>
              <th className="px-4 py-3">{a.colTarget}</th>
              <th className="px-5 py-3">{a.colDetails}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {isLoading ? (
              <tr>
                <td
                  colSpan={5}
                  className="px-6 py-12 text-center text-sm text-neutral-500 dark:text-neutral-400"
                >
                  {a.loading}
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-6 py-14 text-center">
                  <div className="mx-auto flex max-w-md flex-col items-center">
                    <Activity
                      className="mb-3 h-6 w-6 text-neutral-400 dark:text-neutral-500"
                      strokeWidth={1.75}
                    />
                    <p className="text-base font-semibold text-neutral-950 dark:text-neutral-100">
                      {a.emptyTitle}
                    </p>
                    <p className="mt-1.5 font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                      {a.emptyDesc}
                    </p>
                  </div>
                </td>
              </tr>
            ) : (
              items.map((entry) => (
                <tr
                  key={entry.id}
                  className="transition-colors duration-100 hover:bg-neutral-50 dark:hover:bg-neutral-800/50"
                >
                  <td className="px-5 py-3 font-mono text-xs whitespace-nowrap text-neutral-600 tabular-nums dark:text-neutral-400">
                    {formatAuditTimestamp(entry.created_at)}
                  </td>
                  <td className="px-4 py-3 text-sm font-medium text-neutral-900 dark:text-neutral-100">
                    {formatAuditActorName(entry, a.unknownActor)}
                  </td>
                  <td className="px-4 py-3">
                    <span className="inline-flex items-center rounded border border-neutral-200 bg-neutral-50 px-2 py-0.5 text-xs font-medium text-neutral-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                      {formatAuditActionLabel(entry, a)}
                    </span>
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-neutral-800 dark:text-neutral-200">
                    {entry.target_name}
                  </td>
                  <td className="px-5 py-3 text-sm text-neutral-600 dark:text-neutral-400">
                    {formatAuditDetails(entry, teamId, a)}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {hasMore && (
        <div className="flex justify-center pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isLoadingMore}
            onClick={() => void handleLoadMore()}
            className="rounded border-neutral-300 text-sm dark:border-neutral-700"
          >
            {isLoadingMore ? a.loading : a.loadMore}
          </Button>
        </div>
      )}
    </div>
  );
}
