"use client";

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
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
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
import { deleteDataset, fetchDatasets, triggerScan } from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import { recordRecentDataset } from "@/lib/workspacePreferences";
import type { DatasetSummary, ImportDatasetResult } from "@/types/ticklab";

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
  const router = useRouter();
  const { messages } = useLocale();
  const { authSession, selectedTeamId, activeTeam, refreshTeams } = useAppSession();

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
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
      router.push(`/datasets/${encodeURIComponent(datasetId)}`);
    },
    [authSession?.user.id, router, selectedTeamId],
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
      return <ArrowUpDown className="h-3 w-3 text-zinc-300" strokeWidth={1.75} />;
    }
    return sortDir === "asc" ? (
      <ArrowUp className="h-3 w-3 text-blue-600" strokeWidth={1.75} />
    ) : (
      <ArrowDown className="h-3 w-3 text-blue-600" strokeWidth={1.75} />
    );
  };

  const h = messages.home;

  return (
    <div className="flex h-full flex-col">
      {/* High-contrast page header & action toolbar */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-neutral-200 bg-white px-6 py-5 sm:px-8">
        <div className="min-w-0">
          <div className="flex items-baseline gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-neutral-950">{h.title}</h1>
            <span className="font-mono text-sm font-semibold text-neutral-500 tabular-nums">
              {formatMessage(h.datasetCount, { count: datasets.length })}
            </span>
          </div>
          <p className="mt-1 text-sm text-neutral-600">{h.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative w-60 sm:w-72">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-neutral-400"
              strokeWidth={1.75}
            />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={h.searchPlaceholder}
              className="h-9 rounded border-neutral-300 bg-white pl-9 text-sm text-neutral-950 placeholder:text-neutral-400 focus-visible:border-[#0a4c95]"
            />
          </div>

          {canImport && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isScanning || !selectedTeamId}
              onClick={() => void handleRescan()}
              className="h-9 gap-2 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 hover:bg-neutral-50"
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
              className="h-9 gap-2 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78]"
            >
              <FolderInput className="h-4 w-4" strokeWidth={1.75} />
              <span>{h.importButton}</span>
            </Button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div className="border-b border-rose-200 bg-rose-50 px-5 py-2 text-xs text-rose-700">
          {errorMessage}
        </div>
      )}

      {/* High-density dataset table */}
      <div className="min-h-0 flex-1 overflow-auto">
        {isLoading ? (
          <div className="flex h-48 items-center justify-center gap-2 text-xs text-zinc-500">
            <Loader2 className="h-4 w-4 animate-spin text-zinc-400" strokeWidth={1.75} />
            <span>Loading...</span>
          </div>
        ) : datasets.length === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center px-6 text-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50">
              <Database className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />
            </div>
            <p className="text-sm font-medium text-zinc-900">{h.emptyTitle}</p>
            <p className="mt-1 max-w-md text-xs text-zinc-500">{h.emptyDescription}</p>
            {canImport && (
              <Button
                type="button"
                size="sm"
                onClick={() => setImportModalOpen(true)}
                className="mt-4 h-8 gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700"
              >
                <FolderInput className="h-3.5 w-3.5" strokeWidth={1.75} />
                <span>{h.importButton}</span>
              </Button>
            )}
          </div>
        ) : filteredAndSorted.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center px-6 text-center">
            <p className="text-sm font-medium text-zinc-900">{h.noMatchTitle}</p>
            <p className="mt-1 text-xs text-zinc-500">{h.noMatchDescription}</p>
          </div>
        ) : (
          <table className="w-full border-collapse text-left text-sm">
            <thead className="sticky top-0 z-10 border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase">
              <tr>
                <th className="px-6 py-3 sm:px-8">
                  <button
                    type="button"
                    onClick={() => handleSort("name")}
                    className="inline-flex items-center gap-1 hover:text-neutral-950"
                  >
                    <span>{h.colName}</span>
                    {renderSortIcon("name")}
                  </button>
                </th>
                <th className="px-4 py-3">
                  <button
                    type="button"
                    onClick={() => handleSort("robot_type")}
                    className="inline-flex items-center gap-1 hover:text-neutral-950"
                  >
                    <span>{h.colRobot}</span>
                    {renderSortIcon("robot_type")}
                  </button>
                </th>
                <th className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => handleSort("active_episodes")}
                    className="inline-flex items-center justify-end gap-1 hover:text-neutral-950"
                  >
                    <span>{h.colEpisodes}</span>
                    {renderSortIcon("active_episodes")}
                  </button>
                </th>
                <th className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => handleSort("total_frames")}
                    className="inline-flex items-center justify-end gap-1 hover:text-neutral-950"
                  >
                    <span>{h.colFrames}</span>
                    {renderSortIcon("total_frames")}
                  </button>
                </th>
                <th className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => handleSort("fps")}
                    className="inline-flex items-center justify-end gap-1 hover:text-neutral-950"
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
                    className="inline-flex items-center gap-1 hover:text-neutral-950"
                  >
                    <span>{h.colUpdated}</span>
                    {renderSortIcon("updated_at")}
                  </button>
                </th>
                <th className="px-6 py-3 text-right sm:px-8">{h.colActions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 bg-white">
              {filteredAndSorted.map((ds) => {
                const displayName = ds.name || ds.id;
                const isDeleting = deletingDatasetId === ds.id;
                return (
                  <tr
                    key={ds.id}
                    onClick={() => openDatasetStudio(ds.id, ds.team_id)}
                    className="group cursor-pointer transition-colors duration-100 hover:bg-neutral-50"
                  >
                    <td className="px-6 py-3.5 sm:px-8">
                      <div className="flex items-center gap-2.5">
                        <span className="text-[15px] font-semibold text-neutral-950 group-hover:text-[#0a4c95]">
                          {displayName}
                        </span>
                        <span className="rounded border border-neutral-200 bg-neutral-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-neutral-600">
                          {ds.codebase_version}
                        </span>
                      </div>
                    </td>
                    <td className="px-4 py-3.5 font-mono text-[13px] text-neutral-700">
                      {ds.robot_type || "—"}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-sm font-semibold text-neutral-950 tabular-nums">
                      <span>{ds.active_episodes.toLocaleString()}</span>
                      {ds.deleted_episodes > 0 && (
                        <span className="ml-1.5 text-xs font-normal text-neutral-500">
                          ({formatMessage(h.deletedTag, { count: ds.deleted_episodes })})
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-[13px] text-neutral-800 tabular-nums">
                      {ds.total_frames.toLocaleString()}
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-[13px] text-neutral-800 tabular-nums">
                      {ds.fps}
                    </td>
                    <td className="hidden px-4 py-3.5 lg:table-cell">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {ds.cameras.length === 0 ? (
                          <span className="text-xs text-neutral-400">—</span>
                        ) : (
                          ds.cameras.slice(0, 3).map((cam) => (
                            <span
                              key={cam.key}
                              className="inline-flex items-center gap-1 rounded border border-neutral-200 bg-neutral-50 px-2 py-0.5 font-mono text-xs text-neutral-700"
                            >
                              <Camera className="h-3.5 w-3.5 text-neutral-400" strokeWidth={1.75} />
                              <span>{cam.label}</span>
                            </span>
                          ))
                        )}
                        {ds.cameras.length > 3 && (
                          <span className="font-mono text-xs text-neutral-500 tabular-nums">
                            +{ds.cameras.length - 3}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="hidden px-4 py-3.5 font-mono text-[13px] text-neutral-600 tabular-nums xl:table-cell">
                      {formatShortTimestamp(ds.updated_at)}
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
                          className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:border-neutral-400 hover:bg-neutral-50"
                        >
                          <span>{h.openStudio}</span>
                          <ExternalLink className="h-3.5 w-3.5 text-neutral-500" strokeWidth={1.75} />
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
                                  className="h-7 w-7 rounded-md text-zinc-400 hover:bg-rose-50 hover:text-rose-600"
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
