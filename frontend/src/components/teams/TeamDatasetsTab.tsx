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
        tone: "border-zinc-300 bg-zinc-100 text-zinc-600",
      };
    }
    if (ds.deleted_episodes > 0) {
      return {
        label: locale === "ja" ? "キュレーション中" : "In curation",
        tone: "border-blue-200 bg-blue-50 text-blue-700",
      };
    }
    return {
      label: locale === "ja" ? "未整理" : "Unreviewed",
      tone: "border-zinc-200 bg-zinc-50 text-zinc-600",
    };
  };

  return (
    <div className="space-y-4">
      {/* Bulk action toolbar */}
      {canBulkAct && datasets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50/80 px-4 py-3">
          <div className="flex items-center gap-2 text-xs text-zinc-600">
            <span className="font-mono font-semibold text-zinc-900 tabular-nums">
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
                className="ml-1 text-xs font-medium text-blue-600 hover:underline"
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
                  className="h-8 max-w-[180px] rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-800 outline-none focus:border-blue-600 disabled:opacity-50"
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
                  className="h-8 gap-1.5 rounded-md border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
                >
                  {isBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
                  ) : (
                    <ArrowRightLeft className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.75} />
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
                      className="h-8 gap-1.5 rounded-md border-rose-200 bg-white px-3 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                    />
                  }
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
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
        <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-zinc-200 bg-zinc-50/50 py-14 text-center">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 bg-white">
            <Database className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />
          </div>
          <p className="text-sm font-medium text-zinc-900">{t.noDatasets}</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
              <tr>
                {canBulkAct && (
                  <th className="w-10 px-4 py-2.5">
                    <Checkbox
                      checked={allSelected}
                      aria-label={locale === "ja" ? "すべて選択" : "Select all datasets"}
                      onCheckedChange={(checked) => toggleAll(Boolean(checked))}
                    />
                  </th>
                )}
                <th className="px-4 py-2.5">
                  {locale === "ja" ? "データセット名" : "Dataset"}
                </th>
                <th className="px-3 py-2.5 text-right">
                  {locale === "ja" ? "ディスク使用量" : "Disk Size"}
                </th>
                <th className="px-3 py-2.5">
                  {locale === "ja" ? "取り込み元" : "Source"}
                </th>
                <th className="px-3 py-2.5">
                  {locale === "ja" ? "レビュー状態" : "Review Status"}
                </th>
                <th className="px-3 py-2.5">
                  {locale === "ja" ? "作成者" : "Creator"}
                </th>
                <th className="px-4 py-2.5 text-right">
                  {locale === "ja" ? "操作" : "Actions"}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100">
              {datasets.map((ds) => {
                const displayName = ds.name || ds.id;
                const checked = selectedIds.includes(ds.id);
                const review = resolveReviewStatus(ds);

                return (
                  <tr
                    key={ds.id}
                    className={`transition-colors duration-100 ${
                      checked ? "bg-blue-50/40" : "hover:bg-zinc-50/70"
                    }`}
                  >
                    {canBulkAct && (
                      <td className="px-4 py-3">
                        <Checkbox
                          checked={checked}
                          aria-label={`Select ${displayName}`}
                          onCheckedChange={() => toggleOne(ds.id)}
                        />
                      </td>
                    )}

                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => router.push(`/datasets/${encodeURIComponent(ds.id)}`)}
                        className="text-left font-medium text-zinc-900 hover:text-blue-600"
                      >
                        {displayName}
                      </button>
                      <div className="mt-0.5 font-mono text-[11px] text-zinc-500 tabular-nums">
                        {ds.active_episodes.toLocaleString()} ep ·{" "}
                        {ds.total_frames.toLocaleString()} frames · {ds.fps} fps
                      </div>
                    </td>

                    <td className="px-3 py-3 text-right font-mono text-xs text-zinc-500 tabular-nums">
                      —
                    </td>

                    <td className="px-3 py-3">
                      <Badge
                        variant="outline"
                        className="rounded-md border-zinc-200 bg-zinc-50 px-2 py-0.5 font-mono text-[11px] font-normal text-zinc-600"
                      >
                        ZIP / Local
                      </Badge>
                    </td>

                    <td className="px-3 py-3">
                      <Badge
                        variant="outline"
                        className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${review.tone}`}
                      >
                        {review.label}
                      </Badge>
                    </td>

                    <td className="px-3 py-3 font-mono text-xs text-zinc-600">
                      {resolveCreator(ds.created_by)}
                    </td>

                    <td className="px-4 py-3 text-right">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => router.push(`/datasets/${encodeURIComponent(ds.id)}`)}
                        className="h-7 gap-1 rounded-md border-zinc-200 bg-white px-2.5 text-xs text-zinc-700 hover:bg-zinc-100"
                      >
                        <span>{messages.home.openStudio}</span>
                        <ExternalLink className="h-3 w-3 text-zinc-400" strokeWidth={1.75} />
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
