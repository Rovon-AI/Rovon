"use client";

import { AlertTriangle, ExternalLink } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/lib/i18n";
import type { AuthSession, TeamSummary } from "@/types/ticklab";

interface SettingsAccountSectionProps {
  authSession: AuthSession;
  teams: TeamSummary[];
}

export function SettingsAccountSection({ authSession, teams }: SettingsAccountSectionProps) {
  const { locale } = useLocale();
  const isJa = locale === "ja";

  const [newUsername, setNewUsername] = useState(authSession.user.username);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [usernameNotice, setUsernameNotice] = useState("");
  const [passwordNotice, setPasswordNotice] = useState("");
  const [deleteNotice, setDeleteNotice] = useState("");

  const ownedSharedTeams = teams.filter((team) => !team.is_personal && team.my_role === "owner");
  const isDevAccount = authSession.user.is_dev_account;

  const handleUsernameSubmit = (event: FormEvent) => {
    event.preventDefault();
    setUsernameNotice(
      isJa
        ? "ユーザー名変更のバックエンド API は次期フェーズで実装予定です。"
        : "Username change API will be implemented in the next phase.",
    );
  };

  const handlePasswordSubmit = (event: FormEvent) => {
    event.preventDefault();
    setPasswordNotice(
      isJa
        ? "パスワード変更のバックエンド API は次期フェーズで実装予定です。"
        : "Password update API will be implemented in the next phase.",
    );
  };

  return (
    <div className="space-y-8">
      {/* Change username */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-bold tracking-tight text-neutral-950">
              {isJa ? "ユーザー名の変更" : "Change username"}
            </h2>
            <UnimplementedBadge />
          </div>
          <p className="mt-1 text-sm text-neutral-600">
            {isJa
              ? "サインインおよびチームへのメンバー追加時に使われる識別子です（半角英数字 3〜32 文字）。"
              : "Used for signing in and adding you to teams (3–32 ASCII alphanumeric characters)."}
          </p>
        </div>

        <form onSubmit={handleUsernameSubmit} className="max-w-md space-y-3">
          <div className="space-y-1.5">
            <label
              htmlFor="settings-username"
              className="block text-sm font-semibold text-neutral-900"
            >
              {isJa ? "ユーザー名" : "Username"}
            </label>
            <Input
              id="settings-username"
              value={newUsername}
              disabled={isDevAccount}
              onChange={(event) => setNewUsername(event.target.value)}
              className="h-10 rounded border-neutral-300 bg-white font-mono text-sm text-neutral-950"
            />
          </div>

          {usernameNotice && (
            <div className="rounded border border-neutral-300 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-700">
              {usernameNotice}
            </div>
          )}

          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={isDevAccount || !newUsername.trim()}
            className="h-9 rounded border-neutral-300 bg-white px-4 text-sm font-semibold text-neutral-900 hover:bg-neutral-50"
          >
            {isJa ? "ユーザー名を変更" : "Change username"}
          </Button>
        </form>
      </section>

      {/* Change password */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-bold tracking-tight text-neutral-950">
              {isJa ? "パスワード変更" : "Change password"}
            </h2>
            <UnimplementedBadge />
          </div>
          <p className="mt-1 text-sm text-neutral-600">
            {isJa
              ? "パスワードは半角英数字のみ 5〜20 文字（記号不可）で設定します。"
              : "Passwords must be 5–20 ASCII alphanumeric characters (no symbols)."}
          </p>
        </div>

        {isDevAccount ? (
          <div className="max-w-md rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {isJa
              ? "開発モードアカウント（dev）ではパスワード認証を使用しないため、パスワード変更は無効です。"
              : "Password change is disabled for the local development account (dev)."}
          </div>
        ) : (
          <form onSubmit={handlePasswordSubmit} className="max-w-md space-y-3.5">
            <div className="space-y-1.5">
              <label
                htmlFor="settings-current-pw"
                className="block text-sm font-semibold text-neutral-900"
              >
                {isJa ? "現在のパスワード" : "Current password"}
              </label>
              <Input
                id="settings-current-pw"
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                className="h-10 rounded border-neutral-300 bg-white text-sm"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="settings-new-pw"
                className="block text-sm font-semibold text-neutral-900"
              >
                {isJa ? "新しいパスワード" : "New password"}
              </label>
              <Input
                id="settings-new-pw"
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                className="h-10 rounded border-neutral-300 bg-white text-sm"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="settings-confirm-pw"
                className="block text-sm font-semibold text-neutral-900"
              >
                {isJa ? "新しいパスワード（確認）" : "Confirm new password"}
              </label>
              <Input
                id="settings-confirm-pw"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                className="h-10 rounded border-neutral-300 bg-white text-sm"
              />
            </div>

            {passwordNotice && (
              <div className="rounded border border-neutral-300 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-700">
                {passwordNotice}
              </div>
            )}

            <Button
              type="submit"
              size="sm"
              className="h-9 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78]"
            >
              {isJa ? "パスワードを更新" : "Update password"}
            </Button>
          </form>
        )}
      </section>

      {/* Danger Zone: Delete account */}
      <section className="overflow-hidden rounded border border-rose-300 bg-white">
        <div className="border-b border-rose-200 bg-rose-50 px-5 py-3">
          <h2 className="text-xs font-bold tracking-wider text-rose-900 uppercase">Danger Zone</h2>
        </div>

        <div className="space-y-4 p-5">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold text-neutral-950">
                {isJa ? "アカウントの削除" : "Delete account"}
              </h3>
              <UnimplementedBadge />
            </div>
            <p className="mt-1 text-sm text-neutral-600">
              {isJa
                ? "アカウントと個人用ワークスペース（Personal）およびアクティブなセッションを完全に削除します。この操作は元に戻せません。"
                : "Permanently delete your account, Personal workspace, and active sessions. This action cannot be undone."}
            </p>
          </div>

          {ownedSharedTeams.length > 0 && (
            <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-950">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" strokeWidth={1.75} />
                <span>
                  {isJa
                    ? "削除前に、オーナーを務めている共有チームの権限移譲が必要です"
                    : "Transfer ownership of your shared teams before deleting your account"}
                </span>
              </div>
              <p className="text-xs text-amber-900">
                {isJa
                  ? "以下のチームの General タブ（Danger Zone）からオーナー権限を別メンバーへ移譲するか、空チームを削除してください。"
                  : "Open each team's General tab to transfer ownership to another member or delete the team if empty."}
              </p>
              <ul className="space-y-1.5 pt-1">
                {ownedSharedTeams.map((team) => (
                  <li
                    key={team.id}
                    className="flex items-center justify-between rounded border border-amber-200 bg-white px-3 py-2 text-sm"
                  >
                    <span className="font-semibold text-neutral-900">{team.name}</span>
                    <Link
                      href={`/teams/${encodeURIComponent(team.id)}`}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-[#0a4c95] hover:underline"
                    >
                      <span>{isJa ? "チーム設定を開く" : "Open team settings"}</span>
                      <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {deleteNotice && (
            <div className="rounded border border-neutral-300 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-700">
              {deleteNotice}
            </div>
          )}

          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={ownedSharedTeams.length > 0 || isDevAccount}
              onClick={() =>
                setDeleteNotice(
                  isJa
                    ? "アカウント削除のバックエンド API は次期フェーズで実装予定です。"
                    : "Account deletion backend API will be implemented in the next phase.",
                )
              }
              className="h-9 rounded border-rose-300 bg-white px-4 text-sm font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
            >
              {isJa ? "アカウントを削除" : "Delete your account"}
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
