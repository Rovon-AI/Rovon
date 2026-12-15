import { useEffect, useState, type FormEvent } from "react";
import { useAppSession } from "@/components/AppSessionProvider";
import { AccountDangerZone } from "@/components/settings/AccountDangerZone";
import { AccountPasswordSection } from "@/components/settings/AccountPasswordSection";
import { ChangeUsernameDialog } from "@/components/settings/ChangeUsernameDialog";
import { DeleteAccountDialog } from "@/components/settings/DeleteAccountDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { changeUsername } from "@/lib/api";
import {
  getUsernameValidationMessage,
  validateUsername,
} from "@/lib/authValidation";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { AuthSession, TeamSummary } from "@/types/rovon";

interface SettingsAccountSectionProps {
  authSession: AuthSession;
  teams: TeamSummary[];
}

export function SettingsAccountSection({ authSession, teams }: SettingsAccountSectionProps) {
  const { locale, messages } = useLocale();
  const { authConfig, deleteAccount, isDeletingAccount, updateAuthSession } = useAppSession();
  const a = messages.settings.account;

  const [newUsername, setNewUsername] = useState(authSession.user.username);
  const [usernameError, setUsernameError] = useState("");
  const [usernameSuccess, setUsernameSuccess] = useState("");
  const [isUsernameDialogOpen, setIsUsernameDialogOpen] = useState(false);
  const [isChangingUsername, setIsChangingUsername] = useState(false);

  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);

  useEffect(() => {
    setNewUsername(authSession.user.username);
  }, [authSession.user.username]);

  const ownedSharedTeams = teams.filter((team) => !team.is_personal && team.my_role === "owner");
  const personalTeam = teams.find((team) => team.is_personal);
  const personalDatasetCount = personalTeam?.dataset_count ?? 0;
  const joinedSharedTeamCount = teams.filter((team) => !team.is_personal).length;
  const isDevAccount = authSession.user.is_dev_account;

  const trimmedUsername = newUsername.trim();

  const handleUsernameSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (isDevAccount || isChangingUsername) {
      return;
    }
    setUsernameError("");
    setUsernameSuccess("");

    const validation = validateUsername(
      trimmedUsername,
      authConfig.username_min_length,
      authConfig.username_max_length,
    );
    const validationMsg = getUsernameValidationMessage(validation, locale, {
      min: authConfig.username_min_length,
      max: authConfig.username_max_length,
    });
    if (validationMsg) {
      setUsernameError(validationMsg);
      return;
    }

    if (trimmedUsername === authSession.user.username) {
      setUsernameError(a.usernameUnchangedError);
      return;
    }

    setIsUsernameDialogOpen(true);
  };

  const handleConfirmUsernameChange = async (password: string) => {
    setIsChangingUsername(true);
    setUsernameError("");
    setUsernameSuccess("");
    try {
      const updated = await changeUsername({
        username: trimmedUsername,
        current_password: password,
      });
      updateAuthSession(updated);
      setNewUsername(updated.user.username);
      setUsernameSuccess(
        formatMessage(a.usernameChangedSuccess, { username: updated.user.username }),
      );
    } finally {
      setIsChangingUsername(false);
    }
  };

  return (
    <div className="space-y-8">
      {/* Change username */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {a.changeUsernameTitle}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {a.changeUsernameDesc}
          </p>
        </div>

        {isDevAccount ? (
          <div className="max-w-md rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
            {a.devUsernameDisabled}
          </div>
        ) : (
          <form onSubmit={handleUsernameSubmit} className="max-w-md space-y-3">
            <div className="space-y-1.5">
              <label
                htmlFor="settings-username"
                className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100"
              >
                {a.usernameLabel}
              </label>
              <Input
                id="settings-username"
                value={newUsername}
                disabled={isChangingUsername}
                onChange={(event) => {
                  setNewUsername(event.target.value);
                  if (usernameError) {
                    setUsernameError("");
                  }
                  if (usernameSuccess) {
                    setUsernameSuccess("");
                  }
                }}
                className="h-10 rounded border-neutral-300 bg-white font-mono text-sm text-neutral-950 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              />
            </div>

            {usernameError && (
              <div
                role="alert"
                className="rounded border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
              >
                {usernameError}
              </div>
            )}

            {usernameSuccess && (
              <div
                role="status"
                className="rounded border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-900 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-200"
              >
                {usernameSuccess}
              </div>
            )}

            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={isChangingUsername || !trimmedUsername}
              className="h-9 rounded border-neutral-300 bg-white px-4 text-sm font-semibold text-neutral-900 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:hover:bg-neutral-800"
            >
              {a.changeUsernameButton}
            </Button>
          </form>
        )}
      </section>

      <AccountPasswordSection
        isDevAccount={isDevAccount}
        authConfig={authConfig}
        onSessionUpdated={updateAuthSession}
      />

      <AccountDangerZone
        isDevAccount={isDevAccount}
        ownedSharedTeams={ownedSharedTeams}
        isDeletingAccount={isDeletingAccount}
        onOpenDeleteDialog={() => setIsDeleteDialogOpen(true)}
      />

      <ChangeUsernameDialog
        open={isUsernameDialogOpen}
        onOpenChange={setIsUsernameDialogOpen}
        currentUsername={authSession.user.username}
        nextUsername={trimmedUsername}
        isSubmitting={isChangingUsername}
        onConfirm={handleConfirmUsernameChange}
      />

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
