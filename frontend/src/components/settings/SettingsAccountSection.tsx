"use client";

import { AlertTriangle, ExternalLink } from "lucide-react";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { DeleteAccountDialog } from "@/components/settings/DeleteAccountDialog";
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
  const { deleteAccount, isDeletingAccount } = useAppSession();
  const isJa = locale === "ja";

  const [newUsername, setNewUsername] = useState(authSession.user.username);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [usernameNotice, setUsernameNotice] = useState("");
  const [passwordNotice, setPasswordNotice] = useState("");
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);

  const ownedSharedTeams = teams.filter((team) => !team.is_personal && team.my_role === "owner");
  const personalTeam = teams.find((team) => team.is_personal);
  const personalDatasetCount = personalTeam?.dataset_count ?? 0;
  const joinedSharedTeamCount = teams.filter((team) => !team.is_personal).length;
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
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
              {isJa ? "ユーザー名の変更" : "Change username"}
            </h2>
            <UnimplementedBadge />
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {isJa
              ? "サインインおよびチームへのメンバー追加時に使われる識別子です（半角英数字 3〜32 文字）。"
              : "Used for signing in and adding you to teams (3–32 ASCII alphanumeric characters)."}
          </p>
        </div>

        <form onSubmit={handleUsernameSubmit} className="max-w-md space-y-3">
          <div className="space-y-1.5">
            <label
              htmlFor="settings-username"
              className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
            >
              {isJa ? "ユーザー名" : "Username"}
            </label>
            <Input
              id="settings-username"
              value={newUsername}
              disabled={isDevAccount}
              onChange={(event) => setNewUsername(event.target.value)}
              className="h-10 rounded border-neutral-300 bg-white font-mono text-sm text-neutral-950 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
            />
          </div>

          {usernameNotice && (
            <div className="rounded border border-neutral-300 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
              {usernameNotice}
            </div>
          )}

          <Button
            type="submit"
            variant="outline"
            size="sm"
            disabled={isDevAccount || !newUsername.trim()}
            className="h-9 rounded border-neutral-300 bg-white px-4 text-sm font-semibold text-neutral-900 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800"
          >
            {isJa ? "ユーザー名を変更" : "Change username"}
          </Button>
        </form>
      </section>

      {/* Change password */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
              {isJa ? "パスワード変更" : "Change password"}
            </h2>
            <UnimplementedBadge />
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {isJa
              ? "パスワードは半角英数字のみ 5〜20 文字（記号不可）で設定します。"
              : "Passwords must be 5–20 ASCII alphanumeric characters (no symbols)."}
          </p>
        </div>

        {isDevAccount ? (
          <div className="max-w-md rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
            {isJa
              ? "開発モードアカウント（dev）ではパスワード認証を使用しないため、パスワード変更は無効です。"
              : "Password change is disabled for the local development account (dev)."}
          </div>
        ) : (
          <form onSubmit={handlePasswordSubmit} className="max-w-md space-y-3.5">
            <div className="space-y-1.5">
              <label
                htmlFor="settings-current-pw"
                className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
              >
                {isJa ? "現在のパスワード" : "Current password"}
              </label>
              <Input
                id="settings-current-pw"
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                className="h-10 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="settings-new-pw"
                className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
              >
                {isJa ? "新しいパスワード" : "New password"}
              </label>
              <Input
                id="settings-new-pw"
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                autoComplete="new-password"
                className="h-10 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="settings-confirm-pw"
                className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
              >
                {isJa ? "新しいパスワード（確認）" : "Confirm new password"}
              </label>
              <Input
                id="settings-confirm-pw"
                type="password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                autoComplete="new-password"
                className="h-10 rounded border-neutral-300 bg-white text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              />
            </div>

            {passwordNotice && (
              <div className="rounded border border-neutral-300 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
                {passwordNotice}
              </div>
            )}

            <Button
              type="submit"
              size="sm"
              className="h-9 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isJa ? "パスワードを更新" : "Update password"}
            </Button>
          </form>
        )}
      </section>

      {/* Danger Zone: Delete account */}
      <section className="overflow-hidden rounded border border-rose-300 bg-white dark:border-rose-900/80 dark:bg-neutral-900">
        <div className="border-b border-rose-200 bg-rose-50 px-5 py-3 dark:border-rose-900/80 dark:bg-rose-950/50">
          <h2 className="text-xs font-bold tracking-wider text-rose-900 uppercase dark:text-rose-300">Danger Zone</h2>
        </div>

        <div className="space-y-4 p-5">
          <div>
            <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
              {isJa ? "アカウントの削除" : "Delete account"}
            </h3>
            <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
              {isJa
                ? "アカウントと個人用ワークスペース（Personal）およびアクティブなセッションを完全に削除します。この操作は元に戻せません。"
                : "Permanently delete your account, Personal workspace, and active sessions. This action cannot be undone."}
            </p>
          </div>

          {isDevAccount && (
            <div className="rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
              {isJa
                ? "開発モードアカウント（dev）は削除できません。"
                : "The local development account (dev) cannot be deleted."}
            </div>
          )}

          {ownedSharedTeams.length > 0 && (
            <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-4 dark:border-amber-800/80 dark:bg-amber-950/40">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-950 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" strokeWidth={1.75} />
                <span>
                  {isJa
                    ? "削除前に、オーナーを務めている共有チームの権限移譲が必要です"
                    : "Transfer ownership of your shared teams before deleting your account"}
                </span>
              </div>
              <p className="text-xs text-amber-900 dark:text-amber-300/90">
                {isJa
                  ? "以下のチームの General タブ（Danger Zone）からオーナー権限を別メンバーへ移譲するか、空チームを削除してください。"
                  : "Open each team's General tab to transfer ownership to another member or delete the team if empty."}
              </p>
              <ul className="space-y-1.5 pt-1">
                {ownedSharedTeams.map((team) => (
                  <li
                    key={team.id}
                    className="flex items-center justify-between rounded border border-amber-200 bg-white px-3 py-2 text-sm dark:border-amber-800/60 dark:bg-neutral-900"
                  >
                    <span className="font-semibold text-neutral-900 dark:text-neutral-100">{team.name}</span>
                    <Link
                      href={`/teams/${encodeURIComponent(team.id)}`}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-[#0a4c95] hover:underline dark:text-blue-400"
                    >
                      <span>{isJa ? "チーム設定を開く" : "Open team settings"}</span>
                      <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={ownedSharedTeams.length > 0 || isDevAccount || isDeletingAccount}
              onClick={() => setIsDeleteDialogOpen(true)}
              className="h-9 rounded border-rose-300 bg-white px-4 text-sm font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-800 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/60"
            >
              {isJa ? "アカウントを削除" : "Delete your account"}
            </Button>
          </div>
        </div>
      </section>

      <DeleteAccountDialog
        open={isDeleteDialogOpen}
        onOpenChange={setIsDeleteDialogOpen}
        username={authSession.user.username}
        personalDatasetCount={personalDatasetCount}
        joinedSharedTeamCount={joinedSharedTeamCount}
        isDeleting={isDeletingAccount}
        onConfirmDelete={async (password) => {
          await deleteAccount(password);
        }}
      />
    </div>
  );
}
