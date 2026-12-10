"use client";

import {
  ArrowRight,
  BookOpen,
  Camera,
  Clock,
  Database,
  EyeOff,
  Film,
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
import { Badge } from "@/components/ui/badge";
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
          desc: "上部のチーム切替や Teams ページから、個人作業用（Personal）とチーム共有ワークスペースを使い分けます。",
          actionLabel: "Teams を開く",
          onAction: () => router.push(teamHref),
        },
        {
          step: "02",
          title: "データセットを取り込む",
          desc: "LeRobot v3.0+ 形式の ZIP アップロード、またはローカルフォルダのリンク／コピーで即座にインデックス化します。",
          actionLabel: "インポートを開く",
          onAction: canImport ? () => setImportModalOpen(true) : undefined,
        },
        {
          step: "03",
          title: "スタジオでキュレーション",
          desc: "マルチカメラ動画と波形を同期再生しながら、Trim・Split・Merge・Task 編集と ZIP エクスポートを行います。",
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
          desc: "Upload a LeRobot v3.0+ ZIP archive or link/copy a local folder directly into the selected team.",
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
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-7 px-6 py-6 sm:px-8 sm:py-7">
      {/* Compact greeting header */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-zinc-200 pb-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold tracking-tight text-zinc-900">
              {isJa ? "ホーム" : "Home"}
            </h1>
            {activeTeam && (
              <Badge
                variant="outline"
                className="rounded-md border-zinc-200 bg-zinc-50 px-2 py-0.5 text-xs font-medium text-zinc-700"
              >
                {activeTeam.name}
              </Badge>
            )}
          </div>
          <p className="mt-1 text-[13px] text-zinc-500">
            {isJa
              ? "直近で開いたチームのデータセットへすぐアクセスできます。"
              : "Jump straight into recent datasets for your active team workspace."}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!showTutorial && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={showAgain}
              className="h-8 gap-1.5 rounded-md border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50"
            >
              <BookOpen className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.75} />
              <span>{messages.nav.showTutorial}</span>
            </Button>
          )}
          {canImport && (
            <Button
              type="button"
              size="sm"
              disabled={!selectedTeamId}
              onClick={() => setImportModalOpen(true)}
              className="h-8 gap-1.5 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700"
            >
              <FolderInput className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>{messages.home.importButton}</span>
            </Button>
          )}
        </div>
      </div>

      {errorMessage && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
          {errorMessage}
        </div>
      )}

      {/* Section 1: Recent datasets in active team (up to 3) */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />
            <h2 className="text-sm font-semibold text-zinc-900">
              {isJa
                ? `直近のデータセット（${activeTeam?.name ?? "チーム"}）`
                : `Recent Datasets (${activeTeam?.name ?? "Team"})`}
            </h2>
            <span className="font-mono text-xs text-zinc-400 tabular-nums">
              {quickOpenDatasets.length}/{Math.min(datasets.length, MAX_HOME_RECENT_DATASETS)}
            </span>
          </div>

          <Link
            href="/datasets"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-blue-600 transition-colors duration-100 hover:bg-zinc-100"
          >
            <span>{isJa ? "すべて表示" : "View all"}</span>
            <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} />
          </Link>
        </div>

        {isLoading ? (
          <div className="flex h-32 items-center justify-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50/50 text-xs text-zinc-500">
            <Loader2 className="h-4 w-4 animate-spin text-zinc-400" strokeWidth={1.75} />
            <span>Loading...</span>
          </div>
        ) : quickOpenDatasets.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-zinc-200 bg-zinc-50/50 px-6 py-10 text-center">
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg border border-zinc-200 bg-white">
              <Database className="h-5 w-5 text-zinc-400" strokeWidth={1.75} />
            </div>
            <p className="text-sm font-medium text-zinc-900">{messages.home.emptyTitle}</p>
            <p className="mt-1 max-w-md text-xs text-zinc-500">{messages.home.emptyDescription}</p>
            {canImport && (
              <Button
                type="button"
                size="sm"
                onClick={() => setImportModalOpen(true)}
                className="mt-4 h-8 gap-1.5 rounded-md bg-blue-600 px-3.5 text-xs font-medium text-white hover:bg-blue-700"
              >
                <FolderInput className="h-3.5 w-3.5" strokeWidth={1.75} />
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
                  className="group flex flex-col justify-between rounded-lg border border-zinc-200 bg-white p-4 text-left transition-colors duration-100 hover:border-blue-600 hover:bg-zinc-50/50"
                >
                  <div className="w-full">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700 transition-colors duration-100 group-hover:border-blue-200 group-hover:bg-blue-50 group-hover:text-blue-600">
                        <Film className="h-5 w-5" strokeWidth={1.75} />
                      </div>
                      <div className="flex items-center gap-1.5">
                        {isVisited && (
                          <span className="rounded-sm border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                            {isJa ? "最近開いた" : "Recent"}
                          </span>
                        )}
                        <span className="rounded-sm border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                          {ds.codebase_version}
                        </span>
                      </div>
                    </div>

                    <div className="mt-3 truncate text-sm font-semibold text-zinc-900 group-hover:text-blue-600">
                      {displayName}
                    </div>
                    <div className="mt-0.5 truncate font-mono text-xs text-zinc-500">
                      {ds.robot_type || (isJa ? "ロボット種別未設定" : "Unspecified robot")}
                    </div>
                  </div>

                  <div className="mt-4 flex w-full items-center justify-between border-t border-zinc-100 pt-2.5 font-mono text-xs text-zinc-500 tabular-nums">
                    <span>
                      {ds.active_episodes.toLocaleString()} ep · {ds.fps} fps
                    </span>
                    <span className="inline-flex items-center gap-1 text-zinc-400">
                      <Camera className="h-3.5 w-3.5" strokeWidth={1.75} />
                      <span>{ds.cameras.length}</span>
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Quick Navigation with clear large icons */}
      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-zinc-900">
          {isJa ? "クイックアクセス" : "Quick Access"}
        </h2>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {/* Datasets tile */}
          <Link
            href="/datasets"
            className="group flex flex-col justify-between rounded-lg border border-zinc-200 bg-white p-5 transition-colors duration-100 hover:border-blue-600 hover:bg-zinc-50/50"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700 transition-colors duration-100 group-hover:border-blue-200 group-hover:bg-blue-50 group-hover:text-blue-600">
              <Database className="h-6 w-6" strokeWidth={1.75} />
            </div>
            <div className="mt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[15px] font-semibold text-zinc-900 group-hover:text-blue-600">
                  {messages.nav.datasets}
                </span>
                <span className="font-mono text-xs text-zinc-500 tabular-nums">
                  {datasets.length}
                </span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-zinc-500">
                {isJa
                  ? "検索・ソート可能な一覧からデータセットを管理"
                  : "Browse, search, and sort all datasets in this team"}
              </p>
            </div>
          </Link>

          {/* Import tile */}
          <button
            type="button"
            disabled={!canImport || !selectedTeamId}
            onClick={() => setImportModalOpen(true)}
            className="group flex flex-col justify-between rounded-lg border border-zinc-200 bg-white p-5 text-left transition-colors duration-100 hover:border-blue-600 hover:bg-zinc-50/50 disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:border-zinc-200 disabled:hover:bg-white"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700 transition-colors duration-100 group-hover:border-blue-200 group-hover:bg-blue-50 group-hover:text-blue-600">
              <FolderInput className="h-6 w-6" strokeWidth={1.75} />
            </div>
            <div className="mt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[15px] font-semibold text-zinc-900 group-hover:text-blue-600">
                  {messages.home.importButton}
                </span>
                {!canImport && (
                  <span className="rounded-sm border border-zinc-200 bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-500">
                    {messages.team.readOnlyBadge}
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-zinc-500">
                {isJa
                  ? "ZIP またはローカルフォルダからデータセットを追加"
                  : "Upload a ZIP archive or link a local dataset directory"}
              </p>
            </div>
          </button>

          {/* Teams tile */}
          <Link
            href={teamHref}
            className="group flex flex-col justify-between rounded-lg border border-zinc-200 bg-white p-5 transition-colors duration-100 hover:border-blue-600 hover:bg-zinc-50/50"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50 text-zinc-700 transition-colors duration-100 group-hover:border-blue-200 group-hover:bg-blue-50 group-hover:text-blue-600">
              <Users className="h-6 w-6" strokeWidth={1.75} />
            </div>
            <div className="mt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[15px] font-semibold text-zinc-900 group-hover:text-blue-600">
                  {messages.nav.team}
                </span>
                {activeTeam && (
                  <span className="font-mono text-xs text-zinc-500 tabular-nums">
                    {activeTeam.member_count} mem
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-zinc-500">
                {isJa
                  ? "メンバー権限・データセット一括整理・一般設定"
                  : "Manage members, permissions, bulk datasets, and team settings"}
              </p>
            </div>
          </Link>

          {/* Settings tile (planned) */}
          <div
            aria-disabled="true"
            className="flex flex-col justify-between rounded-lg border border-zinc-200 bg-zinc-50/70 p-5 text-zinc-400"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-zinc-200 bg-white text-zinc-400">
              <Settings className="h-6 w-6" strokeWidth={1.75} />
            </div>
            <div className="mt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[15px] font-semibold text-zinc-600">
                  {messages.nav.settings}
                </span>
                <span className="rounded-sm border border-zinc-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-zinc-500">
                  {messages.settingsPage.plannedBadge}
                </span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-zinc-500">
                {isJa
                  ? "再生設定・アカウント管理ページは次期アップデートで追加予定"
                  : "Playback preferences and account settings coming in a follow-up update"}
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Dismissible Tutorial (can be re-opened anytime from account menu or Home header) */}
      {showTutorial && (
        <section className="overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50/70">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-5 py-3.5">
            <div className="flex items-center gap-2">
              <BookOpen className="h-4 w-4 text-blue-600" strokeWidth={1.75} />
              <h2 className="text-sm font-semibold text-zinc-900">
                {isJa ? "はじめての TickLab ガイド" : "Getting Started with TickLab"}
              </h2>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={dismissForever}
              className="h-7 gap-1.5 rounded-md px-2.5 text-xs font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
            >
              <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>{isJa ? "二度と表示しない" : "Don't show again"}</span>
            </Button>
          </div>

          <div className="grid grid-cols-1 divide-y divide-zinc-200 md:grid-cols-3 md:divide-x md:divide-y-0">
            {tutorialSteps.map((item) => (
              <div key={item.step} className="flex flex-col justify-between p-5">
                <div>
                  <span className="font-mono text-xs font-semibold text-blue-600 tabular-nums">
                    STEP {item.step}
                  </span>
                  <h3 className="mt-1.5 text-[14px] font-semibold text-zinc-900">{item.title}</h3>
                  <p className="mt-1.5 text-xs leading-relaxed text-zinc-600">{item.desc}</p>
                </div>

                {item.onAction && (
                  <div className="mt-4">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={item.onAction}
                      className="h-7 gap-1 rounded-md border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                    >
                      <span>{item.actionLabel}</span>
                      <ArrowRight className="h-3 w-3 text-zinc-400" strokeWidth={1.75} />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="border-t border-zinc-200 bg-white/70 px-5 py-2 text-[11px] text-zinc-500">
            {isJa
              ? "※ 非表示にしても、右上のアカウントメニューまたはホーム画面右上の「チュートリアルを表示」からいつでも再表示できます。"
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
