import { AlertCircle, Eye, EyeOff, Loader2, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { USERNAME_MAX_LENGTH } from "@/lib/authValidation";
import { formatMessage, useLocale } from "@/lib/i18n";

interface LoginFormProps {
  username: string;
  password: string;
  showPassword: boolean;
  minLen: number;
  maxLen: number;
  isBusy: boolean;
  isSubmitting: boolean;
  usernameError: string | null;
  passwordError: string | null;
  bannerError: string;
  onChangeUsername: (value: string) => void;
  onChangePassword: (value: string) => void;
  onToggleShowPassword: () => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}

export function LoginForm({
  username,
  password,
  showPassword,
  minLen,
  maxLen,
  isBusy,
  isSubmitting,
  usernameError,
  passwordError,
  bannerError,
  onChangeUsername,
  onChangePassword,
  onToggleShowPassword,
  onSubmit,
}: LoginFormProps) {
  const { messages } = useLocale();

  return (
    <form onSubmit={onSubmit} className="space-y-4" noValidate>
      <div className="space-y-1.5">
        <label
          htmlFor="rovon-login-username"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          {messages.auth.usernameLabel}
        </label>
        <Input
          id="rovon-login-username"
          type="text"
          autoComplete="username"
          maxLength={USERNAME_MAX_LENGTH}
          disabled={isBusy}
          value={username}
          onChange={(event) => onChangeUsername(event.target.value)}
          placeholder={messages.auth.usernamePlaceholder}
          aria-invalid={Boolean(usernameError)}
          className="h-9 border-slate-200 bg-slate-50 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
        />
        {usernameError && (
          <p className="text-xs text-rose-600 dark:text-rose-400">{usernameError}</p>
        )}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="rovon-login-password"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {messages.auth.passwordLabel}
          </label>
          <span className="text-xs text-slate-400 dark:text-neutral-500">
            {formatMessage(messages.auth.passwordHint, { min: minLen, max: maxLen })}
          </span>
        </div>
        <div className="relative">
          <Input
            id="rovon-login-password"
            type={showPassword ? "text" : "password"}
            autoComplete="current-password"
            disabled={isBusy}
            value={password}
            onChange={(event) => onChangePassword(event.target.value)}
            placeholder={formatMessage(messages.auth.passwordPlaceholder, {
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
            <span>{messages.auth.loginSubmitting}</span>
          </>
        ) : (
          <>
            <Lock className="h-3.5 w-3.5" />
            <span>{messages.auth.loginSubmit}</span>
          </>
        )}
      </Button>
    </form>
  );
}
