"use client";

import { Activity, Search } from "lucide-react";
import { useState } from "react";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/lib/i18n";

export function TeamActivityTab() {
  const { locale } = useLocale();
  const [filterText, setFilterText] = useState("");
  const [actionFilter, setActionFilter] = useState("all");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-neutral-200 bg-neutral-50 px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex items-center gap-2.5 text-sm text-neutral-700 dark:text-neutral-300">
          <UnimplementedBadge />
          <span>
            {locale === "ja"
              ? "メンバー変更・権限更新・データセット移動/削除の監査履歴 API は次期フェーズで接続されます。"
              : "Backend audit log persistence for membership, permission, and dataset mutations will be wired in the next phase."}
          </span>
        </div>
      </div>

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
            placeholder={
              locale === "ja" ? "実行者・対象リソースで絞り込み..." : "Filter by actor or target..."
            }
            className="h-9 rounded border-neutral-300 bg-white pl-9 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
          />
        </div>

        <select
          aria-label={locale === "ja" ? "操作種別フィルタ" : "Action filter"}
          value={actionFilter}
          onChange={(event) => setActionFilter(event.target.value)}
          className="h-9 rounded border border-neutral-300 bg-white px-3 text-sm font-medium text-neutral-800 outline-none focus:border-[#0a4c95] dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:focus:border-blue-500"
        >
          <option value="all">{locale === "ja" ? "すべての操作" : "All actions"}</option>
          <option value="member">{locale === "ja" ? "メンバー・権限" : "Members & Roles"}</option>
          <option value="dataset">{locale === "ja" ? "データセット操作" : "Dataset Actions"}</option>
          <option value="team">{locale === "ja" ? "チーム設定" : "Team Settings"}</option>
        </select>
      </div>

      {/* Audit log table */}
      <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
            <tr>
              <th className="w-48 px-5 py-3">
                {locale === "ja" ? "日時" : "Timestamp"}
              </th>
              <th className="px-4 py-3">
                {locale === "ja" ? "実行者" : "Actor"}
              </th>
              <th className="px-4 py-3">
                {locale === "ja" ? "操作" : "Action"}
              </th>
              <th className="px-4 py-3">
                {locale === "ja" ? "対象" : "Target"}
              </th>
              <th className="px-5 py-3">
                {locale === "ja" ? "詳細" : "Details"}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colSpan={5} className="px-6 py-14 text-center">
                <div className="mx-auto flex max-w-md flex-col items-center">
                  <Activity className="mb-3 h-6 w-6 text-neutral-400 dark:text-neutral-500" strokeWidth={1.75} />
                  <p className="text-base font-semibold text-neutral-950 dark:text-neutral-100">
                    {locale === "ja"
                      ? "記録された監査ログはありません"
                      : "No activity records yet"}
                  </p>
                  <p className="mt-1.5 font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                    {locale === "ja"
                      ? "YYYY-MM-DD HH:MM:SS 形式でチーム内の操作履歴がここに表示されます。"
                      : "Team audit events will appear here with monospace UTC/local timestamps."}
                  </p>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
