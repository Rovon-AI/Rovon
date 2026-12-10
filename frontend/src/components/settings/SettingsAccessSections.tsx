"use client";

import { HardDrive, LogOut, MonitorSmartphone, Trash2 } from "lucide-react";
import { useState } from "react";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import type { AuthSession } from "@/types/ticklab";

function formatDateTime(iso: string): string {
  if (!iso) {
    return "—";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

interface SettingsSessionsSectionProps {
  authSession: AuthSession;
  isLoggingOut: boolean;
  onLogout: () => Promise<void>;
}

export function SettingsSessionsSection({
  authSession,
  isLoggingOut,
  onLogout,
}: SettingsSessionsSectionProps) {
  const { locale } = useLocale();
  const isJa = locale === "ja";

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 pb-3">
        <h2 className="text-xl font-bold tracking-tight text-neutral-950">
          {isJa ? "アクティブなセッション" : "Active sessions"}
        </h2>
        <p className="mt-1 text-sm text-neutral-600">
          {isJa
            ? "このアカウントでサインインしている端末・セッションを確認し、必要に応じて強制ログアウトできます。"
            : "Review signed-in devices and revoke active sessions."}
        </p>
      </div>

      <div className="overflow-x-auto rounded border border-neutral-200 bg-white">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase">
            <tr>
              <th className="px-5 py-3">{isJa ? "端末 / 認証方式" : "Device / Mode"}</th>
              <th className="px-4 py-3">IP</th>
              <th className="px-4 py-3">{isJa ? "最終アクセス" : "Last active"}</th>
              <th className="px-4 py-3">{isJa ? "有効期限" : "Expires"}</th>
              <th className="px-5 py-3 text-right">{isJa ? "操作" : "Action"}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-200">
            <tr>
              <td className="px-5 py-3.5">
                <div className="flex items-center gap-2.5">
                  <MonitorSmartphone className="h-4 w-4 text-[#0a4c95]" strokeWidth={1.75} />
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-neutral-950">
                        {isJa ? "現在のブラウザ" : "Current browser"}
                      </span>
                      <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800 ring-1 ring-emerald-200">
                        Current
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-neutral-500">
                      auth_mode: {authSession.auth_mode}
                    </div>
                  </div>
                </div>
              </td>
              <td className="px-4 py-3.5 font-mono text-xs text-neutral-600 tabular-nums">—</td>
              <td className="px-4 py-3.5 font-mono text-xs text-neutral-700 tabular-nums">
                {formatDateTime(authSession.user.last_login_at ?? authSession.user.created_at)}
              </td>
              <td className="px-4 py-3.5 font-mono text-xs text-neutral-700 tabular-nums">
                {formatDateTime(authSession.expires_at)}
              </td>
              <td className="px-5 py-3.5 text-right">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isLoggingOut}
                  onClick={() => void onLogout()}
                  className="h-8 gap-1.5 rounded border-rose-300 bg-white px-3 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                >
                  <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{isJa ? "ログアウト" : "Sign out"}</span>
                </Button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded border border-neutral-200 bg-neutral-50 px-4 py-3 text-xs text-neutral-600">
        <UnimplementedBadge compact />
        <span>
          {isJa
            ? "他端末のセッション一覧表示および個別強制ログアウト（Revoke）API は次期フェーズで接続予定です。"
            : "Listing other active devices and remote session revocation APIs will be wired in the next phase."}
        </span>
      </div>
    </div>
  );
}

export function SettingsStorageSection() {
  const { locale } = useLocale();
  const isJa = locale === "ja";
  const [cacheNotice, setCacheNotice] = useState("");

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 pb-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950">
            {isJa ? "ストレージとキャッシュ" : "Storage & Cache"}
          </h2>
          <UnimplementedBadge />
        </div>
        <p className="mt-1 text-sm text-neutral-600">
          {isJa
            ? "データセット格納ボリュームの空き容量と、遅延生成されるプレビューキャッシュを管理します。"
            : "Inspect dataset storage capacity and manage lazily generated preview caches."}
        </p>
      </div>

      {/* Dataset volume summary */}
      <div className="rounded border border-neutral-200 bg-white p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <HardDrive className="mt-0.5 h-5 w-5 text-[#0a4c95]" strokeWidth={1.75} />
            <div>
              <h3 className="text-base font-bold text-neutral-950">
                {isJa ? "データセット格納ディレクトリ" : "Dataset Storage Volume"}
              </h3>
              <p className="mt-0.5 font-mono text-xs text-neutral-600">
                TICKLAB_DATASETS_DIR (data/datasets/&lt;team_id&gt;/&lt;dataset_id&gt;)
              </p>
            </div>
          </div>
          <UnimplementedBadge />
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 border-t border-neutral-200 pt-4 sm:grid-cols-3">
          <div>
            <div className="text-xs font-semibold text-neutral-500 uppercase">
              {isJa ? "空き容量" : "Free space"}
            </div>
            <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums">—</div>
          </div>
          <div>
            <div className="text-xs font-semibold text-neutral-500 uppercase">
              {isJa ? "WebP スプライトキャッシュ" : "WebP sprite cache"}
            </div>
            <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums">—</div>
          </div>
          <div>
            <div className="text-xs font-semibold text-neutral-500 uppercase">
              {isJa ? "TLB1 波形キャッシュ" : "TLB1 telemetry cache"}
            </div>
            <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums">—</div>
          </div>
        </div>
      </div>

      {/* Clear cache action */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded border border-neutral-200 bg-white p-5">
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-bold text-neutral-950">
            {isJa ? "プレビューキャッシュを削除" : "Clear preview cache"}
          </h3>
          <p className="mt-1 text-sm text-neutral-600">
            {isJa
              ? "WebP スプライトシートおよび TLB1 テレメトリブロックキャッシュを削除します（原盤データセットやキュレーション編集結果は一切削除されません）。"
              : "Remove generated WebP sprite sheets and TLB1 telemetry blocks under TICKLAB_CACHE_DIR. Source datasets and curation edits remain untouched."}
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            setCacheNotice(
              isJa
                ? "ディスク容量集計およびキャッシュ削除 API は次期フェーズで接続予定です。"
                : "Disk usage metrics and cache purge APIs will be wired in the next phase.",
            )
          }
          className="h-9 gap-1.5 rounded border-neutral-300 bg-white px-4 text-sm font-semibold text-neutral-900 hover:bg-neutral-50"
        >
          <Trash2 className="h-4 w-4 text-neutral-600" strokeWidth={1.75} />
          <span>Clear cache</span>
          <UnimplementedBadge compact />
        </Button>
      </div>

      {cacheNotice && (
        <div className="rounded border border-neutral-300 bg-neutral-50 px-4 py-3 text-xs text-neutral-700">
          {cacheNotice}
        </div>
      )}
    </div>
  );
}
