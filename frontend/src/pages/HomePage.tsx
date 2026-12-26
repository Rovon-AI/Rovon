import {
  ArrowRight,
  BookOpen,
  Camera,
  FolderInput,
  Loader2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { HomeRecentEditsList } from "@/components/home/HomeRecentEditsList";
import { HomeTutorialSection } from "@/components/home/HomeTutorialSection";
import { Button } from "@/components/ui/button";
import { IS_DEMO_MODE } from "@/demo/isDemoMode";
import { fetchDatasets, fetchTeamRecentEdits, isAbortError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import {
  getRecentDatasetIdsForTeam,
  recordRecentDataset,
  useHomeTutorialVisibility,
} from "@/lib/workspacePreferences";
import type {
  DatasetSummary,
  ImportDatasetResult,
  RecentEpisodeEditItem,
} from "@/types/rovon";

const MAX_HOME_RECENT_DATASETS = 3;
const MAX_HOME_RECENT_EDITS = 5;

export default function HomePage() {
  const navigate = useNavigate();
  const { messages } = useLocale();
  const { authSession, selectedTeamId, activeTeam, refreshTeams } = useAppSession();
  const { showTutorial, dismissForever, showAgain } = useHomeTutorialVisibility();

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [recentEdits, setRecentEdits] = useState<RecentEpisodeEditItem[]>([]);
  const [isLoadingEdits, setIsLoadingEdits] = useState<boolean>(false);
  const [recentEditsError, setRecentEditsError] = useState<string>("");
  const [importModalOpen, setImportModalOpen] = useState<boolean>(false);
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const datasetsControllerRef = useRef<AbortController | null>(null);
  const demoMode = IS_DEMO_MODE;

  const canImport = activeTeam ? activeTeam.my_permissions.can_import : false;
  const userId = authSession?.user.id ?? "";

  const loadTeamDatasets = useCallback(async (teamId: string) => {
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
    void loadTeamDatasets(selectedTeamId);
    return () => {
      datasetsControllerRef.current?.abort();
    };
  }, [loadTeamDatasets, selectedTeamId]);

  useEffect(() => {
    if (demoMode || !selectedTeamId) {
      setRecentEdits([]);
      setRecentEditsError("");
      setIsLoadingEdits(false);
      return;
    }
    const controller = new AbortController();
    setIsLoadingEdits(true);
    setRecentEditsError("");
    fetchTeamRecentEdits(selectedTeamId, MAX_HOME_RECENT_EDITS, controller.signal)
      .then((res) => {
        setRecentEdits(res.items);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbortError(err)) {
          return;
        }
        setRecentEdits([]);
        setRecentEditsError(messages.homePage.recentEditsError);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoadingEdits(false);
        }
      });
    return () => controller.abort();
  }, [demoMode, messages.homePage.recentEditsError, selectedTeamId]);

  useEffect(() => {
    if (!userId || !selectedTeamId) {
      setRecentIds([]);
      return;
    }
    setRecentIds(getRecentDatasetIdsForTeam(userId, selectedTeamId));
  }, [selectedTeamId, userId]);

  // Prioritize recently opened datasets in the current team, then fill up to 3 by latest updated_at.
  const quickOpenDatasets = useMemo(() => {
    if (datasets.length === 0) {
      return [];
    }
    const byId = new Map(datasets.map((ds) => [ds.id, ds]));
    const ordered: DatasetSummary[] = [];
    const seen = new Set<string>();

    for (const id of recentIds) {
      const ds = byId.get(id);
      if (ds && !seen.has(ds.id)) {
        ordered.push(ds);
        seen.add(ds.id);
        if (ordered.length >= MAX_HOME_RECENT_DATASETS) {
          return ordered;
        }
      }
    }

    const remaining = [...datasets]
      .filter((ds) => !seen.has(ds.id))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    for (const ds of remaining) {
      ordered.push(ds);
      if (ordered.length >= MAX_HOME_RECENT_DATASETS) {
        break;
      }
    }
    return ordered;
  }, [datasets, recentIds]);

  const openDataset = useCallback(
    (datasetId: string, teamId?: string) => {
      const tid = teamId || selectedTeamId;
      if (userId && tid && datasetId) {
        recordRecentDataset(userId, tid, datasetId);
      }
      navigate(`/datasets/${encodeURIComponent(datasetId)}`);
    },
    [navigate, selectedTeamId, userId],
  );

  const handleImported = async (result: ImportDatasetResult) => {
    await Promise.all([loadTeamDatasets(selectedTeamId), refreshTeams(selectedTeamId)]);
    if (result.dataset_id) {
      openDataset(result.dataset_id, result.team_id ?? selectedTeamId);
    }
  };

  const teamHref = selectedTeamId ? `/teams/${encodeURIComponent(selectedTeamId)}` : "/teams";
  const hp = messages.homePage;

  const tutorialSteps = [
    {
      step: "01",
      title: hp.tutorialStep1Title,
      desc: hp.tutorialStep1Desc,
      actionLabel: hp.tutorialStep1Action,
      onAction: () => navigate(teamHref),
    },
    {
      step: "02",
      title: hp.tutorialStep2Title,
      desc: hp.tutorialStep2Desc,
      actionLabel: hp.tutorialStep2Action,
      onAction: canImport ? () => setImportModalOpen(true) : undefined,
    },
    {
      step: "03",
      title: hp.tutorialStep3Title,
      desc: hp.tutorialStep3Desc,
      actionLabel: hp.tutorialStep3Action,
      onAction: () => navigate("/datasets"),
    },
  ];

  return (
    <div className="flex flex-col">
      {/* Full-width precision header band matching Datasets & Teams */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-neutral-200 bg-white px-6 py-5 sm:px-8 dark:border-neutral-800 dark:bg-neutral-950">
        <div>
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-neutral-950 dark:text-neutral-50">
              {hp.title}
            </h1>
            {activeTeam && (
              <span className="border-l border-neutral-300 pl-3 text-sm font-semibold text-[#0a4c95] dark:border-neutral-700 dark:text-blue-400">
                {activeTeam.name}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {hp.subtitle}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!showTutorial && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={showAgain}
              className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <BookOpen className="h-4 w-4 text-neutral-600 dark:text-neutral-400" strokeWidth={1.75} />
              <span>{messages.nav.showTutorial}</span>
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
              <span>{messages.home.importButton}</span>
            </Button>
          )}
        </div>
      </div>

      <div className="mx-auto flex w-full max-w-6xl flex-col gap-7 px-6 py-6 sm:px-8">
        {errorMessage && (
          <div className="rounded border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
            {errorMessage}
          </div>
        )}

        {/* Section 1: Recent datasets in active team (up to 3) */}
        <section className="space-y-3">
          <div className="flex items-baseline justify-between gap-2">
            <div className="flex items-baseline gap-2.5">
              <h2 className="text-base font-semibold tracking-tight text-neutral-950 dark:text-neutral-50">
                {hp.recentDatasetsHeading}
              </h2>
              <span className="text-xs font-medium text-neutral-500 tabular-nums dark:text-neutral-400">
                {quickOpenDatasets.length}/{Math.min(datasets.length, MAX_HOME_RECENT_DATASETS)}
              </span>
            </div>

            <Link
              to="/datasets"
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-sm font-semibold text-[#0a4c95] transition-colors duration-100 hover:text-[#083c78] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95]/30 dark:text-blue-400 dark:hover:text-blue-300 dark:focus-visible:ring-blue-500/30"
            >
              <span>{hp.viewAllDatasets}</span>
              <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
            </Link>
          </div>

          {isLoading ? (
            <div className="flex h-32 items-center justify-center gap-2 rounded border border-neutral-200 bg-neutral-50 text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
              <Loader2 className="h-4 w-4 animate-spin text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
              <span>Loading...</span>
            </div>
          ) : quickOpenDatasets.length === 0 ? (
            <div className="flex flex-col items-start justify-between gap-4 rounded border border-dashed border-neutral-300 bg-neutral-50 px-5 py-6 sm:flex-row sm:items-center dark:border-neutral-700 dark:bg-neutral-900">
              <div>
                <p className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">{messages.home.emptyTitle}</p>
                <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{messages.home.emptyDescription}</p>
              </div>
              {canImport && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setImportModalOpen(true)}
                  className="h-8 shrink-0 gap-1.5 rounded bg-[#0a4c95] px-3.5 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
                >
                  <FolderInput className="h-4 w-4" strokeWidth={1.75} />
                  <span>{messages.home.importButton}</span>
                </Button>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
              {quickOpenDatasets.map((ds) => {
                const displayName = ds.name || ds.id;
                const isVisited = recentIds.includes(ds.id);
                return (
                  <button
                    key={ds.id}
                    type="button"
                    onClick={() => openDataset(ds.id, ds.team_id)}
                    className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-4 text-left transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0a4c95]/30 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70 dark:focus-visible:ring-blue-500/30"
                  >
                    <div className="w-full">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                          {ds.codebase_version}
                        </span>
                        {isVisited && (
                          <span className="text-xs font-medium text-[#0a4c95] dark:text-blue-400">
                            {hp.recentBadge}
                          </span>
                        )}
                      </div>

                      <div className="mt-2.5 truncate text-base font-semibold tracking-tight text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
                        {displayName}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-neutral-500 dark:text-neutral-400">
                        {ds.robot_type || hp.unspecifiedRobot}
                      </div>
                    </div>

                    <div className="mt-5 flex w-full items-baseline justify-between border-t border-neutral-200 pt-2.5 text-xs tabular-nums dark:border-neutral-800">
                      <div className="flex items-baseline gap-3">
                        <span>
                          <strong className="font-semibold text-neutral-950 dark:text-neutral-100">
                            {ds.active_episodes.toLocaleString()}
                          </strong>{" "}
                          <span className="text-neutral-500 dark:text-neutral-400">ep</span>
                        </span>
                        <span>
                          <strong className="font-semibold text-neutral-800 dark:text-neutral-200">{ds.fps}</strong>{" "}
                          <span className="text-neutral-500 dark:text-neutral-400">fps</span>
                        </span>
                      </div>
                      <span className="inline-flex items-center gap-1 font-medium text-neutral-600 dark:text-neutral-400">
                        <Camera className="h-3.5 w-3.5 text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
                        <span>{ds.cameras.length}</span>
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {!demoMode && (
          <HomeRecentEditsList
            items={recentEdits}
            isLoading={isLoadingEdits}
            errorMessage={recentEditsError}
          />
        )}

        {showTutorial && (
          <HomeTutorialSection
            tutorialSteps={tutorialSteps}
            onDismissForever={dismissForever}
          />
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
