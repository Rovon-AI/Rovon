import { useCallback, useSyncExternalStore } from "react";

import { EN_MESSAGES } from "@/lib/locales/en";
import { JA_MESSAGES } from "@/lib/locales/ja";
import type { AppMessages, Locale, LocaleMeta } from "@/lib/locales/types";

export type { AppMessages, Locale, LocaleFlagId, LocaleMeta } from "@/lib/locales/types";
export { EN_MESSAGES, JA_MESSAGES };

export const DEFAULT_LOCALE: Locale = "ja";
export const LOCALE_STORAGE_KEY = "rovon.locale.v1";

export const SUPPORTED_LOCALES: readonly LocaleMeta[] = [
  {
    code: "ja",
    shortCode: "JA",
    nativeLabel: "日本語",
    englishLabel: "Japanese",
    label: "日本語",
    flag: "jp",
  },
  {
    code: "en",
    shortCode: "EN",
    nativeLabel: "English",
    englishLabel: "English",
    label: "English",
    flag: "us",
  },
] as const;

const MESSAGES: Record<Locale, AppMessages> = {
  ja: JA_MESSAGES,
  en: EN_MESSAGES,
};

const localeListeners = new Set<() => void>();
let cachedRawLocale: string | null | undefined;
let cachedLocaleSnapshot: Locale = DEFAULT_LOCALE;

export function isSupportedLocale(value: unknown): value is Locale {
  return (
    typeof value === "string" && SUPPORTED_LOCALES.some((item) => item.code === value)
  );
}

export function getLocaleMeta(locale: Locale): LocaleMeta {
  return (
    SUPPORTED_LOCALES.find((item) => item.code === locale) ?? SUPPORTED_LOCALES[0]
  );
}

export function getClientLocaleSnapshot(): Locale {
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

export function applyLocaleToDocument(locale: Locale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

export function setAppLocale(nextLocale: Locale): void {
  const safeLocale = isSupportedLocale(nextLocale) ? nextLocale : DEFAULT_LOCALE;
  cachedRawLocale = safeLocale;
  cachedLocaleSnapshot = safeLocale;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, safeLocale);
    } catch {
      // Ignore storage quota or private-mode exceptions.
    }
  }
  applyLocaleToDocument(safeLocale);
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
  if (trimmed === "Current password is incorrect.") {
    return m.currentPasswordIncorrect;
  }
  if (trimmed === "Development account cannot be deleted.") {
    return m.devAccountDeleteForbidden;
  }
  if (trimmed === "Development account username cannot be changed.") {
    return m.devAccountUsernameForbidden;
  }
  if (trimmed === "Development account password cannot be changed.") {
    return m.devAccountPasswordForbidden;
  }
  if (trimmed === "New username must be different from your current username.") {
    return m.usernameUnchanged;
  }
  if (trimmed === "New password must be different from current password.") {
    return m.passwordSameAsCurrent;
  }
  if (
    trimmed ===
    "Transfer ownership of or delete shared teams you own before deleting your account."
  ) {
    return m.ownedSharedTeamsBlocking;
  }

  const reservedMatch = /^Username '(.+?)' is reserved and cannot be (?:registered|used)\.$/.exec(
    trimmed,
  );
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
