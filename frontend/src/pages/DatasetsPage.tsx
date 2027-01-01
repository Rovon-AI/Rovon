import { FolderInput, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import {
  type DatasetSortColumn,
  type DatasetSortDirection,
  DatasetsTable,
} from "@/components/datasets/DatasetsTable";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { ResetStateDialog } from "@/components/studio/ResetStateDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  deleteDataset,
  fetchDatasets,
  fetchTeamPresence,
  isAbortError,
  triggerScan,
} from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import { useRovonSettings } from "@/lib/settings";
import { recordRecentDataset } from "@/lib/workspacePreferences";
import type { DatasetSummary, ImportDatasetResult, PresenceParticipant } from "@/types/rovon";

export default function DatasetsPage() {
  const navigate = useNavigate();
  const { messages } = useLocale();
  const { settings } = useRovonSettings();
  const { authSession, authConfig, selectedTeamId, activeTeam, refreshTeams } = useAppSession();
  const supportsLocalScan = authConfig.supports_local_scan !== false;

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [presenceByDataset, setPresenceByDataset] = useState<Record<string, PresenceParticipant[]>>({});
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [deletingDatasetId, setDeletingDatasetId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>("");

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [sortCol, setSortCol] = useState<DatasetSortColumn>("name");
  const [sortDir, setSortDir] = useState<DatasetSortDirection>("asc");
  const [importModalOpen, setImportModalOpen] = useState<boolean>(false);
  const [resetTargetDataset, setResetTargetDataset] = useState<DatasetSummary | null>(null);
  const datasetsControllerRef = useRef<AbortController | null>(null);

  const canImport = activeTeam ? activeTeam.my_permissions.can_import : false;
  const canDelete = activeTeam ? activeTeam.my_permissions.can_delete_dataset : false;

  const loadDatasets = useCallback(async (teamId: string) => {
    datasetsControllerRef.current?.abort();
    if (!teamId) {
      datasetsControllerRef.current = null;
      setDatasets([]);
      setIsLoading(false);
      return;
    }
    const controller = new AbortController();
    datasetsControllerRef.current = controller;
    setIsLoading(true);
    setErrorMessage("");
    try {
      const list = await fetchDatasets(teamId, controller.signal);
      if (controller.signal.aborted) return;
      setDatasets(list);
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) return;
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      if (datasetsControllerRef.current === controller) {
        datasetsControllerRef.current = null;
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadDatasets(selectedTeamId);
    return () => {
      datasetsControllerRef.current?.abort();
    };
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
        if (cancelled) return;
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

  const handleSort = (column: DatasetSortColumn) => {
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
    if (!selectedTeamId || !canImport || isScanning) return;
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

  const h = messages.home;

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-neutral-200 bg-white px-6 py-5 sm:px-8 dark:border-neutral-800 dark:bg-neutral-950">
        <div className="min-w-0">
          <div className="flex items-baseline gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-neutral-950 dark:text-neutral-50">
              {h.title}
            </h1>
            <span className="font-mono text-sm font-medium text-neutral-500 tabular-nums dark:text-neutral-400">
              {formatMessage(h.datasetCount, { count: datasets.length })}
            </span>
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{h.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-60 sm:w-64">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-neutral-400 dark:text-neutral-500"
              strokeWidth={1.75}
            />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={h.searchPlaceholder}
              className="h-8 rounded border-neutral-300 bg-white pl-8 text-sm text-neutral-950 placeholder:text-neutral-400 focus-visible:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:border-blue-500"
            />
          </div>

          {canImport && supportsLocalScan && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isScanning || !selectedTeamId}
              onClick={() => void handleRescan()}
              className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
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
              className="h-8 gap-1.5 rounded bg-[#0a4c95] px-3.5 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              <FolderInput className="h-4 w-4" strokeWidth={1.75} />
              <span>{h.importButton}</span>
            </Button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div className="border-b border-rose-200 bg-rose-50 px-6 py-2.5 text-sm text-rose-700 sm:px-8 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          {errorMessage}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto overscroll-contain [scrollbar-gutter:stable]">
        <DatasetsTable
          datasets={datasets}
          filteredAndSorted={filteredAndSorted}
          presenceByDataset={presenceByDataset}
          showPresenceViewers={settings.showPresenceViewers}
          isLoading={isLoading}
          canImport={canImport}
          canDelete={canDelete}
          deletingDatasetId={deletingDatasetId}
          sortCol={sortCol}
          sortDir={sortDir}
          onSort={handleSort}
          onOpenImport={() => setImportModalOpen(true)}
          onOpenStudio={openDatasetStudio}
          onReset={(ds) => setResetTargetDataset(ds)}
          onDelete={(datasetId) => void handleDelete(datasetId)}
        />
      </div>

      <ImportDatasetModal
        open={importModalOpen}
        teamId={selectedTeamId || undefined}
        teamName={activeTeam?.name}
        onOpenChange={setImportModalOpen}
        onImported={(result) => void handleImported(result)}
      />

      {resetTargetDataset && (
        <ResetStateDialog
          open={Boolean(resetTargetDataset)}
          onOpenChange={(open) => {
            if (!open) setResetTargetDataset(null);
          }}
          mode="dataset"
          datasetId={resetTargetDataset.id}
          datasetName={resetTargetDataset.name || resetTargetDataset.id}
          activeCollaboratorCount={(presenceByDataset[resetTargetDataset.id] ?? []).filter(
            (p) => p.user_id !== authSession?.user.id,
          ).length}
          onDatasetResetComplete={() => {
            void Promise.all([loadDatasets(selectedTeamId), refreshTeams(selectedTeamId)]);
          }}
        />
      )}
    </div>
  );
}
