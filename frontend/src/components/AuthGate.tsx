"use client";

import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  Terminal,
  UserPlus,
} from "lucide-react";
import { useState } from "react";
import { ThemeModeControl } from "@/components/ThemeModeControl";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { loginAccount, loginDevMode, registerAccount } from "@/lib/api";
import {
  getPasswordValidationMessage,
  getUsernameValidationMessage,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  validatePassword,
  validateUsername,
} from "@/lib/authValidation";
import {
  formatMessage,
  SUPPORTED_LOCALES,
  translateAuthApiError,
  useLocale,
  type Locale,
} from "@/lib/i18n";
import type { AuthConfig, AuthSession } from "@/types/ticklab";

type AuthView = "login" | "register";

type AuthErrorState =
  | { kind: "server"; raw: string; fallback: "login" | "register" | "dev" }
  | { kind: "mismatch" }
  | { kind: "registration_disabled" }
  | null;

interface AuthGateProps {
  config: AuthConfig;
  noticeMessage?: string;
  noticeTone?: "warning" | "success";
  onRetryConnection?: () => void;
  onAuthenticated: (session: AuthSession) => void;
}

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

export function AuthGate({
  config,
  noticeMessage = "",
  noticeTone = "warning",
  onRetryConnection,
  onAuthenticated,
}: AuthGateProps) {
  const { locale, setLocale, messages } = useLocale();
  const [view, setView] = useState<AuthView>("login");

  const [loginUsername, setLoginUsername] = useState<string>("");
  const [loginPassword, setLoginPassword] = useState<string>("");
  const [showLoginPassword, setShowLoginPassword] = useState<boolean>(false);
  const [loginTouched, setLoginTouched] = useState<boolean>(false);

  const [regUsername, setRegUsername] = useState<string>("");
  const [regPassword, setRegPassword] = useState<string>("");
  const [regConfirmPassword, setRegConfirmPassword] = useState<string>("");
  const [showRegPassword, setShowRegPassword] = useState<boolean>(false);
  const [showRegConfirm, setShowRegConfirm] = useState<boolean>(false);
  const [regTouched, setRegTouched] = useState<boolean>(false);

  const [errorState, setErrorState] = useState<AuthErrorState>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isDevLoggingIn, setIsDevLoggingIn] = useState<boolean>(false);

  const minLen = config.password_min_length ?? PASSWORD_MIN_LENGTH;
  const maxLen = config.password_max_length ?? PASSWORD_MAX_LENGTH;
  const userMinLen = config.username_min_length ?? USERNAME_MIN_LENGTH;
  const userMaxLen = config.username_max_length ?? USERNAME_MAX_LENGTH;

  const loginUsernameCheck = validateUsername(loginUsername, userMinLen, userMaxLen);
  const loginPasswordCheck = validatePassword(loginPassword, minLen, maxLen);

  const regUsernameCheck = validateUsername(regUsername, userMinLen, userMaxLen);
  const regPasswordCheck = validatePassword(regPassword, minLen, maxLen);
  const regPasswordsMatch = regPassword.length > 0 && regPassword === regConfirmPassword;

  const isBusy = isSubmitting || isDevLoggingIn;

  const switchView = (nextView: AuthView) => {
    setView(nextView);
    setErrorState(null);
    setLoginTouched(false);
    setRegTouched(false);
  };

  const resolveErrorBanner = (): string => {
    if (!errorState) {
      return "";
    }
    if (errorState.kind === "mismatch") {
      return messages.validation.passwordMismatch;
    }
    if (errorState.kind === "registration_disabled") {
      return messages.auth.registrationDisabled;
    }
    if (errorState.raw) {
      return translateAuthApiError(errorState.raw, locale);
    }
    if (errorState.fallback === "register") {
      return messages.auth.registerFailedFallback;
    }
    if (errorState.fallback === "dev") {
      return messages.auth.devLoginFailedFallback;
    }
    return messages.auth.loginFailedFallback;
  };

  const handleLoginSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoginTouched(true);
    setErrorState(null);

    if (!loginUsernameCheck.valid || !loginPasswordCheck.valid) {
      return;
    }

    setIsSubmitting(true);
    try {
      const session = await loginAccount(loginUsername, loginPassword);
      onAuthenticated(session);
    } catch (err) {
      setErrorState({
        kind: "server",
        raw: err instanceof Error ? err.message : "",
        fallback: "login",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRegisterSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setRegTouched(true);
    setErrorState(null);

    if (!config.registration_enabled) {
      setErrorState({ kind: "registration_disabled" });
      return;
    }
    if (!regUsernameCheck.valid || !regPasswordCheck.valid) {
      return;
    }
    if (!regPasswordsMatch) {
      setErrorState({ kind: "mismatch" });
      return;
    }

    setIsSubmitting(true);
    try {
      const session = await registerAccount(regUsername, regPassword);
      onAuthenticated(session);
    } catch (err) {
      setErrorState({
        kind: "server",
        raw: err instanceof Error ? err.message : "",
        fallback: "register",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDevLogin = async () => {
    if (!config.dev_mode_enabled || isBusy) {
      return;
    }
    setErrorState(null);
    setIsDevLoggingIn(true);
    try {
      const session = await loginDevMode();
      onAuthenticated(session);
    } catch (err) {
      setErrorState({
        kind: "server",
        raw: err instanceof Error ? err.message : "",
        fallback: "dev",
      });
    } finally {
      setIsDevLoggingIn(false);
    }
  };

  const showLoginUsernameError =
    loginUsernameCheck.hasForbiddenChars ||
    (loginTouched && !loginUsernameCheck.valid);
  const loginUsernameError = showLoginUsernameError
    ? getUsernameValidationMessage(loginUsernameCheck, locale, {
        min: userMinLen,
        max: userMaxLen,
      })
    : null;

  const showLoginPasswordError =
    loginPasswordCheck.hasForbiddenChars ||
    (loginTouched && !loginPasswordCheck.valid);
  const loginPasswordError = showLoginPasswordError
    ? getPasswordValidationMessage(loginPasswordCheck, locale, {
        min: minLen,
        max: maxLen,
      })
    : null;

  const showRegUsernameError =
    regUsernameCheck.hasForbiddenChars ||
    (regTouched && !regUsernameCheck.valid);
  const regUsernameError = showRegUsernameError
    ? getUsernameValidationMessage(regUsernameCheck, locale, {
        min: userMinLen,
        max: userMaxLen,
      })
    : null;

  const showRegPasswordError =
    regPasswordCheck.hasForbiddenChars ||
    (regTouched && !regPasswordCheck.valid);
  const regPasswordError = showRegPasswordError
    ? getPasswordValidationMessage(regPasswordCheck, locale, {
        min: minLen,
        max: maxLen,
      })
    : null;

  const bannerError = resolveErrorBanner();

  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-zinc-50 px-4 py-8 text-zinc-900 dark:bg-neutral-950 dark:text-neutral-100">
      <div className="w-full max-w-md space-y-4">
        <div className="flex items-center justify-end gap-2">
          <ThemeModeControl compact />
          <label className="inline-flex items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2 py-1 text-xs text-zinc-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-300">
            <Globe className="h-3.5 w-3.5 text-zinc-400 dark:text-neutral-500" strokeWidth={1.75} />
            <select
              aria-label={messages.auth.languageLabel}
              value={locale}
              onChange={(event) => setLocale(event.target.value as Locale)}
              className="cursor-pointer bg-transparent text-xs font-medium text-zinc-700 outline-none dark:bg-neutral-900 dark:text-neutral-200"
            >
              {SUPPORTED_LOCALES.map((item) => (
                <option key={item.code} value={item.code}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="flex flex-col items-center text-center">
          <img
            src="/images/ticklab-logo.png"
            alt="TickLab"
            className="mb-2 h-11 w-auto object-contain dark:invert dark:hue-rotate-180"
          />
          <p className="text-xs text-zinc-500 dark:text-neutral-400">{messages.auth.subtitle}</p>
        </div>

        {noticeMessage && (
          <div
            className={`flex items-start justify-between gap-2 rounded-lg border px-3 py-2.5 text-xs ${
              noticeTone === "success"
                ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-800/80 dark:bg-emerald-950/50 dark:text-emerald-200"
                : "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200"
            }`}
          >
            <div className="flex items-start gap-2">
              {noticeTone === "success" ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <span>{noticeMessage}</span>
            </div>
            {onRetryConnection && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isBusy}
                onClick={onRetryConnection}
                className="h-7 shrink-0 border-amber-300 bg-white px-2 text-xs text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-950/80"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{messages.auth.retryConnection}</span>
              </Button>
            )}
          </div>
        )}

        <div className="overflow-hidden rounded-lg border border-zinc-200 bg-white p-5 dark:border-neutral-800 dark:bg-neutral-900">
          <div className="mb-4 border-b border-zinc-100 pb-3 dark:border-neutral-800">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-neutral-50">
              {view === "login"
                ? messages.auth.loginTitle
                : messages.auth.registerTitle}
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-neutral-400">
              {view === "login"
                ? messages.auth.loginDescription
                : messages.auth.registerDescription}
            </p>
          </div>

          {view === "login" ? (
            <form onSubmit={handleLoginSubmit} className="space-y-4" noValidate>
              <div className="space-y-1.5">
                <label
                  htmlFor="ticklab-login-username"
                  className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                >
                  {messages.auth.usernameLabel}
                </label>
                <Input
                  id="ticklab-login-username"
                  type="text"
                  autoComplete="username"
                  maxLength={USERNAME_MAX_LENGTH}
                  disabled={isBusy}
                  value={loginUsername}
                  onChange={(event) => setLoginUsername(event.target.value)}
                  placeholder={messages.auth.usernamePlaceholder}
                  aria-invalid={Boolean(loginUsernameError)}
                  className="h-9 border-slate-200 bg-slate-50 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                />
                {loginUsernameError && (
                  <p className="text-xs text-rose-600 dark:text-rose-400">{loginUsernameError}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor="ticklab-login-password"
                    className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                  >
                    {messages.auth.passwordLabel}
                  </label>
                  <span className="text-xs text-slate-400 dark:text-neutral-500">
                    {formatMessage(messages.auth.passwordHint, {
                      min: minLen,
                      max: maxLen,
                    })}
                  </span>
                </div>
                <div className="relative">
                  <Input
                    id="ticklab-login-password"
                    type={showLoginPassword ? "text" : "password"}
                    autoComplete="current-password"
                    disabled={isBusy}
                    value={loginPassword}
                    onChange={(event) => setLoginPassword(event.target.value)}
                    placeholder={formatMessage(messages.auth.passwordPlaceholder, {
                      min: minLen,
                      max: maxLen,
                    })}
                    aria-invalid={Boolean(loginPasswordError)}
                    className="h-9 border-slate-200 bg-slate-50 pr-9 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowLoginPassword((prev) => !prev)}
                    aria-label={
                      showLoginPassword
                        ? messages.auth.hidePasswordAria
                        : messages.auth.showPasswordAria
                    }
                    className="absolute inset-y-0 right-0 flex items-center px-2.5 text-slate-400 hover:text-slate-600 dark:text-neutral-500 dark:hover:text-neutral-300"
                  >
                    {showLoginPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                {loginPasswordError && (
                  <p className="text-xs text-rose-600 dark:text-rose-400">{loginPasswordError}</p>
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
          ) : !config.registration_enabled ? (
            <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              {messages.auth.registrationDisabled}
            </div>
          ) : (
            <form onSubmit={handleRegisterSubmit} className="space-y-4" noValidate>
              <div className="space-y-1.5">
                <label
                  htmlFor="ticklab-reg-username"
                  className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                >
                  {messages.auth.usernameRegisterLabel}
                </label>
                <Input
                  id="ticklab-reg-username"
                  type="text"
                  autoComplete="username"
                  maxLength={USERNAME_MAX_LENGTH}
                  disabled={isBusy}
                  value={regUsername}
                  onChange={(event) => setRegUsername(event.target.value)}
                  placeholder={formatMessage(messages.auth.usernameRegisterPlaceholder, {
                    min: userMinLen,
                    max: userMaxLen,
                  })}
                  aria-invalid={Boolean(regUsernameError)}
                  className="h-9 border-slate-200 bg-slate-50 text-sm text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                />
                <p className="text-xs text-slate-400 dark:text-neutral-500">
                  {formatMessage(messages.auth.usernameHint, {
                    min: userMinLen,
                    max: userMaxLen,
                  })}
                </p>
                {regUsernameError && (
                  <p className="text-xs text-rose-600 dark:text-rose-400">{regUsernameError}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="ticklab-reg-password"
                  className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                >
                  {messages.auth.passwordRegisterLabel}
                </label>
                <div className="relative">
                  <Input
                    id="ticklab-reg-password"
                    type={showRegPassword ? "text" : "password"}
                    autoComplete="new-password"
                    disabled={isBusy}
                    value={regPassword}
                    onChange={(event) => setRegPassword(event.target.value)}
                    placeholder={formatMessage(
                      messages.auth.passwordRegisterPlaceholder,
                      { min: minLen, max: maxLen },
                    )}
                    aria-invalid={Boolean(regPasswordError)}
                    className="h-9 border-slate-200 bg-slate-50 pr-9 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowRegPassword((prev) => !prev)}
                    aria-label={
                      showRegPassword
                        ? messages.auth.hidePasswordAria
                        : messages.auth.showPasswordAria
                    }
                    className="absolute inset-y-0 right-0 flex items-center px-2.5 text-slate-400 hover:text-slate-600 dark:text-neutral-500 dark:hover:text-neutral-300"
                  >
                    {showRegPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                {regPasswordError && (
                  <p className="text-xs text-rose-600 dark:text-rose-400">{regPasswordError}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="ticklab-reg-confirm-password"
                  className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                >
                  {messages.auth.confirmPasswordLabel}
                </label>
                <div className="relative">
                  <Input
                    id="ticklab-reg-confirm-password"
                    type={showRegConfirm ? "text" : "password"}
                    autoComplete="new-password"
                    disabled={isBusy}
                    value={regConfirmPassword}
                    onChange={(event) => setRegConfirmPassword(event.target.value)}
                    placeholder={messages.auth.confirmPasswordPlaceholder}
                    aria-invalid={regTouched && !regPasswordsMatch}
                    className="h-9 border-slate-200 bg-slate-50 pr-9 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowRegConfirm((prev) => !prev)}
                    aria-label={
                      showRegConfirm
                        ? messages.auth.hideConfirmPasswordAria
                        : messages.auth.showConfirmPasswordAria
                    }
                    className="absolute inset-y-0 right-0 flex items-center px-2.5 text-slate-400 hover:text-slate-600 dark:text-neutral-500 dark:hover:text-neutral-300"
                  >
                    {showRegConfirm ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              <div className="space-y-1 rounded-md border border-slate-100 bg-slate-50 px-3 py-2.5 dark:border-neutral-800 dark:bg-neutral-950">
                <RuleRow
                  satisfied={regPasswordCheck.validLength}
                  label={formatMessage(messages.auth.ruleLength, {
                    min: minLen,
                    max: maxLen,
                  })}
                />
                <RuleRow
                  satisfied={
                    regPassword.length > 0 && !regPasswordCheck.hasForbiddenChars
                  }
                  label={messages.auth.ruleAlphanumeric}
                />
                <RuleRow
                  satisfied={regPasswordsMatch}
                  label={messages.auth.ruleMatch}
                />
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
          )}
        </div>

        {/* Navigation link below the card box */}
        <div className="text-center text-xs text-slate-600 dark:text-neutral-400">
          {view === "login" ? (
            config.registration_enabled ? (
              <p>
                <span>{messages.auth.noAccountPrompt} </span>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => switchView("register")}
                  className="cursor-pointer font-medium text-blue-600 underline-offset-2 hover:text-blue-700 hover:underline disabled:cursor-not-allowed disabled:opacity-50 dark:text-blue-400 dark:hover:text-blue-300"
                >
                  {messages.auth.goToRegisterLink}
                </button>
              </p>
            ) : (
              <p className="text-slate-500 dark:text-neutral-500">{messages.auth.registrationDisabled}</p>
            )
          ) : (
            <p>
              <span>{messages.auth.hasAccountPrompt} </span>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => switchView("login")}
                className="cursor-pointer font-medium text-blue-600 underline-offset-2 hover:text-blue-700 hover:underline disabled:cursor-not-allowed disabled:opacity-50 dark:text-blue-400 dark:hover:text-blue-300"
              >
                {messages.auth.goToLoginLink}
              </button>
            </p>
          )}
        </div>

        {config.dev_mode_enabled && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-4 dark:border-amber-800/80 dark:bg-amber-950/40">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-amber-700 dark:text-amber-400" />
                <span className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                  {messages.auth.devModeTitle}
                </span>
              </div>
              <Badge
                variant="outline"
                className="border-amber-300 bg-amber-100 text-xs font-semibold text-amber-800 dark:border-amber-700 dark:bg-amber-950/80 dark:text-amber-300"
              >
                {messages.auth.devModeBadge}
              </Badge>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-amber-800 dark:text-amber-300/90">
              {messages.auth.devModeDescription}
            </p>
            <Button
              type="button"
              variant="outline"
              disabled={isBusy}
              onClick={handleDevLogin}
              className="mt-3 h-8 w-full border-amber-300 bg-white text-xs font-medium text-amber-900 hover:bg-amber-100/70 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-950/80"
            >
              {isDevLoggingIn ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{messages.auth.devModeLoggingIn}</span>
                </>
              ) : (
                <span>{messages.auth.devModeButton}</span>
              )}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
