import { AlertCircle, CheckCircle2, Circle, Eye, EyeOff, Loader2, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { USERNAME_MAX_LENGTH, type PasswordValidationResult } from "@/lib/authValidation";
import { formatMessage, useLocale } from "@/lib/i18n";

function RuleRow({ satisfied, label }: { satisfied: boolean; label: string }) {
  return (
    <div
      className={`flex items-center gap-1.5 text-xs ${
        satisfied
          ? "text-emerald-700 dark:text-emerald-400"
          : "text-slate-500 dark:text-neutral-400"
      }`}
    >
      {satisfied ? (
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
      ) : (
        <Circle className="h-3.5 w-3.5 shrink-0 text-slate-300 dark:text-neutral-600" />
      )}
      <span>{label}</span>
    </div>
  );
}

interface RegisterFormProps {
  username: string;
  password: string;
  confirmPassword: string;
  showPassword: boolean;
  showConfirm: boolean;
  touched: boolean;
  minLen: number;
  maxLen: number;
  userMinLen: number;
  userMaxLen: number;
  passwordCheck: PasswordValidationResult;
  passwordsMatch: boolean;
  isBusy: boolean;
  isSubmitting: boolean;
  usernameError: string | null;
  passwordError: string | null;
  bannerError: string;
  onChangeUsername: (value: string) => void;
  onChangePassword: (value: string) => void;
  onChangeConfirmPassword: (value: string) => void;
  onToggleShowPassword: () => void;
  onToggleShowConfirm: () => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}

export function RegisterForm({
  username,
  password,
  confirmPassword,
  showPassword,
  showConfirm,
  touched,
  minLen,
  maxLen,
  userMinLen,
  userMaxLen,
  passwordCheck,
  passwordsMatch,
  isBusy,
  isSubmitting,
  usernameError,
  passwordError,
  bannerError,
  onChangeUsername,
  onChangePassword,
  onChangeConfirmPassword,
  onToggleShowPassword,
  onToggleShowConfirm,
  onSubmit,
}: RegisterFormProps) {
  const { messages } = useLocale();

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <div className="space-y-1.5">
        <label
          htmlFor="rovon-reg-username"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          {messages.auth.usernameRegisterLabel}
        </label>
        <Input
          id="rovon-reg-username"
          type="text"
          autoComplete="username"
          maxLength={USERNAME_MAX_LENGTH}
          disabled={isBusy}
          value={username}
          onChange={(event) => onChangeUsername(event.target.value)}
          placeholder={formatMessage(messages.auth.usernameRegisterPlaceholder, {
            min: userMinLen,
            max: userMaxLen,
          })}
          aria-invalid={Boolean(usernameError)}
          className="h-9 border-slate-200 bg-slate-50 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
        />
        <p className="text-xs text-slate-400 dark:text-neutral-500">
          {formatMessage(messages.auth.usernameHint, { min: userMinLen, max: userMaxLen })}
        </p>
        {usernameError && (
          <p className="text-xs text-rose-600 dark:text-rose-400">{usernameError}</p>
        )}
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="rovon-reg-password"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          {messages.auth.passwordRegisterLabel}
        </label>
        <div className="relative">
          <Input
            id="rovon-reg-password"
            type={showPassword ? "text" : "password"}
            autoComplete="new-password"
            disabled={isBusy}
            value={password}
            onChange={(event) => onChangePassword(event.target.value)}
            placeholder={formatMessage(messages.auth.passwordRegisterPlaceholder, {
              min: minLen,
              max: maxLen,
            })}
            aria-invalid={Boolean(passwordError)}
            className="h-9 border-slate-200 bg-slate-50 pr-9 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
          />
          <button
            type="button"
            tabIndex={-1}
            onClick={onToggleShowPassword}
            aria-label={
              showPassword ? messages.auth.hidePasswordAria : messages.auth.showPasswordAria
            }
            className="absolute inset-y-0 right-0 flex items-center px-2.5 text-slate-400 hover:text-slate-600 dark:text-neutral-500 dark:hover:text-neutral-300"
          >
            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
        {passwordError && (
          <p className="text-xs text-rose-600 dark:text-rose-400">{passwordError}</p>
        )}
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="rovon-reg-confirm-password"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          {messages.auth.confirmPasswordLabel}
        </label>
        <div className="relative">
          <Input
            id="rovon-reg-confirm-password"
            type={showConfirm ? "text" : "password"}
            autoComplete="new-password"
            disabled={isBusy}
            value={confirmPassword}
            onChange={(event) => onChangeConfirmPassword(event.target.value)}
            placeholder={messages.auth.confirmPasswordPlaceholder}
            aria-invalid={touched && !passwordsMatch}
            className="h-9 border-slate-200 bg-slate-50 pr-9 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
          />
          <button
            type="button"
            tabIndex={-1}
            onClick={onToggleShowConfirm}
            aria-label={
              showConfirm
                ? messages.auth.hideConfirmPasswordAria
                : messages.auth.showConfirmPasswordAria
            }
            className="absolute inset-y-0 right-0 flex items-center px-2.5 text-slate-400 hover:text-slate-600 dark:text-neutral-500 dark:hover:text-neutral-300"
          >
            {showConfirm ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        </div>
      </div>

      <div className="space-y-1 rounded-md border border-slate-100 bg-slate-50 px-3 py-2.5 dark:border-neutral-800 dark:bg-neutral-950">
        <RuleRow
          satisfied={passwordCheck.validLength}
          label={formatMessage(messages.auth.ruleLength, { min: minLen, max: maxLen })}
        />
        <RuleRow
          satisfied={password.length > 0 && !passwordCheck.hasForbiddenChars}
          label={messages.auth.ruleAlphanumeric}
        />
        <RuleRow satisfied={passwordsMatch} label={messages.auth.ruleMatch} />
      </div>

      {bannerError && (
        <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{bannerError}</span>
        </div>
      )}

      <Button
        type="submit"
        disabled={isBusy}
        className="h-9 w-full bg-blue-600 text-xs font-medium text-white hover:bg-blue-700 dark:bg-blue-600 dark:hover:bg-blue-500"
      >
        {isSubmitting ? (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{messages.auth.registerSubmitting}</span>
          </>
        ) : (
          <>
            <UserPlus className="h-3.5 w-3.5" />
            <span>{messages.auth.registerSubmit}</span>
          </>
        )}
      </Button>
    </form>
  );
}
