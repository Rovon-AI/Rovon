"use client";

import { useCallback, useSyncExternalStore } from "react";

export type Locale = "ja" | "en";

export const DEFAULT_LOCALE: Locale = "ja";

export const SUPPORTED_LOCALES: ReadonlyArray<{ code: Locale; label: string }> = [
  { code: "ja", label: "日本語" },
  { code: "en", label: "English" },
];

const LOCALE_STORAGE_KEY = "ticklab.locale.v1";

export interface AppMessages {
  auth: {
    subtitle: string;
    languageLabel: string;
    loginTitle: string;
    loginDescription: string;
    registerTitle: string;
    registerDescription: string;
    usernameLabel: string;
    usernameRegisterLabel: string;
    usernamePlaceholder: string;
    usernameRegisterPlaceholder: string;
    usernameHint: string;
    displayNameLabel: string;
    displayNamePlaceholder: string;
    passwordLabel: string;
    passwordRegisterLabel: string;
    passwordHint: string;
    passwordPlaceholder: string;
    passwordRegisterPlaceholder: string;
    confirmPasswordLabel: string;
    confirmPasswordPlaceholder: string;
    showPasswordAria: string;
    hidePasswordAria: string;
    showConfirmPasswordAria: string;
    hideConfirmPasswordAria: string;
    ruleLength: string;
    ruleAlphanumeric: string;
    ruleMatch: string;
    loginSubmit: string;
    loginSubmitting: string;
    registerSubmit: string;
    registerSubmitting: string;
    noAccountPrompt: string;
    goToRegisterLink: string;
    hasAccountPrompt: string;
    goToLoginLink: string;
    registrationDisabled: string;
    devModeTitle: string;
    devModeBadge: string;
    devModeDescription: string;
    devModeButton: string;
    devModeLoggingIn: string;
    retryConnection: string;
    loginFailedFallback: string;
    registerFailedFallback: string;
    devLoginFailedFallback: string;
  };
  validation: {
    usernameRequired: string;
    usernameForbiddenChars: string;
    usernameInvalidLength: string;
    passwordRequired: string;
    passwordForbiddenChars: string;
    passwordInvalidLength: string;
    passwordMismatch: string;
  };
  account: {
    menuTitle: string;
    devModeBadge: string;
    languageLabel: string;
    logout: string;
    loggingOut: string;
    logoutFailed: string;
    logoutFailedFallback: string;
  };
  status: {
    checkingAuth: string;
    sessionExpired: string;
    authCheckTimeout: string;
    connectionFailed: string;
  };
  apiErrors: {
    invalidCredentials: string;
    usernameTaken: string;
    reservedUsername: string;
    registrationDisabled: string;
    devModeDisabled: string;
    devAccountUnavailable: string;
    rateLimited: string;
    crossSiteBlocked: string;
    originNotAllowed: string;
    authRequired: string;
    passwordFormatInvalid: string;
    usernameFormatInvalid: string;
    displayNameTooLong: string;
    displayNameControlChars: string;
  };
}

const MESSAGES: Record<Locale, AppMessages> = {
  ja: {
    auth: {
      subtitle: "Robotics Dataset Inspection & Curation Platform",
      languageLabel: "言語 / Language",
      loginTitle: "ログイン",
      loginDescription: "アカウント情報を入力してサインインしてください。",
      registerTitle: "アカウント作成",
      registerDescription: "新しい TickLab アカウントを作成します。",
      usernameLabel: "名前（ユーザー名）",
      usernameRegisterLabel: "名前（ユーザー名）",
      usernamePlaceholder: "例: alice01（半角英数字のみ）",
      usernameRegisterPlaceholder: "例: alice01（半角英数字 {min}〜{max}文字）",
      usernameHint: "半角英数字 {min}〜{max}文字・記号不可",
      displayNameLabel: "表示名（任意）",
      displayNamePlaceholder: "未入力の場合はユーザー名が使用されます",
      passwordLabel: "パスワード",
      passwordRegisterLabel: "パスワード（必須）",
      passwordHint: "半角英数字 {min}〜{max}文字・記号不可",
      passwordPlaceholder: "半角英数字のみ ({min}〜{max}文字)",
      passwordRegisterPlaceholder: "半角英数字 {min}〜{max}文字（記号不可）",
      confirmPasswordLabel: "パスワード（確認）",
      confirmPasswordPlaceholder: "同じパスワードを再入力",
      showPasswordAria: "パスワードを表示",
      hidePasswordAria: "パスワードを隠す",
      showConfirmPasswordAria: "確認用パスワードを表示",
      hideConfirmPasswordAria: "確認用パスワードを隠す",
      ruleLength: "文字数が {min}〜{max} 文字以内",
      ruleAlphanumeric: "半角英数字のみ（記号・スペース・全角不可）",
      ruleMatch: "確認用パスワードと一致",
      loginSubmit: "ログイン",
      loginSubmitting: "ログイン中...",
      registerSubmit: "アカウントを作成",
      registerSubmitting: "アカウント作成中...",
      noAccountPrompt: "アカウントをお持ちでないですか？",
      goToRegisterLink: "アカウント作成はこちら",
      hasAccountPrompt: "すでにアカウントをお持ちですか？",
      goToLoginLink: "ログインはこちら",
      registrationDisabled:
        "現在、新規アカウント登録はサーバー設定（TICKLAB_ALLOW_REGISTRATION）により無効化されています。",
      devModeTitle: "開発用モード",
      devModeBadge: "DEV ONLY",
      devModeDescription:
        "ローカル開発・動作確認専用です（TICKLAB_DEV_AUTH_MODE=true）。共有環境や本番運用では無効化してください。",
      devModeButton: "開発モードでログイン",
      devModeLoggingIn: "開発モードでログイン中...",
      retryConnection: "再試行",
      loginFailedFallback: "ログインに失敗しました。",
      registerFailedFallback: "アカウント作成に失敗しました。",
      devLoginFailedFallback: "開発モードでのログインに失敗しました。",
    },
    validation: {
      usernameRequired: "名前は半角英数字{min}〜{max}文字で入力してください。",
      usernameForbiddenChars:
        "名前に記号・スペース・全角文字は使用できません（半角英数字 A-Z, a-z, 0-9 のみ）。",
      usernameInvalidLength:
        "名前は{min}〜{max}文字で入力してください（現在 {length} 文字）。",
      passwordRequired: "パスワードは半角英数字{min}〜{max}文字で入力してください。",
      passwordForbiddenChars:
        "記号・スペース・全角文字は使用できません（半角英数字 A-Z, a-z, 0-9 のみ）。",
      passwordInvalidLength:
        "パスワードは{min}〜{max}文字で入力してください（現在 {length} 文字）。",
      passwordMismatch: "確認用パスワードが一致していません。",
    },
    account: {
      menuTitle: "アカウント",
      devModeBadge: "DEV MODE",
      languageLabel: "表示言語",
      logout: "ログアウト",
      loggingOut: "ログアウト中...",
      logoutFailed: "ログアウトに失敗しました: {detail}",
      logoutFailedFallback: "ログアウトに失敗しました。通信状況を確認して再度お試しください。",
    },
    status: {
      checkingAuth: "認証状態を確認しています...",
      sessionExpired:
        "セッションの有効期限が切れたかログアウトされました。再度ログインしてください。",
      authCheckTimeout:
        "認証状態の確認がタイムアウトしました。バックエンドサーバーが起動しているか確認して再試行してください。",
      connectionFailed: "サーバー接続または認証状態の確認に失敗しました: {detail}",
    },
    apiErrors: {
      invalidCredentials: "名前またはパスワードが正しくありません。",
      usernameTaken: "この名前は既に使用されています。",
      reservedUsername: "名前「{username}」は予約語のため登録できません。",
      registrationDisabled: "現在、新規アカウント登録は無効化されています。",
      devModeDisabled: "このサーバーでは開発用モードのログインが無効化されています。",
      devAccountUnavailable: "開発用アカウントが利用できません。",
      rateLimited: "認証試行回数が上限に達しました。{seconds} 秒後に再試行してください。",
      crossSiteBlocked: "クロスサイトリクエストがブロックされました。",
      originNotAllowed: "許可されていない送信元からのリクエストです。",
      authRequired: "ログインが必要です。",
      passwordFormatInvalid:
        "パスワードは半角英数字（A-Z, a-z, 0-9）の 5〜20 文字で入力してください（記号不可）。",
      usernameFormatInvalid:
        "名前は半角英数字（A-Z, a-z, 0-9）の 3〜32 文字で入力してください（記号不可）。",
      displayNameTooLong: "表示名は 64 文字以内で入力してください。",
      displayNameControlChars: "表示名に使用できない制御文字が含まれています。",
    },
  },
  en: {
    auth: {
      subtitle: "Robotics Dataset Inspection & Curation Platform",
      languageLabel: "Language",
      loginTitle: "Sign In",
      loginDescription: "Enter your account credentials to continue.",
      registerTitle: "Create Account",
      registerDescription: "Create a new TickLab account.",
      usernameLabel: "Username",
      usernameRegisterLabel: "Username",
      usernamePlaceholder: "e.g. alice01 (alphanumeric only)",
      usernameRegisterPlaceholder: "e.g. alice01 ({min}–{max} alphanumeric chars)",
      usernameHint: "{min}–{max} alphanumeric chars, no symbols",
      displayNameLabel: "Display name (optional)",
      displayNamePlaceholder: "Defaults to username if left blank",
      passwordLabel: "Password",
      passwordRegisterLabel: "Password (required)",
      passwordHint: "{min}–{max} alphanumeric chars, no symbols",
      passwordPlaceholder: "Alphanumeric only ({min}–{max} chars)",
      passwordRegisterPlaceholder: "{min}–{max} alphanumeric chars (no symbols)",
      confirmPasswordLabel: "Confirm password",
      confirmPasswordPlaceholder: "Re-enter the same password",
      showPasswordAria: "Show password",
      hidePasswordAria: "Hide password",
      showConfirmPasswordAria: "Show confirmation password",
      hideConfirmPasswordAria: "Hide confirmation password",
      ruleLength: "Between {min} and {max} characters",
      ruleAlphanumeric: "Half-width alphanumeric only (no symbols, spaces, or non-ASCII)",
      ruleMatch: "Matches confirmation password",
      loginSubmit: "Sign In",
      loginSubmitting: "Signing in...",
      registerSubmit: "Create Account",
      registerSubmitting: "Creating account...",
      noAccountPrompt: "Don't have an account?",
      goToRegisterLink: "Create an account",
      hasAccountPrompt: "Already have an account?",
      goToLoginLink: "Sign in",
      registrationDisabled:
        "New account registration is currently disabled by server configuration (TICKLAB_ALLOW_REGISTRATION).",
      devModeTitle: "Development Mode",
      devModeBadge: "DEV ONLY",
      devModeDescription:
        "For local development and verification only (TICKLAB_DEV_AUTH_MODE=true). Keep disabled in shared or production environments.",
      devModeButton: "Sign in with Dev Mode",
      devModeLoggingIn: "Signing in with Dev Mode...",
      retryConnection: "Retry",
      loginFailedFallback: "Failed to sign in.",
      registerFailedFallback: "Failed to create account.",
      devLoginFailedFallback: "Failed to sign in with Dev Mode.",
    },
    validation: {
      usernameRequired: "Username must be {min} to {max} half-width alphanumeric characters.",
      usernameForbiddenChars:
        "Symbols, spaces, and non-ASCII characters are not allowed in username (A-Z, a-z, 0-9 only).",
      usernameInvalidLength:
        "Username must be {min} to {max} characters (currently {length}).",
      passwordRequired:
        "Password must be {min} to {max} half-width alphanumeric characters.",
      passwordForbiddenChars:
        "Symbols, spaces, and non-ASCII characters are not allowed (A-Z, a-z, 0-9 only).",
      passwordInvalidLength:
        "Password must be {min} to {max} characters (currently {length}).",
      passwordMismatch: "Confirmation password does not match.",
    },
    account: {
      menuTitle: "Account",
      devModeBadge: "DEV MODE",
      languageLabel: "Language",
      logout: "Sign out",
      loggingOut: "Signing out...",
      logoutFailed: "Failed to sign out: {detail}",
      logoutFailedFallback: "Failed to sign out. Please check your connection and try again.",
    },
    status: {
      checkingAuth: "Checking authentication status...",
      sessionExpired: "Your session expired or you were signed out. Please sign in again.",
      authCheckTimeout:
        "Authentication check timed out. Make sure the backend server is running and try again.",
      connectionFailed: "Failed to verify server connection or session: {detail}",
    },
    apiErrors: {
      invalidCredentials: "Invalid username or password.",
      usernameTaken: "This username is already taken.",
      reservedUsername: "Username '{username}' is reserved and cannot be registered.",
      registrationDisabled: "Account registration is currently disabled.",
      devModeDisabled: "Development mode login is disabled on this server.",
      devAccountUnavailable: "Development account is unavailable.",
      rateLimited: "Too many authentication attempts. Please try again in {seconds} seconds.",
      crossSiteBlocked: "Cross-site request blocked.",
      originNotAllowed: "Request origin is not allowed.",
      authRequired: "Authentication required.",
      passwordFormatInvalid:
        "Password must be 5 to 20 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed).",
      usernameFormatInvalid:
        "Username must be 3 to 32 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed).",
      displayNameTooLong: "Display name must be at most 64 characters.",
      displayNameControlChars: "Display name contains invalid control characters.",
    },
  },
};

const localeListeners = new Set<() => void>();
let cachedRawLocale: string | null | undefined;
let cachedLocaleSnapshot: Locale = DEFAULT_LOCALE;

function isSupportedLocale(value: unknown): value is Locale {
  return value === "ja" || value === "en";
}

function getClientLocaleSnapshot(): Locale {
  if (typeof window === "undefined") {
    return DEFAULT_LOCALE;
  }
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === cachedRawLocale) {
      return cachedLocaleSnapshot;
    }
    cachedRawLocale = raw;
    cachedLocaleSnapshot = isSupportedLocale(raw) ? raw : DEFAULT_LOCALE;
    return cachedLocaleSnapshot;
  } catch {
    return DEFAULT_LOCALE;
  }
}

function getServerLocaleSnapshot(): Locale {
  // Keep SSR and initial client hydration markup identical before post-mount store sync.
  return DEFAULT_LOCALE;
}

function subscribeLocale(onStoreChange: () => void): () => void {
  localeListeners.add(onStoreChange);
  if (typeof window === "undefined") {
    return () => {
      localeListeners.delete(onStoreChange);
    };
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === LOCALE_STORAGE_KEY) {
      cachedRawLocale = undefined;
      onStoreChange();
    }
  };
  window.addEventListener("storage", handleStorage);
  return () => {
    localeListeners.delete(onStoreChange);
    window.removeEventListener("storage", handleStorage);
  };
}

export function setAppLocale(nextLocale: Locale): void {
  cachedRawLocale = nextLocale;
  cachedLocaleSnapshot = nextLocale;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, nextLocale);
    } catch {
      // Ignore storage quota or private-mode exceptions.
    }
  }
  localeListeners.forEach((listener) => listener());
}

export function getMessages(locale: Locale): AppMessages {
  return MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
}

export function formatMessage(
  template: string,
  params: Record<string, string | number>,
): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    key in params ? String(params[key]) : match,
  );
}

export function translateAuthApiError(rawMessage: string, locale: Locale): string {
  const m = getMessages(locale).apiErrors;
  const trimmed = rawMessage.trim();

  if (trimmed === "Invalid username or password.") {
    return m.invalidCredentials;
  }
  if (trimmed === "This username is already taken.") {
    return m.usernameTaken;
  }
  if (trimmed === "Account registration is currently disabled.") {
    return m.registrationDisabled;
  }
  if (trimmed === "Development mode login is disabled on this server.") {
    return m.devModeDisabled;
  }
  if (trimmed === "Development account is unavailable.") {
    return m.devAccountUnavailable;
  }
  if (trimmed === "Cross-site request blocked.") {
    return m.crossSiteBlocked;
  }
  if (trimmed === "Request origin is not allowed.") {
    return m.originNotAllowed;
  }
  if (trimmed === "Authentication required.") {
    return m.authRequired;
  }
  if (trimmed === "Request timed out.") {
    return getMessages(locale).status.authCheckTimeout;
  }
  if (
    trimmed ===
    "Password must be 5 to 20 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed)."
  ) {
    return m.passwordFormatInvalid;
  }
  if (
    trimmed ===
    "Username must be 3 to 32 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed)."
  ) {
    return m.usernameFormatInvalid;
  }
  if (trimmed === "Display name must be at most 64 characters.") {
    return m.displayNameTooLong;
  }
  if (trimmed === "Display name contains invalid control characters.") {
    return m.displayNameControlChars;
  }

  const reservedMatch = /^Username '(.+?)' is reserved and cannot be registered\.$/.exec(trimmed);
  if (reservedMatch) {
    return formatMessage(m.reservedUsername, { username: reservedMatch[1] });
  }

  const rateLimitMatch =
    /^Too many authentication attempts\. Please try again in (\d+) seconds\.$/.exec(trimmed);
  if (rateLimitMatch) {
    return formatMessage(m.rateLimited, { seconds: rateLimitMatch[1] });
  }

  return rawMessage;
}

export function useLocale() {
  const locale = useSyncExternalStore(
    subscribeLocale,
    getClientLocaleSnapshot,
    getServerLocaleSnapshot,
  );

  const setLocale = useCallback((next: Locale) => {
    setAppLocale(next);
  }, []);

  return {
    locale,
    setLocale,
    messages: getMessages(locale),
  };
}
