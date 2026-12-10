"use client";

import { Activity, Search } from "lucide-react";
import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/lib/i18n";

export function TeamActivityTab() {
  const { locale } = useLocale();
  const [filterText, setFilterText] = useState("");
  const [actionFilter, setActionFilter] = useState("all");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3">
        <div className="flex items-center gap-2 text-xs text-zinc-600">
          <Badge
            variant="outline"
            className="rounded-md border-zinc-300 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700"
          >
            {locale === "ja" ? "監査ログ API 連携予定" : "Audit API Planned"}
          </Badge>
          <span>
            {locale === "ja"
              ? "メンバー変更・権限更新・データセット移動/削除の監査履歴 API は次期フェーズで接続されます。"
              : "Backend audit log persistence for membership, permission, and dataset mutations will be wired in the next phase."}
          </span>
        </div>
      </div>

      {/* Filter toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-64">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400"
            strokeWidth={1.75}
          />
          <Input
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
            placeholder={
              locale === "ja" ? "実行者・対象リソースで絞り込み..." : "Filter by actor or target..."
            }
            className="h-8 rounded-md border-zinc-200 bg-white pl-8 text-xs"
          />
        </div>

        <select
          aria-label={locale === "ja" ? "操作種別フィルタ" : "Action filter"}
          value={actionFilter}
          onChange={(event) => setActionFilter(event.target.value)}
          className="h-8 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 outline-none focus:border-blue-600"
        >
          <option value="all">{locale === "ja" ? "すべての操作" : "All actions"}</option>
          <option value="member">{locale === "ja" ? "メンバー・権限" : "Members & Roles"}</option>
          <option value="dataset">{locale === "ja" ? "データセット操作" : "Dataset Actions"}</option>
          <option value="team">{locale === "ja" ? "チーム設定" : "Team Settings"}</option>
        </select>
      </div>

      {/* Audit log table */}
      <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
        <table className="w-full border-collapse text-left text-[13px]">
          <thead className="border-b border-zinc-200 bg-zinc-50 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
            <tr>
              <th className="w-44 px-4 py-2.5">
                {locale === "ja" ? "日時" : "Timestamp"}
              </th>
              <th className="px-3 py-2.5">
                {locale === "ja" ? "実行者" : "Actor"}
              </th>
              <th className="px-3 py-2.5">
                {locale === "ja" ? "操作" : "Action"}
              </th>
              <th className="px-3 py-2.5">
                {locale === "ja" ? "対象" : "Target"}
              </th>
              <th className="px-4 py-2.5">
                {locale === "ja" ? "詳細" : "Details"}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colSpan={5} className="px-6 py-14 text-center">
                <div className="mx-auto flex max-w-sm flex-col items-center">
                  <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-200 bg-zinc-50">
                    <Activity className="h-4 w-4 text-zinc-400" strokeWidth={1.75} />
                  </div>
                  <p className="text-sm font-medium text-zinc-900">
                    {locale === "ja"
                      ? "記録された監査ログはありません"
                      : "No activity records yet"}
                  </p>
                  <p className="mt-1 font-mono text-xs text-zinc-500 tabular-nums">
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
