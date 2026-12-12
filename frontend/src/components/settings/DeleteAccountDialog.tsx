"use client";

import { AlertTriangle, Eye, EyeOff, Loader2, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ApiError, RequestTimeoutError } from "@/lib/api";
import { translateAuthApiError, useLocale } from "@/lib/i18n";

interface DeleteAccountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  username: string;
  personalDatasetCount: number;
  joinedSharedTeamCount: number;
  isDeleting: boolean;
  onConfirmDelete: (password: string) => Promise<void>;
}

export function DeleteAccountDialog({
  open,
  onOpenChange,
  username,
  personalDatasetCount,
  joinedSharedTeamCount,
  isDeleting,
  onConfirmDelete,
}: DeleteAccountDialogProps) {
  const { locale } = useLocale();
  const isJa = locale === "ja";

  const [step, setStep] = useState<1 | 2>(1);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    if (!open) {
      setStep(1);
      setPassword("");
      setShowPassword(false);
      setErrorMessage("");
    }
  }, [open]);

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (isDeleting) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const handleBackToStep1 = () => {
    if (isDeleting) {
      return;
    }
    setStep(1);
    setPassword("");
    setShowPassword(false);
    setErrorMessage("");
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!password.trim() || isDeleting) {
      return;
    }
    setErrorMessage("");
    try {
      await onConfirmDelete(password);
      onOpenChange(false);
    } catch (error) {
      if (error instanceof RequestTimeoutError) {
        setErrorMessage(
          isJa
            ? "削除リクエストがタイムアウトしました。時間をおいて再度お試しください。"
            : "Account deletion request timed out. Please try again.",
        );
      } else if (error instanceof ApiError) {
        setErrorMessage(translateAuthApiError(error.message, locale));
      } else if (error instanceof Error && error.message) {
        setErrorMessage(translateAuthApiError(error.message, locale));
      } else {
        setErrorMessage(
          isJa
            ? "アカウントの削除に失敗しました。通信状況を確認して再度お試しください。"
            : "Failed to delete account. Please check your connection and try again.",
        );
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        showCloseButton={!isDeleting}
        className="sm:max-w-md border-rose-200 dark:border-rose-900/80"
      >
        {step === 1 ? (
          <>
            <DialogHeader>
              <div className="flex items-center gap-2 text-rose-700 dark:text-rose-400">
                <AlertTriangle className="h-5 w-5 shrink-0" strokeWidth={1.75} />
                <DialogTitle className="text-base font-bold text-neutral-950 dark:text-neutral-50">
                  {isJa
                    ? "アカウントを削除しますか？（ステップ 1 / 2）"
                    : "Delete your account? (Step 1 of 2)"}
                </DialogTitle>
              </div>
              <DialogDescription className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "アカウント「@" + username + "」の削除を実行すると、以下のデータがデータベースから物理的に完全消去されます。この操作は取り消せません。"
                  : `Deleting account "@${username}" permanently erases the following data from the database. This action cannot be undone.`}
              </DialogDescription>
            </DialogHeader>

            <div className="rounded-md border border-rose-200 bg-rose-50/70 p-3.5 text-xs text-rose-950 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-200">
              <ul className="list-disc space-y-1.5 pl-4">
                <li>
                  {isJa
                    ? `アカウント情報（@${username}）は論理削除ではなく完全に消去され、復元できません。`
                    : `Your account (@${username}) is physically erased and cannot be recovered.`}
                </li>
                <li>
                  {isJa
                    ? "すべてのアクティブなログインセッションが即座に無効化されます。"
                    : "All active login sessions are invalidated immediately."}
                </li>
                <li>
                  {isJa
                    ? `個人用ワークスペース（Personal）および配下のデータセット ${personalDatasetCount} 件が完全に削除されます（リンク取込した元の実ディレクトリは保護されます）。`
                    : `Your Personal workspace and its ${personalDatasetCount} dataset(s) are permanently deleted (original directories for linked datasets are preserved).`}
                </li>
                {joinedSharedTeamCount > 0 && (
                  <li>
                    {isJa
                      ? `参加中の共有チーム ${joinedSharedTeamCount} 件から自動的に退出します（共有チームのデータセット自体は保持されます）。`
                      : `You will be removed from ${joinedSharedTeamCount} shared team(s) (shared team datasets remain intact).`}
                  </li>
                )}
              </ul>
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => handleDialogOpenChange(false)}
                className="h-9 rounded border-neutral-300 bg-white px-4 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
              >
                {isJa ? "キャンセル" : "Cancel"}
              </Button>
              <Button
                type="button"
                onClick={() => setStep(2)}
                className="h-9 rounded bg-rose-600 px-4 text-xs font-semibold text-white hover:bg-rose-700 dark:bg-rose-700 dark:hover:bg-rose-600"
              >
                {isJa ? "理解しました、次へ進む" : "I understand, continue"}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
            <DialogHeader>
              <div className="flex items-center gap-2 text-rose-700 dark:text-rose-400">
                <Trash2 className="h-5 w-5 shrink-0" strokeWidth={1.75} />
                <DialogTitle className="text-base font-bold text-neutral-950 dark:text-neutral-50">
                  {isJa
                    ? "最終確認：本当に削除しますか？（ステップ 2 / 2）"
                    : "Final confirmation: Delete account? (Step 2 of 2)"}
                </DialogTitle>
              </div>
              <DialogDescription className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? `本人確認のため、@${username} の現在のパスワードを入力してアカウントの完全削除を実行してください。`
                  : `Enter the current password for @${username} to confirm permanent account deletion.`}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-2">
              <label
                htmlFor="delete-account-password"
                className="block text-xs font-semibold text-neutral-900 dark:text-neutral-100"
              >
                {isJa ? "現在のパスワード" : "Current password"}
              </label>
              <div className="relative">
                <Input
                  id="delete-account-password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  disabled={isDeleting}
                  autoFocus
                  autoComplete="current-password"
                  placeholder={isJa ? "現在のパスワードを入力" : "Enter current password"}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    if (errorMessage) {
                      setErrorMessage("");
                    }
                  }}
                  className="h-10 rounded border-neutral-300 bg-white pr-10 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
                />
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={isDeleting}
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={
                    showPassword
                      ? isJa
                        ? "パスワードを隠す"
                        : "Hide password"
                      : isJa
                        ? "パスワードを表示"
                        : "Show password"
                  }
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-neutral-400 hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200"
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" strokeWidth={1.75} />
                  ) : (
                    <Eye className="h-4 w-4" strokeWidth={1.75} />
                  )}
                </button>
              </div>
            </div>

            {errorMessage && (
              <p
                role="alert"
                className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
              >
                {errorMessage}
              </p>
            )}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={isDeleting}
                onClick={handleBackToStep1}
                className="h-9 rounded border-neutral-300 bg-white px-3.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
              >
                {isJa ? "戻る" : "Back"}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={isDeleting}
                onClick={() => handleDialogOpenChange(false)}
                className="h-9 rounded border-neutral-300 bg-white px-3.5 text-xs font-medium text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
              >
                {isJa ? "キャンセル" : "Cancel"}
              </Button>
              <Button
                type="submit"
                disabled={isDeleting || !password.trim()}
                className="h-9 gap-1.5 rounded bg-rose-600 px-4 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50 dark:bg-rose-700 dark:hover:bg-rose-600"
              >
                {isDeleting && <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />}
                <span>
                  {isDeleting
                    ? isJa
                      ? "削除中..."
                      : "Deleting..."
                    : isJa
                      ? "アカウントを完全に削除する"
                      : "Permanently delete account"}
                </span>
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
