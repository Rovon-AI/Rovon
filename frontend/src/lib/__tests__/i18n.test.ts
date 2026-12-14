import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  EN_MESSAGES,
  formatMessage,
  getClientLocaleSnapshot,
  getLocaleMeta,
  getMessages,
  isSupportedLocale,
  JA_MESSAGES,
  LOCALE_STORAGE_KEY,
  setAppLocale,
  SUPPORTED_LOCALES,
  translateAuthApiError,
} from "@/lib/i18n";
import { installMockWindowStorage, type MockWindowStorageHandle } from "@/test/mockWindowStorage";

function collectLeafEntries(
  obj: unknown,
  prefix = "",
): Array<{ path: string; value: unknown }> {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return [{ path: prefix, value: obj }];
  }
  const entries: Array<{ path: string; value: unknown }> = [];
  for (const [key, val] of Object.entries(obj)) {
    const nextPath = prefix ? `${prefix}.${key}` : key;
    entries.push(...collectLeafEntries(val, nextPath));
  }
  return entries;
}

describe("i18n", () => {
  let mockWin: MockWindowStorageHandle;

  beforeEach(() => {
    mockWin = installMockWindowStorage();
    setAppLocale(DEFAULT_LOCALE);
  });

  afterEach(() => {
    mockWin.restore();
  });

  it("exposes structured metadata for supported locales", () => {
    expect(SUPPORTED_LOCALES.map((item) => item.code)).toEqual(["ja", "en"]);
    expect(getLocaleMeta("ja")).toEqual({
      code: "ja",
      shortCode: "JA",
      nativeLabel: "日本語",
      englishLabel: "Japanese",
      label: "日本語",
      flag: "jp",
    });
    expect(getLocaleMeta("en")).toEqual({
      code: "en",
      shortCode: "EN",
      nativeLabel: "English",
      englishLabel: "English",
      label: "English",
      flag: "us",
    });
  });

  it("validates supported locales and falls back safely for invalid values", () => {
    expect(isSupportedLocale("ja")).toBe(true);
    expect(isSupportedLocale("en")).toBe(true);
    expect(isSupportedLocale("fr")).toBe(false);
    expect(isSupportedLocale(null)).toBe(false);
    expect(isSupportedLocale(42)).toBe(false);

    mockWin.storage.setItem(LOCALE_STORAGE_KEY, "invalid-locale");
    // Reset internal cache by dispatching a storage event.
    window.dispatchEvent({ type: "storage", key: LOCALE_STORAGE_KEY } as unknown as Event);
    expect(getClientLocaleSnapshot()).toBe(DEFAULT_LOCALE);
  });

  it("persists locale changes to localStorage and keeps snapshot stable", () => {
    setAppLocale("en");
    expect(getClientLocaleSnapshot()).toBe("en");
    expect(mockWin.storage.getItem(LOCALE_STORAGE_KEY)).toBe("en");

    setAppLocale("ja");
    expect(getClientLocaleSnapshot()).toBe("ja");
    expect(mockWin.storage.getItem(LOCALE_STORAGE_KEY)).toBe("ja");
  });

  it("keeps JA_MESSAGES and EN_MESSAGES structurally identical with non-empty strings", () => {
    const jaLeaves = collectLeafEntries(JA_MESSAGES);
    const enLeaves = collectLeafEntries(EN_MESSAGES);

    expect(jaLeaves.map((entry) => entry.path)).toEqual(enLeaves.map((entry) => entry.path));

    for (const entry of jaLeaves) {
      expect(typeof entry.value, `ja.${entry.path}`).toBe("string");
      expect(String(entry.value).trim().length, `ja.${entry.path}`).toBeGreaterThan(0);
    }
    for (const entry of enLeaves) {
      expect(typeof entry.value, `en.${entry.path}`).toBe("string");
      expect(String(entry.value).trim().length, `en.${entry.path}`).toBeGreaterThan(0);
    }
  });

  it("formats message templates and translates known auth API errors", () => {
    expect(formatMessage("Hello {name} ({count})", { name: "Rovon", count: 3 })).toBe(
      "Hello Rovon (3)",
    );
    expect(translateAuthApiError("Invalid username or password.", "ja")).toBe(
      getMessages("ja").apiErrors.invalidCredentials,
    );
    expect(translateAuthApiError("Username 'root' is reserved and cannot be registered.", "en")).toBe(
      "Username 'root' is reserved and cannot be registered.",
    );
    expect(translateAuthApiError("Username 'root' is reserved and cannot be used.", "ja")).toContain(
      "root",
    );
    expect(translateAuthApiError("Development account username cannot be changed.", "ja")).toBe(
      getMessages("ja").apiErrors.devAccountUsernameForbidden,
    );
    expect(translateAuthApiError("Development account password cannot be changed.", "en")).toBe(
      getMessages("en").apiErrors.devAccountPasswordForbidden,
    );
    expect(
      translateAuthApiError("New username must be different from your current username.", "ja"),
    ).toBe(getMessages("ja").apiErrors.usernameUnchanged);
    expect(translateAuthApiError("New password must be different from current password.", "ja")).toBe(
      getMessages("ja").apiErrors.passwordSameAsCurrent,
    );
    expect(translateAuthApiError("Too many authentication attempts. Please try again in 30 seconds.", "ja")).toContain(
      "30",
    );
  });
});
