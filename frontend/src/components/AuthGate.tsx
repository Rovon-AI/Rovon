import { AlertCircle, CheckCircle2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { DevModeCard } from "@/components/auth/DevModeCard";
import { LoginForm } from "@/components/auth/LoginForm";
import { RegisterForm } from "@/components/auth/RegisterForm";
import { LanguagePopover } from "@/components/LanguagePopover";
import { ThemeModeControl } from "@/components/ThemeModeControl";
import { Button } from "@/components/ui/button";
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
import { translateAuthApiError, useLocale } from "@/lib/i18n";
import type { AuthConfig, AuthSession } from "@/types/rovon";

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

export function AuthGate({
  config,
  noticeMessage = "",
  noticeTone = "warning",
  onRetryConnection,
  onAuthenticated,
}: AuthGateProps) {
  const { locale, messages } = useLocale();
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
    if (!errorState) return "";
    if (errorState.kind === "mismatch") return messages.validation.passwordMismatch;
    if (errorState.kind === "registration_disabled") return messages.auth.registrationDisabled;
    if (errorState.raw) return translateAuthApiError(errorState.raw, locale);
    if (errorState.fallback === "register") return messages.auth.registerFailedFallback;
    if (errorState.fallback === "dev") return messages.auth.devLoginFailedFallback;
    return messages.auth.loginFailedFallback;
  };

  const handleLoginSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoginTouched(true);
    setErrorState(null);
    if (!loginUsernameCheck.valid || !loginPasswordCheck.valid) return;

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
    if (!regUsernameCheck.valid || !regPasswordCheck.valid) return;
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
    if (!config.dev_mode_enabled || isBusy) return;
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

  const loginUsernameError =
    loginUsernameCheck.hasForbiddenChars || (loginTouched && !loginUsernameCheck.valid)
      ? getUsernameValidationMessage(loginUsernameCheck, locale, { min: userMinLen, max: userMaxLen })
      : null;
  const loginPasswordError =
    loginPasswordCheck.hasForbiddenChars || (loginTouched && !loginPasswordCheck.valid)
      ? getPasswordValidationMessage(loginPasswordCheck, locale, { min: minLen, max: maxLen })
      : null;
  const regUsernameError =
    regUsernameCheck.hasForbiddenChars || (regTouched && !regUsernameCheck.valid)
      ? getUsernameValidationMessage(regUsernameCheck, locale, { min: userMinLen, max: userMaxLen })
      : null;
  const regPasswordError =
    regPasswordCheck.hasForbiddenChars || (regTouched && !regPasswordCheck.valid)
      ? getPasswordValidationMessage(regPasswordCheck, locale, { min: minLen, max: maxLen })
      : null;

  const bannerError = resolveErrorBanner();

  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-zinc-50 px-4 py-8 text-zinc-900 dark:bg-neutral-950 dark:text-neutral-100">
      <div className="w-full max-w-md space-y-4">
        <div className="flex items-center justify-end gap-2">
          <ThemeModeControl compact />
          <LanguagePopover />
        </div>

        <div className="flex flex-col items-center text-center">
          <img
            src="/images/rovon-logo.png"
            alt="Rovon"
            className="mb-2.5 h-10 w-auto object-contain dark:invert dark:hue-rotate-180"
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
              {view === "login" ? messages.auth.loginTitle : messages.auth.registerTitle}
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500 dark:text-neutral-400">
              {view === "login" ? messages.auth.loginDescription : messages.auth.registerDescription}
            </p>
          </div>

          {view === "login" ? (
            <LoginForm
              username={loginUsername}
              password={loginPassword}
              showPassword={showLoginPassword}
              minLen={minLen}
              maxLen={maxLen}
              isBusy={isBusy}
              isSubmitting={isSubmitting}
              usernameError={loginUsernameError}
              passwordError={loginPasswordError}
              bannerError={bannerError}
              onChangeUsername={setLoginUsername}
              onChangePassword={setLoginPassword}
              onToggleShowPassword={() => setShowLoginPassword((prev) => !prev)}
              onSubmit={handleLoginSubmit}
            />
          ) : !config.registration_enabled ? (
            <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              {messages.auth.registrationDisabled}
            </div>
          ) : (
            <RegisterForm
              username={regUsername}
              password={regPassword}
              confirmPassword={regConfirmPassword}
              showPassword={showRegPassword}
              showConfirm={showRegConfirm}
              touched={regTouched}
              minLen={minLen}
              maxLen={maxLen}
              userMinLen={userMinLen}
              userMaxLen={userMaxLen}
              passwordCheck={regPasswordCheck}
              passwordsMatch={regPasswordsMatch}
              isBusy={isBusy}
              isSubmitting={isSubmitting}
              usernameError={regUsernameError}
              passwordError={regPasswordError}
              bannerError={bannerError}
              onChangeUsername={setRegUsername}
              onChangePassword={setRegPassword}
              onChangeConfirmPassword={setRegConfirmPassword}
              onToggleShowPassword={() => setShowRegPassword((prev) => !prev)}
              onToggleShowConfirm={() => setShowRegConfirm((prev) => !prev)}
              onSubmit={handleRegisterSubmit}
            />
          )}
        </div>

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
              <p className="text-slate-500 dark:text-neutral-500">
                {messages.auth.registrationDisabled}
              </p>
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
          <DevModeCard
            isBusy={isBusy}
            isDevLoggingIn={isDevLoggingIn}
            onDevLogin={() => void handleDevLogin()}
          />
        )}
      </div>
    </div>
  );
}
