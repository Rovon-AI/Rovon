"use client";

import {
  ArrowRightLeft,
  Database,
  ExternalLink,
  Loader2,
  Trash2,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { useLocale } from "@/lib/i18n";
import type {
  DatasetSummary,
  TeamMemberSummary,
  TeamSummary,
} from "@/types/ticklab";

interface TeamDatasetsTabProps {
  team: TeamSummary;
  allTeams: TeamSummary[];
  members: TeamMemberSummary[];
  datasets: DatasetSummary[];
  isBusy: boolean;
  onBulkMove: (datasetIds: string[], targetTeamId: string) => Promise<void>;
  onBulkDelete: (datasetIds: string[]) => Promise<void>;
}

export function TeamDatasetsTab({
  team,
  allTeams,
  members,
  datasets,
  isBusy,
  onBulkMove,
  onBulkDelete,
}: TeamDatasetsTabProps) {
  const router = useRouter();
  const { locale, messages } = useLocale();
  const t = messages.team;

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [targetTeamId, setTargetTeamId] = useState<string>("");

  const canMove = team.my_permissions.can_move_dataset;
  const canDelete = team.my_permissions.can_delete_dataset;
  const canBulkAct = canMove || canDelete;

  const destinationTeams = useMemo(
    () =>
      allTeams.filter(
        (candidate) => candidate.id !== team.id && candidate.my_permissions.can_import,
      ),
    [allTeams, team.id],
  );

  useEffect(() => {
    setSelectedIds((prev) => prev.filter((id) => datasets.some((ds) => ds.id === id)));
  }, [datasets]);

  useEffect(() => {
    if (destinationTeams.length === 0) {
      setTargetTeamId("");
      return;
    }
    if (!destinationTeams.some((d) => d.id === targetTeamId)) {
      setTargetTeamId(destinationTeams[0].id);
    }
  }, [destinationTeams, targetTeamId]);

  const memberById = useMemo(() => {
    const map = new Map<string, TeamMemberSummary>();
    for (const member of members) {
      map.set(member.user_id, member);
    }
    return map;
  }, [members]);

  const allSelected = datasets.length > 0 && selectedIds.length === datasets.length;

  const toggleAll = (checked: boolean) => {
    setSelectedIds(checked ? datasets.map((ds) => ds.id) : []);
  };

  const toggleOne = (datasetId: string) => {
    setSelectedIds((prev) =>
      prev.includes(datasetId) ? prev.filter((id) => id !== datasetId) : [...prev, datasetId],
    );
  };

  const handleMove = async () => {
    if (selectedIds.length === 0 || !targetTeamId) {
      return;
    }
    await onBulkMove(selectedIds, targetTeamId);
    setSelectedIds([]);
  };

  const handleDelete = async () => {
    if (selectedIds.length === 0) {
      return;
    }
    await onBulkDelete(selectedIds);
    setSelectedIds([]);
  };

  const resolveCreator = (createdBy?: string | null): string => {
    if (!createdBy) {
      return "—";
    }
    const found = memberById.get(createdBy);
    if (found) {
      return `@${found.username}`;
    }
    return `${createdBy.slice(0, 8)}`;
  };

  const resolveReviewStatus = (ds: DatasetSummary): { label: string; tone: string } => {
    if (ds.active_episodes === 0 && ds.total_episodes > 0) {
      return {
        label: locale === "ja" ? "全削除済み" : "All deleted",
        tone: "border-zinc-300 bg-zinc-100 text-zinc-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-400",
      };
    }
    if (ds.deleted_episodes > 0) {
      return {
        label: locale === "ja" ? "キュレーション中" : "In curation",
        tone: "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800/80 dark:bg-blue-950/60 dark:text-blue-300",
      };
    }
    return {
      label: locale === "ja" ? "未整理" : "Unreviewed",
      tone: "border-zinc-200 bg-zinc-50 text-zinc-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-400",
    };
  };

  return (
    <div className="space-y-4">
      {/* Bulk action toolbar */}
      {canBulkAct && datasets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-neutral-200 bg-neutral-50 px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900">
          <div className="flex items-center gap-2 text-sm text-neutral-700 dark:text-neutral-300">
            <span className="font-mono font-bold text-neutral-950 tabular-nums dark:text-neutral-50">
              {selectedIds.length}
            </span>
            <span>
              {locale === "ja"
                ? `件を選択中（全 ${datasets.length} 件）`
                : `selected of ${datasets.length}`}
            </span>
            {selectedIds.length > 0 && (
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="ml-1 text-sm font-semibold text-[#0a4c95] hover:underline dark:text-blue-400"
              >
                {locale === "ja" ? "選択解除" : "Clear"}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canMove && destinationTeams.length > 0 && (
              <div className="flex items-center gap-1.5">
                <select
                  aria-label={t.moveDatasetLabel}
                  value={targetTeamId}
                  disabled={isBusy || selectedIds.length === 0}
                  onChange={(event) => setTargetTeamId(event.target.value)}
                  className="h-9 max-w-[200px] rounded border border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-900 outline-none focus:border-[#0a4c95] disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:focus:border-blue-500"
                >
                  {destinationTeams.map((dest) => (
                    <option key={dest.id} value={dest.id}>
                      {dest.name}
                    </option>
                  ))}
                </select>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isBusy || selectedIds.length === 0 || !targetTeamId}
                  onClick={() => void handleMove()}
                  className="h-9 gap-1.5 rounded border-neutral-300 bg-white px-3.5 text-sm font-medium text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
                >
                  {isBusy ? (
                    <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
                  ) : (
                    <ArrowRightLeft className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                  )}
                  <span>{locale === "ja" ? "一括移動" : "Move Selected"}</span>
                </Button>
              </div>
            )}

            {canDelete && (
              <AlertDialog>
                <AlertDialogTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isBusy || selectedIds.length === 0}
                      className="h-9 gap-1.5 rounded border-rose-300 bg-white px-3.5 text-sm font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:bg-neutral-950 dark:text-rose-400 dark:hover:bg-rose-950/60"
                    />
                  }
                >
                  <Trash2 className="h-4 w-4" strokeWidth={1.75} />
                  <span>{locale === "ja" ? "一括安全削除" : "Delete Selected"}</span>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      {locale === "ja"
                        ? `${selectedIds.length} 件のデータセットを削除しますか？`
                        : `Delete ${selectedIds.length} selected datasets?`}
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      {locale === "ja"
                        ? "選択したデータセットのインデックスと管理ファイルを削除します。ローカルリンク（シンボリックリンク）の場合はリンクのみ解除され、元のディレクトリは保護されます。"
                        : "Remove the selected datasets from this team. Local symlinked datasets are safely unlinked without deleting the original source folders."}
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>{t.cancel}</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => void handleDelete()}
                      className="bg-rose-600 text-white hover:bg-rose-700"
                    >
                      {t.deleteDatasetButton}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </div>
        </div>
      )}

      {/* Dataset table */}
      {datasets.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-zinc-200 bg-zinc-50/50 py-14 text-center dark:border-neutral-800 dark:bg-neutral-900/50">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
            <Database className="h-4 w-4 text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-zinc-900 dark:text-neutral-100">{t.noDatasets}</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              <tr>
                {canBulkAct && (
                  <th className="w-10 px-4 py-3">
                    <Checkbox
                      checked={allSelected}
                      aria-label={locale === "ja" ? "すべて選択" : "Select all datasets"}
                      onCheckedChange={(checked) => toggleAll(Boolean(checked))}
                    />
                  </th>
                )}
                <th className="px-4 py-3">
                  {locale === "ja" ? "データセット名" : "Dataset"}
                </th>
                <th className="px-3 py-3 text-right">
                  <span className="inline-flex items-center justify-end gap-1.5">
                    <span>{locale === "ja" ? "ディスク使用量" : "Disk Size"}</span>
                    <UnimplementedBadge compact className="normal-case tracking-normal" />
                  </span>
                </th>
                <th className="px-3 py-3">
                  <span className="inline-flex items-center gap-1.5">
                    <span>{locale === "ja" ? "取り込み元" : "Source"}</span>
                    <UnimplementedBadge compact className="normal-case tracking-normal" />
                  </span>
                </th>
                <th className="px-3 py-3">
                  {locale === "ja" ? "レビュー状態" : "Review Status"}
                </th>
                <th className="px-3 py-3">
                  {locale === "ja" ? "作成者" : "Creator"}
                </th>
                <th className="px-4 py-3 text-right">
                  {locale === "ja" ? "操作" : "Actions"}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {datasets.map((ds) => {
                const displayName = ds.name || ds.id;
                const checked = selectedIds.includes(ds.id);
                const review = resolveReviewStatus(ds);

                return (
                  <tr
                    key={ds.id}
                    className={`transition-colors duration-100 ${
                      checked
                        ? "bg-blue-50/40 dark:bg-blue-950/30"
                        : "hover:bg-neutral-50 dark:hover:bg-neutral-800/60"
                    }`}
                  >
                    {canBulkAct && (
                      <td className="px-4 py-3.5">
                        <Checkbox
                          checked={checked}
                          aria-label={`Select ${displayName}`}
                          onCheckedChange={() => toggleOne(ds.id)}
                        />
                      </td>
                    )}

                    <td className="px-4 py-3.5">
                      <button
                        type="button"
                        onClick={() => router.push(`/datasets/${encodeURIComponent(ds.id)}`)}
                        className="text-left text-[15px] font-semibold text-neutral-950 hover:text-[#0a4c95] dark:text-neutral-100 dark:hover:text-blue-400"
                      >
                        {displayName}
                      </button>
                      <div className="mt-0.5 font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                        {ds.active_episodes.toLocaleString()} ep ·{" "}
                        {ds.total_frames.toLocaleString()} frames · {ds.fps} fps
                      </div>
                    </td>

                    <td className="px-3 py-3.5 text-right font-mono text-[13px] text-neutral-500 tabular-nums dark:text-neutral-400">
                      —
                    </td>

                    <td className="px-3 py-3.5">
                      <Badge
                        variant="outline"
                        className="rounded border-neutral-300 bg-neutral-50 px-2 py-0.5 font-mono text-xs font-medium text-neutral-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
                      >
                        ZIP / Local
                      </Badge>
                    </td>

                    <td className="px-3 py-3.5">
                      <Badge
                        variant="outline"
                        className={`rounded px-2 py-0.5 text-xs font-semibold ${review.tone}`}
                      >
                        {review.label}
                      </Badge>
                    </td>

                    <td className="px-3 py-3.5 font-mono text-[13px] text-neutral-700 dark:text-neutral-300">
                      {resolveCreator(ds.created_by)}
                    </td>

                    <td className="px-4 py-3.5 text-right">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => router.push(`/datasets/${encodeURIComponent(ds.id)}`)}
                        className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
                      >
                        <span>{messages.home.openStudio}</span>
                        <ExternalLink className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
