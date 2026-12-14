import { useCallback, useSyncExternalStore } from "react";

import { SETTINGS_STORAGE_KEY } from "@/lib/themeInitScript";
import type { PlaybackRate } from "@/types/rovon";

export { SETTINGS_STORAGE_KEY };

export type ThemeMode = "system" | "light" | "dark";

export interface RovonSettings {
  showDeleted: boolean;
  confirmBeforeDelete: boolean;
  autoPlay: boolean;
  defaultPlaybackRate: PlaybackRate;
  frameSkipStep: number;
  defaultTelemetryExpanded: boolean;
  themeMode: ThemeMode;
  showPresenceViewers: boolean;
  showConflictModal: boolean;
}

export const SUPPORTED_PLAYBACK_RATES: readonly PlaybackRate[] = [0.5, 1, 1.5, 2] as const;
export const SUPPORTED_FRAME_SKIP_STEPS = [5, 10, 15, 30] as const;

export const DEFAULT_ROVON_SETTINGS: RovonSettings = Object.freeze({
  showDeleted: true,
  confirmBeforeDelete: true,
  autoPlay: true,
  defaultPlaybackRate: 1,
  frameSkipStep: 10,
  defaultTelemetryExpanded: true,
  themeMode: "system",
  showPresenceViewers: true,
  showConflictModal: true,
});

const settingsListeners = new Set<() => void>();
let cachedRawSettings: string | null | undefined;
let cachedSettingsSnapshot: RovonSettings = DEFAULT_ROVON_SETTINGS;

function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || value === "light" || value === "dark";
}

export function parseStoredSettings(raw: string | null): RovonSettings {
  if (!raw) {
    return DEFAULT_ROVON_SETTINGS;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<RovonSettings>;
    return {
      showDeleted:
        typeof parsed.showDeleted === "boolean"
          ? parsed.showDeleted
          : DEFAULT_ROVON_SETTINGS.showDeleted,
      confirmBeforeDelete:
        typeof parsed.confirmBeforeDelete === "boolean"
          ? parsed.confirmBeforeDelete
          : DEFAULT_ROVON_SETTINGS.confirmBeforeDelete,
      autoPlay:
        typeof parsed.autoPlay === "boolean"
          ? parsed.autoPlay
          : DEFAULT_ROVON_SETTINGS.autoPlay,
      defaultPlaybackRate:
        typeof parsed.defaultPlaybackRate === "number" &&
        SUPPORTED_PLAYBACK_RATES.includes(parsed.defaultPlaybackRate as PlaybackRate)
          ? (parsed.defaultPlaybackRate as PlaybackRate)
          : DEFAULT_ROVON_SETTINGS.defaultPlaybackRate,
      frameSkipStep:
        typeof parsed.frameSkipStep === "number" &&
        SUPPORTED_FRAME_SKIP_STEPS.includes(
          parsed.frameSkipStep as (typeof SUPPORTED_FRAME_SKIP_STEPS)[number],
        )
          ? parsed.frameSkipStep
          : DEFAULT_ROVON_SETTINGS.frameSkipStep,
      defaultTelemetryExpanded:
        typeof parsed.defaultTelemetryExpanded === "boolean"
          ? parsed.defaultTelemetryExpanded
          : DEFAULT_ROVON_SETTINGS.defaultTelemetryExpanded,
      themeMode: isValidThemeMode(parsed.themeMode)
        ? parsed.themeMode
        : DEFAULT_ROVON_SETTINGS.themeMode,
      showPresenceViewers:
        typeof parsed.showPresenceViewers === "boolean"
          ? parsed.showPresenceViewers
          : DEFAULT_ROVON_SETTINGS.showPresenceViewers,
      showConflictModal:
        typeof parsed.showConflictModal === "boolean"
          ? parsed.showConflictModal
          : DEFAULT_ROVON_SETTINGS.showConflictModal,
    };
  } catch {
    return DEFAULT_ROVON_SETTINGS;
  }
}

/**
 * Return a referentially stable settings snapshot from ``localStorage``.
 *
 * Why: React 19 `useSyncExternalStore` requires `getSnapshot` to return the same object
 * reference when underlying storage has not changed, otherwise it triggers a render loop.
 */
export function getClientSettingsSnapshot(): RovonSettings {
  if (typeof window === "undefined") {
    return DEFAULT_ROVON_SETTINGS;
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw === cachedRawSettings) {
      return cachedSettingsSnapshot;
    }
    cachedRawSettings = raw;
    cachedSettingsSnapshot = raw ? parseStoredSettings(raw) : DEFAULT_ROVON_SETTINGS;
    return cachedSettingsSnapshot;
  } catch {
    return DEFAULT_ROVON_SETTINGS;
  }
}

function getServerSettingsSnapshot(): RovonSettings {
  // Why: Keep SSR and initial client hydration markup identical before post-mount store sync.
  return DEFAULT_ROVON_SETTINGS;
}

function subscribeSettings(onStoreChange: () => void): () => void {
  settingsListeners.add(onStoreChange);
  if (typeof window === "undefined") {
    return () => {
      settingsListeners.delete(onStoreChange);
    };
  }

  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SETTINGS_STORAGE_KEY) {
      cachedRawSettings = undefined;
      onStoreChange();
    }
  };
  window.addEventListener("storage", handleStorage);
  return () => {
    settingsListeners.delete(onStoreChange);
    window.removeEventListener("storage", handleStorage);
  };
}

function writeSettings(next: RovonSettings): void {
  const serialized = JSON.stringify(next);
  cachedRawSettings = serialized;
  cachedSettingsSnapshot = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, serialized);
    } catch {
      // Ignore storage quota or private-mode exceptions.
    }
  }
  settingsListeners.forEach((listener) => listener());
}

export function updateRovonSetting<K extends keyof RovonSettings>(
  key: K,
  value: RovonSettings[K],
): void {
  const current = getClientSettingsSnapshot();
  if (current[key] === value) {
    return;
  }
  writeSettings({ ...current, [key]: value });
}

export function useRovonSettings() {
  const settings = useSyncExternalStore(
    subscribeSettings,
    getClientSettingsSnapshot,
    getServerSettingsSnapshot,
  );

  const updateSetting = useCallback(
    <K extends keyof RovonSettings>(key: K, value: RovonSettings[K]) => {
      updateRovonSetting(key, value);
    },
    [],
  );

  return {
    settings,
    setShowDeleted: useCallback(
      (checked: boolean) => updateSetting("showDeleted", checked),
      [updateSetting],
    ),
    setConfirmBeforeDelete: useCallback(
      (checked: boolean) => updateSetting("confirmBeforeDelete", checked),
      [updateSetting],
    ),
    setAutoPlay: useCallback(
      (checked: boolean) => updateSetting("autoPlay", checked),
      [updateSetting],
    ),
    setDefaultPlaybackRate: useCallback(
      (rate: PlaybackRate) => updateSetting("defaultPlaybackRate", rate),
      [updateSetting],
    ),
    setFrameSkipStep: useCallback(
      (frames: number) => updateSetting("frameSkipStep", frames),
      [updateSetting],
    ),
    setDefaultTelemetryExpanded: useCallback(
      (expanded: boolean) => updateSetting("defaultTelemetryExpanded", expanded),
      [updateSetting],
    ),
    setThemeMode: useCallback(
      (mode: ThemeMode) => updateSetting("themeMode", mode),
      [updateSetting],
    ),
    setShowPresenceViewers: useCallback(
      (checked: boolean) => updateSetting("showPresenceViewers", checked),
      [updateSetting],
    ),
    setShowConflictModal: useCallback(
      (checked: boolean) => updateSetting("showConflictModal", checked),
      [updateSetting],
    ),
  };
}
