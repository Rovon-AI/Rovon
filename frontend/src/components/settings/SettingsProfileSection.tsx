"use client";

import { Camera } from "lucide-react";
import { useState, type FormEvent } from "react";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/lib/i18n";
import type { AuthSession } from "@/types/ticklab";

interface SettingsProfileSectionProps {
  authSession: AuthSession;
}

export function SettingsProfileSection({ authSession }: SettingsProfileSectionProps) {
  const { locale } = useLocale();
  const isJa = locale === "ja";

  const [displayName, setDisplayName] = useState(authSession.user.display_name);
  const [email, setEmail] = useState("");
  const [notice, setNotice] = useState("");

  const initials = (authSession.user.display_name || authSession.user.username)
    .slice(0, 2)
    .toUpperCase();

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    setNotice(
      isJa
        ? "プロフィール更新（表示名・メールアドレス・アバター）のバックエンド API は次期フェーズで接続予定です。"
        : "Backend API for updating display name, email, and avatar will be wired in the next phase.",
    );
  };

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {isJa ? "公開プロフィール" : "Public profile"}
          </h2>
          <UnimplementedBadge />
        </div>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
          {isJa
            ? "チームメンバー一覧や編集履歴に表示されるプロフィール情報です。"
            : "Information shown across team rosters and curation activity."}
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_220px]"
      >
        <div className="space-y-5">
          <div className="space-y-1.5">
            <label
              htmlFor="settings-display-name"
              className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
            >
              {isJa ? "表示名" : "Display name"}
            </label>
            <Input
              id="settings-display-name"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              maxLength={64}
              className="h-10 max-w-md rounded border-neutral-300 bg-white text-sm text-neutral-950 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
            />
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {isJa
                ? "チーム内での表示に使用されます（最大 64 文字）。"
                : "Your name as displayed across teams (max 64 characters)."}
            </p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="settings-email"
              className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
            >
              {isJa ? "メールアドレス" : "Email"}
            </label>
            <Input
              id="settings-email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="you@example.com"
              className="h-10 max-w-md rounded border-neutral-300 bg-white text-sm text-neutral-950 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
            />
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {isJa
                ? "招待通知やエクスポート完了通知の受け取り用メールアドレス（任意）。"
                : "Optional contact address for future team invites and export notifications."}
            </p>
          </div>

          {notice && (
            <div className="max-w-md rounded border border-neutral-300 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
              {notice}
            </div>
          )}

          <div className="pt-1">
            <Button
              type="submit"
              size="sm"
              className="h-9 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isJa ? "プロフィールを更新" : "Update profile"}
            </Button>
          </div>
        </div>

        {/* Avatar column */}
        <div className="space-y-3">
          <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {isJa ? "プロフィール画像" : "Profile picture"}
          </div>
          <div className="flex flex-col items-start gap-3">
            <div className="flex h-28 w-28 items-center justify-center rounded border border-neutral-300 bg-neutral-100 font-mono text-2xl font-bold text-neutral-800 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100">
              {initials}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                setNotice(
                  isJa
                    ? "アバター画像のアップロード API は次期フェーズで実装予定です。"
                    : "Avatar upload API is planned for the next phase.",
                )
              }
              className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <Camera className="h-3.5 w-3.5 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
              <span>{isJa ? "画像を変更" : "Change avatar"}</span>
              <UnimplementedBadge compact />
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
