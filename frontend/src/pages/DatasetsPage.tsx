import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Camera,
  Database,
  ExternalLink,
  FolderInput,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { UserAvatar } from "@/components/UserAvatar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { deleteDataset, fetchDatasets, fetchTeamPresence, triggerScan } from "@/lib/api";
import { filterVisibleParticipants } from "@/lib/collaboration";
import { formatMessage, useLocale } from "@/lib/i18n";
import { useRovonSettings } from "@/lib/settings";
import { recordRecentDataset } from "@/lib/workspacePreferences";
import type { DatasetSummary, ImportDatasetResult, PresenceParticipant } from "@/types/rovon";

type SortColumn = "name" | "robot_type" | "active_episodes" | "total_frames" | "fps" | "updated_at";
type SortDirection = "asc" | "desc";

function formatShortTimestamp(iso: string): string {
  if (!iso) {
    return "—";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 16);
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export default function DatasetsPage() {
  const navigate = useNavigate();
  const { messages } = useLocale();
  const { settings } = useRovonSettings();
  const { authSession, selectedTeamId, activeTeam, refreshTeams } = useAppSession();

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [presenceByDataset, setPresenceByDataset] = useState<Record<string, PresenceParticipant[]>>({});
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [deletingDatasetId, setDeletingDatasetId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>("");

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [sortCol, setSortCol] = useState<SortColumn>("name");
  const [sortDir, setSortDir] = useState<SortDirection>("asc");
  const [importModalOpen, setImportModalOpen] = useState<boolean>(false);

  const canImport = activeTeam ? activeTeam.my_permissions.can_import : false;
  const canDelete = activeTeam ? activeTeam.my_permissions.can_delete_dataset : false;

  const loadDatasets = useCallback(async (teamId: string) => {
    if (!teamId) {
      setDatasets([]);
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setErrorMessage("");
    try {
      const list = await fetchDatasets(teamId);
      setDatasets(list);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDatasets(selectedTeamId);
  }, [loadDatasets, selectedTeamId]);

  useEffect(() => {
    if (!selectedTeamId) {
      setPresenceByDataset({});
      return;
    }
    let cancelled = false;
    const loadPresence = async () => {
      try {
        const res = await fetchTeamPresence(selectedTeamId);
        if (cancelled) {
          return;
        }
        const nextMap: Record<string, PresenceParticipant[]> = {};
        for (const dsEntry of res.datasets) {
          nextMap[dsEntry.dataset_id] = dsEntry.participants;
        }
        setPresenceByDataset(nextMap);
      } catch {
        // Presence indicator on dataset list is best-effort.
      }
    };
    void loadPresence();
    const timer = window.setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        void loadPresence();
      }
    }, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [selectedTeamId]);

  const handleSort = (column: SortColumn) => {
    if (sortCol === column) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(column);
      setSortDir(column === "name" || column === "robot_type" ? "asc" : "desc");
    }
  };

  const filteredAndSorted = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? datasets.filter((ds) => {
          const name = (ds.name || ds.id).toLowerCase();
          const robot = (ds.robot_type || "").toLowerCase();
          const cams = ds.cameras.map((c) => c.label.toLowerCase()).join(" ");
          return name.includes(q) || robot.includes(q) || cams.includes(q);
        })
      : datasets;

    return [...filtered].sort((a, b) => {
      let cmp = 0;
      switch (sortCol) {
        case "name":
          cmp = (a.name || a.id).localeCompare(b.name || b.id);
          break;
        case "robot_type":
          cmp = (a.robot_type || "").localeCompare(b.robot_type || "");
          break;
        case "active_episodes":
          cmp = a.active_episodes - b.active_episodes;
          break;
        case "total_frames":
          cmp = a.total_frames - b.total_frames;
          break;
        case "fps":
          cmp = a.fps - b.fps;
          break;
        case "updated_at":
          cmp = a.updated_at.localeCompare(b.updated_at);
          break;
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [datasets, searchQuery, sortCol, sortDir]);

  const handleRescan = async () => {
    if (!selectedTeamId || !canImport || isScanning) {
      return;
    }
    setIsScanning(true);
    setErrorMessage("");
    try {
      await triggerScan(selectedTeamId);
      await Promise.all([loadDatasets(selectedTeamId), refreshTeams(selectedTeamId)]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsScanning(false);
    }
  };

  const openDatasetStudio = useCallback(
    (datasetId: string, teamId?: string) => {
      const uid = authSession?.user.id;
      const tid = teamId || selectedTeamId;
      if (uid && tid && datasetId) {
        recordRecentDataset(uid, tid, datasetId);
      }
      navigate(`/datasets/${encodeURIComponent(datasetId)}`);
    },
    [authSession?.user.id, navigate, selectedTeamId],
  );

  const handleImported = async (result: ImportDatasetResult) => {
    await Promise.all([loadDatasets(selectedTeamId), refreshTeams(selectedTeamId)]);
    if (result.dataset_id) {
      openDatasetStudio(result.dataset_id, result.team_id ?? selectedTeamId);
    }
  };

  const handleDelete = async (datasetId: string) => {
    setDeletingDatasetId(datasetId);
    setErrorMessage("");
    try {
      await deleteDataset(datasetId, true);
      await Promise.all([loadDatasets(selectedTeamId), refreshTeams(selectedTeamId)]);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingDatasetId(null);
    }
  };

  const renderSortIcon = (column: SortColumn) => {
    if (sortCol !== column) {
      return <ArrowUpDown className="h-3 w-3 text-zinc-300 dark:text-neutral-600" strokeWidth={1.75} />;
    }
    return sortDir === "asc" ? (
      <ArrowUp className="h-3 w-3 text-blue-600 dark:text-blue-400" strokeWidth={1.75} />
    ) : (
      <ArrowDown className="h-3 w-3 text-blue-600 dark:text-blue-400" strokeWidth={1.75} />
    );
  };

  const h = messages.home;

  return (
    <div className="flex h-full flex-col">
      {/* High-contrast page header & action toolbar */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-neutral-200 bg-white px-6 py-5 sm:px-8 dark:border-neutral-800 dark:bg-neutral-950">
        <div className="min-w-0">
          <div className="flex items-baseline gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">{h.title}</h1>
            <span className="font-mono text-sm font-semibold text-neutral-500 tabular-nums dark:text-neutral-400">
              {formatMessage(h.datasetCount, { count: datasets.length })}
            </span>
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{h.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-60 sm:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-neutral-400 dark:text-neutral-500"
              strokeWidth={1.75}
            />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={h.searchPlaceholder}
              className="h-9 rounded border-neutral-300 bg-white pl-9 text-sm text-neutral-950 placeholder:text-neutral-400 focus-visible:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:border-blue-500"
            />
          </div>

          {canImport && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isScanning || !selectedTeamId}
              onClick={() => void handleRescan()}
              className="h-9 gap-2 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <RefreshCw
                className={`h-4 w-4 ${isScanning ? "animate-spin" : ""}`}
                strokeWidth={1.75}
              />
              <span>{isScanning ? h.rescanningButton : h.rescanButton}</span>
            </Button>
          )}

          {canImport && (
            <Button
              type="button"
              size="sm"
              disabled={!selectedTeamId}
              onClick={() => setImportModalOpen(true)}
              className="h-9 gap-2 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              <FolderInput className="h-4 w-4" strokeWidth={1.75} />
              <span>{h.importButton}</span>
            </Button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div className="border-b border-rose-200 bg-rose-50 px-5 py-2 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          {errorMessage}
        </div>
      )}

      {/* High-density dataset table */}
      <div className="min-h-0 flex-1 overflow-auto">
        {isLoading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-xs text-zinc-500 dark:text-neutral-400">
            <Loader2 className="h-4 w-4 animate-spin text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
            <span>Loading...</span>
          </div>
        ) : datasets.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center px-6 text-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 dark:border-neutral-800 dark:bg-neutral-900">
              <Database className="h-4 w-4 text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
            </div>
            <p className="text-sm font-medium text-zinc-900 dark:text-neutral-100">{h.emptyTitle}</p>
            <p className="mt-1 max-w-md text-xs text-zinc-500 dark:text-neutral-400">{h.emptyDescription}</p>
            {canImport && (
              <Button
                type="button"
                size="sm"
                onClick={() => setImportModalOpen(true)}
                className="mt-4 h-8 gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 dark:hover:bg-blue-500"
              >
                <FolderInput className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>{h.importButton}</span>
              </Button>
            )}
          </div>
        ) : filteredAndSorted.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center px-6 text-center">
            <p className="text-sm font-medium text-zinc-900 dark:text-neutral-100">{h.noMatchTitle}</p>
            <p className="mt-1 text-xs text-zinc-500 dark:text-neutral-400">{h.noMatchDescription}</p>
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-sm">
            <thead className="sticky top-0 z-10 border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
              <tr>
                <th className="px-6 py-3 sm:px-8">
                  <button
                    type="button"
                    onClick={() => handleSort("name")}
                    className="inline-flex items-center gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
                  >
                    <span>{h.colName}</span>
                    {renderSortIcon("name")}
                  </button>
                </th>
                <th className="px-4 py-3">
                  <button
                    type="button"
                    onClick={() => handleSort("robot_type")}
                    className="inline-flex items-center gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
                  >
                    <span>{h.colRobot}</span>
                    {renderSortIcon("robot_type")}
                  </button>
                </th>
                <th className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => handleSort("active_episodes")}
                    className="inline-flex items-center justify-end gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
                  >
                    <span>{h.colEpisodes}</span>
                    {renderSortIcon("active_episodes")}
                  </button>
                </th>
                <th className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => handleSort("total_frames")}
                    className="inline-flex items-center justify-end gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
                  >
                    <span>{h.colFrames}</span>
                    {renderSortIcon("total_frames")}
                  </button>
                </th>
                <th className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => handleSort("fps")}
                    className="inline-flex items-center justify-end gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
                  >
                    <span>{h.colFps}</span>
                    {renderSortIcon("fps")}
                  </button>
                </th>
                <th className="hidden px-4 py-3 lg:table-cell">{h.colCameras}</th>
                <th className="hidden px-4 py-3 xl:table-cell">
                  <button
                    type="button"
                    onClick={() => handleSort("updated_at")}
                    className="inline-flex items-center gap-1 hover:text-neutral-950 dark:hover:text-neutral-100"
                  >
                    <span>{h.colUpdated}</span>
                    {renderSortIcon("updated_at")}
                  </button>
                </th>
                <th className="hidden px-4 py-3 md:table-cell">{h.colActive}</th>
                <th className="px-6 py-3 text-right sm:px-8">{h.colActions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 bg-white dark:divide-neutral-800 dark:bg-neutral-950">
              {filteredAndSorted.map((ds) => {
                const displayName = ds.name || ds.id;
                const isDeleting = deletingDatasetId === ds.id;
                return (
                  <tr
                    key={ds.id}
                    onClick={() => openDatasetStudio(ds.id, ds.team_id)}
                    className="group cursor-pointer transition-colors duration-100 hover:bg-neutral-50 dark:hover:bg-neutral-900/80"
                  >
                    <td className="px-6 py-3.5 sm:px-8">
                      <div className="flex items-center gap-2.5">
                        <span className="text-[15px] font-semibold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-100 dark:group-hover:text-blue-400">
                          {displayName}
                        </span>
                        <span className="rounded border border-neutral-200 bg-neutral-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
                          {ds.codebase_version}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-3.5 font-mono text-[13px] text-neutral-700 dark:text-neutral-300">
                      {ds.robot_type || "—"}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-sm font-semibold text-neutral-950 tabular-nums dark:text-neutral-100">
                      <span>{ds.active_episodes.toLocaleString()}</span>
                      {ds.deleted_episodes > 0 && (
                        <span className="ml-1.5 text-xs font-normal text-neutral-500 dark:text-neutral-400">
                          ({formatMessage(h.deletedTag, { count: ds.deleted_episodes })})
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-[13px] text-neutral-800 tabular-nums dark:text-neutral-300">
                      {ds.total_frames.toLocaleString()}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-[13px] text-neutral-800 tabular-nums dark:text-neutral-300">
                      {ds.fps}
                    </td>
                    <td className="hidden px-4 py-3.5 lg:table-cell">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {ds.cameras.length === 0 ? (
                          <span className="text-xs text-neutral-400 dark:text-neutral-500">—</span>
                        ) : (
                          ds.cameras.slice(0, 3).map((cam) => (
                            <span
                              key={cam.key}
                              className="inline-flex items-center gap-1 rounded border border-neutral-200 bg-neutral-50 px-2 py-0.5 font-mono text-xs text-neutral-700 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300"
                            >
                              <Camera className="h-3.5 w-3.5 text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
                              <span>{cam.label}</span>
                            </span>
                          ))
                        )}
                        {ds.cameras.length > 3 && (
                          <span className="font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                            +{ds.cameras.length - 3}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="hidden px-4 py-3.5 font-mono text-[13px] text-neutral-600 tabular-nums xl:table-cell dark:text-neutral-400">
                      {formatShortTimestamp(ds.updated_at)}
                    </td>
                    <td className="hidden px-4 py-3.5 md:table-cell">
                      {(() => {
                        const rawActive = presenceByDataset[ds.id] ?? [];
                        const activeUsers = filterVisibleParticipants(
                          rawActive,
                          settings.showPresenceViewers,
                        );
                        if (activeUsers.length === 0) {
                          return (
                            <span className="font-mono text-xs text-neutral-400 dark:text-neutral-600">
                              —
                            </span>
                          );
                        }
                        const visible = activeUsers.slice(0, 3);
                        const extra = activeUsers.length - visible.length;
                        const tooltip = activeUsers
                          .map((p) =>
                            p.episode_index !== null
                              ? `${p.display_name} (@${p.username}) · #${String(p.episode_index).padStart(2, "0")}`
                              : `${p.display_name} (@${p.username})`,
                          )
                          .join("\n");
                        return (
                          <div title={tooltip} className="flex items-center -space-x-1.5">
                            {visible.map((participant) => (
                              <span
                                key={participant.actor_id}
                                className={`inline-flex rounded-full ring-2 ${
                                  participant.has_lock
                                    ? "ring-amber-500 dark:ring-amber-400"
                                    : participant.mode === "editing"
                                      ? "ring-blue-600 dark:ring-blue-400"
                                      : "ring-white dark:ring-neutral-950"
                                }`}
                              >
                                <UserAvatar
                                  displayName={participant.display_name}
                                  username={participant.username}
                                  avatarUrl={participant.avatar_url}
                                  size="xs"
                                  className="h-5 w-5 text-[10px]"
                                />
                              </span>
                            ))}
                            {extra > 0 && (
                              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-neutral-200 bg-neutral-100 px-1 font-mono text-[10px] font-semibold text-neutral-700 tabular-nums dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                                +{extra}
                              </span>
                            )}
                          </div>
                        );
                      })()}
                    </td>
                    <td
                      className="px-6 py-3.5 text-right sm:px-8"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => openDatasetStudio(ds.id, ds.team_id)}
                          className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:border-neutral-400 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:border-neutral-600 dark:hover:bg-neutral-800"
                        >
                          <span>{h.openStudio}</span>
                          <ExternalLink className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                        </Button>

                        {canDelete && (
                          <AlertDialog>
                            <AlertDialogTrigger
                              render={
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  disabled={isDeleting}
                                  aria-label={messages.team.deleteDatasetButton}
                                  className="h-7 w-7 rounded-md text-zinc-400 hover:bg-rose-50 hover:text-rose-600 dark:text-neutral-500 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                                />
                              }
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                            </AlertDialogTrigger>
                            <AlertDialogContent>
                              <AlertDialogHeader>
                                <AlertDialogTitle>
                                  {messages.team.deleteDatasetConfirmTitle}
                                </AlertDialogTitle>
                                <AlertDialogDescription>
                                  {formatMessage(messages.team.deleteDatasetConfirmBody, {
                                    id: displayName,
                                  })}
                                </AlertDialogDescription>
                              </AlertDialogHeader>
                              <AlertDialogFooter>
                                <AlertDialogCancel>{messages.team.cancel}</AlertDialogCancel>
                                <AlertDialogAction
                                  onClick={() => void handleDelete(ds.id)}
                                  className="bg-rose-600 text-white hover:bg-rose-700"
                                >
                                  {messages.team.deleteDatasetButton}
                                </AlertDialogAction>
                              </AlertDialogFooter>
                            </AlertDialogContent>
                          </AlertDialog>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <ImportDatasetModal
        open={importModalOpen}
        teamId={selectedTeamId || undefined}
        teamName={activeTeam?.name}
        onOpenChange={setImportModalOpen}
        onImported={(result) => void handleImported(result)}
      />
    </div>
  );
}
