import { AlertTriangle, ExternalLink, Eye, EyeOff, Loader2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useAppSession } from "@/components/AppSessionProvider";
import { ChangeUsernameDialog } from "@/components/settings/ChangeUsernameDialog";
import { DeleteAccountDialog } from "@/components/settings/DeleteAccountDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError, changePassword, changeUsername, RequestTimeoutError } from "@/lib/api";
import {
  getPasswordValidationMessage,
  getUsernameValidationMessage,
  validatePassword,
  validateUsername,
} from "@/lib/authValidation";
import { formatMessage, translateAuthApiError, useLocale } from "@/lib/i18n";
import type { AuthSession, TeamSummary } from "@/types/rovon";

interface PasswordInputRowProps {
  id: string;
  label: string;
  value: string;
  autoComplete: string;
  disabled: boolean;
  showPassword: boolean;
  showAriaLabel: string;
  hideAriaLabel: string;
  onChange: (value: string) => void;
  onToggleVisibility: () => void;
}

function PasswordInputRow({
  id,
  label,
  value,
  autoComplete,
  disabled,
  showPassword,
  showAriaLabel,
  hideAriaLabel,
  onChange,
  onToggleVisibility,
}: PasswordInputRowProps) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-semibold text-neutral-900 dark:text-neutral-100">
        {label}
      </label>
      <div className="relative">
        <Input
          id={id}
          type={showPassword ? "text" : "password"}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          autoComplete={autoComplete}
          className="h-10 rounded border-neutral-300 bg-white pr-10 text-sm dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          onClick={onToggleVisibility}
          aria-label={showPassword ? hideAriaLabel : showAriaLabel}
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
  );
}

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

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passwordSuccess, setPasswordSuccess] = useState("");
  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false);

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

  const handlePasswordSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isDevAccount || isUpdatingPassword) {
      return;
    }
    setPasswordError("");
    setPasswordSuccess("");

    if (!currentPassword) {
      setPasswordError(a.passwordCurrentRequiredError);
      return;
    }

    const pwValidation = validatePassword(
      newPassword,
      authConfig.password_min_length,
      authConfig.password_max_length,
    );
    const pwMsg = getPasswordValidationMessage(pwValidation, locale, {
      min: authConfig.password_min_length,
      max: authConfig.password_max_length,
    });
    if (pwMsg) {
      setPasswordError(pwMsg);
      return;
    }

    if (newPassword === currentPassword) {
      setPasswordError(a.passwordSameAsCurrentError);
      return;
    }

    if (newPassword !== confirmPassword) {
      setPasswordError(a.passwordMismatchError);
      return;
    }

    setIsUpdatingPassword(true);
    try {
      const res = await changePassword({
        current_password: currentPassword,
        new_password: newPassword,
      });
      updateAuthSession(res.session);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setShowCurrentPassword(false);
      setShowNewPassword(false);
      setShowConfirmPassword(false);
      setPasswordSuccess(
        res.revoked_other_sessions > 0
          ? formatMessage(a.passwordChangedWithRevokeSuccess, {
              count: res.revoked_other_sessions,
            })
          : a.passwordChangedSuccess,
      );
    } catch (error) {
      if (error instanceof RequestTimeoutError) {
        setPasswordError(messages.status.authCheckTimeout);
      } else if (error instanceof ApiError || error instanceof Error) {
        setPasswordError(
          error.message
            ? translateAuthApiError(error.message, locale)
            : a.genericPasswordError,
        );
      } else {
        setPasswordError(a.genericPasswordError);
      }
    } finally {
      setIsUpdatingPassword(false);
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

      {/* Change password */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {a.changePasswordTitle}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {a.changePasswordDesc}
          </p>
        </div>

        {isDevAccount ? (
          <div className="max-w-md rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
            {a.devPasswordDisabled}
          </div>
        ) : (
          <form onSubmit={(event) => void handlePasswordSubmit(event)} className="max-w-md space-y-3.5">
            <PasswordInputRow
              id="settings-current-pw"
              label={a.currentPasswordLabel}
              value={currentPassword}
              autoComplete="current-password"
              disabled={isUpdatingPassword}
              showPassword={showCurrentPassword}
              showAriaLabel={a.showPasswordAria}
              hideAriaLabel={a.hidePasswordAria}
              onChange={(val) => {
                setCurrentPassword(val);
                if (passwordError) setPasswordError("");
                if (passwordSuccess) setPasswordSuccess("");
              }}
              onToggleVisibility={() => setShowCurrentPassword((prev) => !prev)}
            />

            <PasswordInputRow
              id="settings-new-pw"
              label={a.newPasswordLabel}
              value={newPassword}
              autoComplete="new-password"
              disabled={isUpdatingPassword}
              showPassword={showNewPassword}
              showAriaLabel={a.showPasswordAria}
              hideAriaLabel={a.hidePasswordAria}
              onChange={(val) => {
                setNewPassword(val);
                if (passwordError) setPasswordError("");
                if (passwordSuccess) setPasswordSuccess("");
              }}
              onToggleVisibility={() => setShowNewPassword((prev) => !prev)}
            />

            <PasswordInputRow
              id="settings-confirm-pw"
              label={a.confirmPasswordLabel}
              value={confirmPassword}
              autoComplete="new-password"
              disabled={isUpdatingPassword}
              showPassword={showConfirmPassword}
              showAriaLabel={a.showPasswordAria}
              hideAriaLabel={a.hidePasswordAria}
              onChange={(val) => {
                setConfirmPassword(val);
                if (passwordError) setPasswordError("");
                if (passwordSuccess) setPasswordSuccess("");
              }}
              onToggleVisibility={() => setShowConfirmPassword((prev) => !prev)}
            />

            <p className="text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
              {a.passwordRevokeHint}
            </p>

            {passwordError && (
              <div
                role="alert"
                className="rounded border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
              >
                {passwordError}
              </div>
            )}

            {passwordSuccess && (
              <div
                role="status"
                className="rounded border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-xs font-medium text-emerald-900 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-200"
              >
                {passwordSuccess}
              </div>
            )}

            <Button
              type="submit"
              size="sm"
              disabled={isUpdatingPassword}
              className="h-9 gap-1.5 rounded bg-[#0a4c95] px-4 text-sm font-medium text-white hover:bg-[#083c78] disabled:opacity-50 dark:bg-blue-600 dark:hover:bg-blue-500"
            >
              {isUpdatingPassword && <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />}
              <span>{isUpdatingPassword ? a.updatingPasswordButton : a.updatePasswordButton}</span>
            </Button>
          </form>
        )}
      </section>

      {/* Danger Zone: Delete account */}
      <section className="overflow-hidden rounded border border-rose-300 bg-white dark:border-rose-900/80 dark:bg-neutral-900">
        <div className="border-b border-rose-200 bg-rose-50 px-5 py-3 dark:border-rose-900/80 dark:bg-rose-950/50">
          <h2 className="text-xs font-bold tracking-wider text-rose-900 uppercase dark:text-rose-300">
            {a.dangerZoneTitle}
          </h2>
        </div>

        <div className="space-y-4 p-5">
          <div>
            <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-50">
              {a.deleteAccountTitle}
            </h3>
            <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
              {a.deleteAccountDesc}
            </p>
          </div>

          {isDevAccount && (
            <div className="rounded border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
              {a.devDeleteDisabled}
            </div>
          )}

          {ownedSharedTeams.length > 0 && (
            <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-4 dark:border-amber-800/80 dark:bg-amber-950/40">
              <div className="flex items-center gap-2 text-sm font-semibold text-amber-950 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" strokeWidth={1.75} />
                <span>{a.transferRequiredTitle}</span>
              </div>
              <p className="text-xs text-amber-900 dark:text-amber-300/90">
                {a.transferRequiredDesc}
              </p>
              <ul className="space-y-1.5 pt-1">
                {ownedSharedTeams.map((team) => (
                  <li
                    key={team.id}
                    className="flex items-center justify-between rounded border border-amber-200 bg-white px-3 py-2 text-sm dark:border-amber-800/60 dark:bg-neutral-900"
                  >
                    <span className="font-semibold text-neutral-900 dark:text-neutral-100">{team.name}</span>
                    <Link
                      to={`/teams/${encodeURIComponent(team.id)}`}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-[#0a4c95] hover:underline dark:text-blue-400"
                    >
                      <span>{a.openTeamSettings}</span>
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
              {a.deleteAccountButton}
            </Button>
          </div>
        </div>
      </section>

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
