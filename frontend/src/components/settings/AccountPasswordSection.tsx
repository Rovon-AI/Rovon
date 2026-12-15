import { Eye, EyeOff, Loader2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError, changePassword, RequestTimeoutError } from "@/lib/api";
import { getPasswordValidationMessage, validatePassword } from "@/lib/authValidation";
import { formatMessage, translateAuthApiError, useLocale } from "@/lib/i18n";
import type { AuthConfig, AuthSession } from "@/types/rovon";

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

interface AccountPasswordSectionProps {
  isDevAccount: boolean;
  authConfig: AuthConfig;
  onSessionUpdated: (session: AuthSession) => void;
}

export function AccountPasswordSection({
  isDevAccount,
  authConfig,
  onSessionUpdated,
}: AccountPasswordSectionProps) {
  const { locale, messages } = useLocale();
  const a = messages.settings.account;

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passwordSuccess, setPasswordSuccess] = useState("");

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
      onSessionUpdated(res.session);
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
  );
}
