"use client";

import {
  ArrowRight,
  BookOpen,
  Camera,
  Database,
  EyeOff,
  FolderInput,
  Loader2,
  Settings,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { Button } from "@/components/ui/button";
import { fetchDatasets } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import {
  getRecentDatasetIdsForTeam,
  recordRecentDataset,
  useHomeTutorialVisibility,
} from "@/lib/workspacePreferences";
import type { DatasetSummary, ImportDatasetResult } from "@/types/ticklab";

const MAX_HOME_RECENT_DATASETS = 3;

export default function HomePage() {
  const router = useRouter();
  const { locale, messages } = useLocale();
  const { authSession, selectedTeamId, activeTeam, refreshTeams } = useAppSession();
  const { showTutorial, dismissForever, showAgain } = useHomeTutorialVisibility();

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [importModalOpen, setImportModalOpen] = useState<boolean>(false);
  const [recentIds, setRecentIds] = useState<string[]>([]);

  const canImport = activeTeam ? activeTeam.my_permissions.can_import : false;
  const userId = authSession?.user.id ?? "";

  const loadTeamDatasets = useCallback(async (teamId: string) => {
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
    void loadTeamDatasets(selectedTeamId);
  }, [loadTeamDatasets, selectedTeamId]);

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
      router.push(`/datasets/${encodeURIComponent(datasetId)}`);
    },
    [router, selectedTeamId, userId],
  );

  const handleImported = async (result: ImportDatasetResult) => {
    await Promise.all([loadTeamDatasets(selectedTeamId), refreshTeams(selectedTeamId)]);
    if (result.dataset_id) {
      openDataset(result.dataset_id, result.team_id ?? selectedTeamId);
    }
  };

  const teamHref = selectedTeamId ? `/teams/${encodeURIComponent(selectedTeamId)}` : "/teams";
  const isJa = locale === "ja";

  const tutorialSteps = isJa
    ? [
        {
          step: "01",
          title: "チームを選ぶ・作る",
          desc: "上部のチーム切替や Teams ページで、個人作業用（Personal）と共有ワークスペースを使い分けます。",
          actionLabel: "Teams を開く",
          onAction: () => router.push(teamHref),
        },
        {
          step: "02",
          title: "データセットを取り込む",
          desc: "LeRobot v3.0+ の ZIP アップロード、またはローカルフォルダのリンク／コピーで即座にインデックス化します。",
          actionLabel: "インポートを開く",
          onAction: canImport ? () => setImportModalOpen(true) : undefined,
        },
        {
          step: "03",
          title: "スタジオでキュレーション",
          desc: "マルチカメラ映像と波形を同期再生し、Trim・Split・Merge・Task 編集とクリーンな ZIP 出力を行います。",
          actionLabel: "データセット一覧へ",
          onAction: () => router.push("/datasets"),
        },
      ]
    : [
        {
          step: "01",
          title: "Select or create a team",
          desc: "Switch between your Personal workspace and shared team workspaces using the header selector or Teams page.",
          actionLabel: "Open Teams",
          onAction: () => router.push(teamHref),
        },
        {
          step: "02",
          title: "Import a dataset",
          desc: "Upload a LeRobot v3.0+ ZIP archive or link/copy a local directory directly into the active team.",
          actionLabel: "Open Import",
          onAction: canImport ? () => setImportModalOpen(true) : undefined,
        },
        {
          step: "03",
          title: "Curate in Studio",
          desc: "Inspect synchronized multi-camera video and telemetry, apply Trim/Split/Merge edits, and export clean ZIPs.",
          actionLabel: "Browse Datasets",
          onAction: () => router.push("/datasets"),
        },
      ];

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-9 px-6 py-7 sm:px-9 sm:py-8">
      {/* Bold high-contrast page header */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-neutral-200 pb-5 dark:border-neutral-800">
        <div>
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
              {isJa ? "ホーム" : "Home"}
            </h1>
            {activeTeam && (
              <span className="border-l border-neutral-300 pl-3 text-sm font-semibold text-[#0a4c95] dark:border-neutral-700 dark:text-blue-400">
                {activeTeam.name}
              </span>
            )}
          </div>
          <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-400">
            {isJa
              ? "直近で開いたチームのデータセットと主要ワークスペース機能へすぐアクセスできます。"
              : "Jump directly into recent datasets and workspace controls for the active team."}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          {!showTutorial && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={showAgain}
              className="h-9 gap-2 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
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
              className="h-9 gap-2 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              <FolderInput className="h-4 w-4" strokeWidth={1.75} />
              <span>{messages.home.importButton}</span>
            </Button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div className="rounded border border-rose-300 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          {errorMessage}
        </div>
      )}

      {/* Section 1: Recent datasets in active team (up to 3) */}
      <section className="space-y-3.5">
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-base font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
              {isJa ? "直近のデータセット" : "Recent Datasets"}
            </h2>
            <span className="font-mono text-xs font-medium text-neutral-500 tabular-nums dark:text-neutral-400">
              {activeTeam?.name} · {quickOpenDatasets.length}/
              {Math.min(datasets.length, MAX_HOME_RECENT_DATASETS)}
            </span>
          </div>

          <Link
            href="/datasets"
            className="inline-flex items-center gap-1 text-sm font-semibold text-[#0a4c95] transition-colors duration-100 hover:text-[#083c78] dark:text-blue-400 dark:hover:text-blue-300"
          >
            <span>{isJa ? "すべて表示" : "View all datasets"}</span>
            <ArrowRight className="h-4 w-4" strokeWidth={1.75} />
          </Link>
        </div>

        {isLoading ? (
          <div className="flex h-36 items-center justify-center gap-2 rounded border border-neutral-200 bg-neutral-50 text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
            <Loader2 className="h-4 w-4 animate-spin text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
            <span>Loading...</span>
          </div>
        ) : quickOpenDatasets.length === 0 ? (
          <div className="flex flex-col items-start justify-between gap-4 rounded border border-dashed border-neutral-300 bg-neutral-50 px-6 py-7 sm:flex-row sm:items-center dark:border-neutral-700 dark:bg-neutral-900">
            <div>
              <p className="text-base font-semibold text-neutral-950 dark:text-neutral-100">{messages.home.emptyTitle}</p>
              <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{messages.home.emptyDescription}</p>
            </div>
            {canImport && (
              <Button
                type="button"
                size="sm"
                onClick={() => setImportModalOpen(true)}
                className="h-9 shrink-0 gap-2 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                <FolderInput className="h-4 w-4" strokeWidth={1.75} />
                <span>{messages.home.importButton}</span>
              </Button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {quickOpenDatasets.map((ds) => {
              const displayName = ds.name || ds.id;
              const isVisited = recentIds.includes(ds.id);
              return (
                <button
                  key={ds.id}
                  type="button"
                  onClick={() => openDataset(ds.id, ds.team_id)}
                  className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-5 text-left transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70"
                >
                  <div className="w-full">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-semibold tracking-wide text-neutral-500 uppercase dark:text-neutral-400">
                        {ds.codebase_version}
                      </span>
                      {isVisited && (
                        <span className="rounded bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-[#0a4c95] dark:bg-blue-950/60 dark:text-blue-300">
                          {isJa ? "最近開いた" : "Recent"}
                        </span>
                      )}
                    </div>

                    <div className="mt-2.5 truncate text-[17px] font-bold tracking-tight text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
                      {displayName}
                    </div>
                    <div className="mt-1 truncate font-mono text-[13px] text-neutral-500 dark:text-neutral-400">
                      {ds.robot_type || (isJa ? "ロボット種別未設定" : "Unspecified robot")}
                    </div>
                  </div>

                  <div className="mt-5 flex w-full items-baseline justify-between border-t border-neutral-200 pt-3 font-mono text-sm tabular-nums dark:border-neutral-800">
                    <div className="flex items-baseline gap-3">
                      <span>
                        <strong className="font-bold text-neutral-950 dark:text-neutral-100">
                          {ds.active_episodes.toLocaleString()}
                        </strong>{" "}
                        <span className="text-xs text-neutral-500 dark:text-neutral-400">ep</span>
                      </span>
                      <span>
                        <strong className="font-semibold text-neutral-800 dark:text-neutral-200">{ds.fps}</strong>{" "}
                        <span className="text-xs text-neutral-500 dark:text-neutral-400">fps</span>
                      </span>
                    </div>
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-neutral-600 dark:text-neutral-400">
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

      {/* Section 2: Large-icon quick access without nested icon boxes */}
      <section className="space-y-3.5">
        <h2 className="text-base font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
          {isJa ? "クイックアクセス" : "Workspace Navigation"}
        </h2>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Link
            href="/datasets"
            className="group flex flex-col justify-between rounded border border-neutral-200 bg-white p-5 transition-colors duration-100 hover:border-[#0a4c95] hover:bg-neutral-50/70 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-blue-500 dark:hover:bg-neutral-800/70"
          >
            <div className="flex items-start justify-between gap-3">
              <Database
                className="h-7 w-7 text-[#0a4c95] transition-colors duration-100 dark:text-blue-400"
                strokeWidth={1.75}
              />
              <span className="font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                {datasets.length}
              </span>
            </div>
            <div className="mt-5">
              <div className="text-base font-bold text-neutral-950 group-hover:text-[#0a4c95] dark:text-neutral-50 dark:group-hover:text-blue-400">
                {messages.nav.datasets}
              </div>
              <p className="mt-1 text-sm leading-snug text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "検索・ソート可能な一覧からデータセットを管理"
                  : "Browse, search, and manage all team datasets"}
              </p>
            </div>
          </Link>

          <button
            type="button"
            disabled={!canImport || !selectedTeamId}
            onClick={() => setImportModalOpen(true)}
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
                {isJa
                  ? "ZIP またはローカルフォルダから取り込む"
                  : "Upload a ZIP archive or link a local directory"}
              </p>
            </div>
          </button>

          <Link
            href={teamHref}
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
                {isJa
                  ? "メンバー・個別権限・データセット一括整理"
                  : "Manage members, granular permissions, and team settings"}
              </p>
            </div>
          </Link>

          <Link
            href="/settings"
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
                {isJa
                  ? "プロフィール・再生設定・セッション・キャッシュ管理"
                  : "Profile, playback defaults, sessions, and storage settings"}
              </p>
            </div>
          </Link>
        </div>
      </section>

      {/* Section 3: Dismissible Tutorial */}
      {showTutorial && (
        <section className="overflow-hidden rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-neutral-200 bg-neutral-50 px-5 py-3.5 dark:border-neutral-800 dark:bg-neutral-900/80">
            <div className="flex items-center gap-2.5">
              <BookOpen className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
              <h2 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
                {isJa ? "はじめての TickLab ガイド" : "Getting Started"}
              </h2>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={dismissForever}
              className="h-8 gap-1.5 rounded px-2.5 text-sm font-medium text-neutral-600 hover:bg-neutral-200/60 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
            >
              <EyeOff className="h-4 w-4" strokeWidth={1.75} />
              <span>{isJa ? "二度と表示しない" : "Don't show again"}</span>
            </Button>
          </div>

          <div className="grid grid-cols-1 divide-y divide-neutral-200 md:grid-cols-3 md:divide-x md:divide-y-0 dark:divide-neutral-800">
            {tutorialSteps.map((item) => (
              <div key={item.step} className="flex flex-col justify-between p-5">
                <div>
                  <span className="font-mono text-xs font-bold tracking-wider text-[#0a4c95] tabular-nums dark:text-blue-400">
                    STEP {item.step}
                  </span>
                  <h3 className="mt-2 text-[15px] font-bold text-neutral-950 dark:text-neutral-100">{item.title}</h3>
                  <p className="mt-1.5 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">{item.desc}</p>
                </div>

                {item.onAction && (
                  <div className="mt-4">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={item.onAction}
                      className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-800 hover:border-neutral-400 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:border-neutral-600 dark:hover:bg-neutral-800"
                    >
                      <span>{item.actionLabel}</span>
                      <ArrowRight className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="border-t border-neutral-200 bg-neutral-50 px-5 py-2.5 text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-950/60 dark:text-neutral-400">
            {isJa
              ? "非表示にしても、右上のアカウントメニューまたはホーム画面右上の「チュートリアルを表示」からいつでも再表示できます。"
              : "You can reopen this guide anytime from the top-right account menu or the Home header."}
          </div>
        </section>
      )}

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
