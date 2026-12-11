"use client";

import { useCallback, useSyncExternalStore } from "react";

import type { PlaybackRate } from "@/types/ticklab";

export type ThemeMode = "system" | "light" | "dark";

export interface TickLabSettings {
  showDeleted: boolean;
  confirmBeforeDelete: boolean;
  autoPlay: boolean;
  defaultPlaybackRate: PlaybackRate;
  frameSkipStep: number;
  defaultTelemetryExpanded: boolean;
  themeMode: ThemeMode;
}

export const SUPPORTED_PLAYBACK_RATES: readonly PlaybackRate[] = [0.5, 1, 1.5, 2] as const;
export const SUPPORTED_FRAME_SKIP_STEPS = [5, 10, 15, 30] as const;

export const DEFAULT_TICKLAB_SETTINGS: TickLabSettings = Object.freeze({
  showDeleted: true,
  confirmBeforeDelete: true,
  autoPlay: true,
  defaultPlaybackRate: 1,
  frameSkipStep: 10,
  defaultTelemetryExpanded: true,
  themeMode: "system",
});

export const SETTINGS_STORAGE_KEY = "ticklab.workspace.settings.v1";

const settingsListeners = new Set<() => void>();
let cachedRawSettings: string | null | undefined;
let cachedSettingsSnapshot: TickLabSettings = DEFAULT_TICKLAB_SETTINGS;

function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === "system" || value === "light" || value === "dark";
}

export function parseStoredSettings(raw: string | null): TickLabSettings {
  if (!raw) {
    return DEFAULT_TICKLAB_SETTINGS;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<TickLabSettings>;
    return {
      showDeleted:
        typeof parsed.showDeleted === "boolean"
          ? parsed.showDeleted
          : DEFAULT_TICKLAB_SETTINGS.showDeleted,
      confirmBeforeDelete:
        typeof parsed.confirmBeforeDelete === "boolean"
          ? parsed.confirmBeforeDelete
          : DEFAULT_TICKLAB_SETTINGS.confirmBeforeDelete,
      autoPlay:
        typeof parsed.autoPlay === "boolean"
          ? parsed.autoPlay
          : DEFAULT_TICKLAB_SETTINGS.autoPlay,
      defaultPlaybackRate:
        typeof parsed.defaultPlaybackRate === "number" &&
        SUPPORTED_PLAYBACK_RATES.includes(parsed.defaultPlaybackRate as PlaybackRate)
          ? (parsed.defaultPlaybackRate as PlaybackRate)
          : DEFAULT_TICKLAB_SETTINGS.defaultPlaybackRate,
      frameSkipStep:
        typeof parsed.frameSkipStep === "number" &&
        SUPPORTED_FRAME_SKIP_STEPS.includes(
          parsed.frameSkipStep as (typeof SUPPORTED_FRAME_SKIP_STEPS)[number],
        )
          ? parsed.frameSkipStep
          : DEFAULT_TICKLAB_SETTINGS.frameSkipStep,
      defaultTelemetryExpanded:
        typeof parsed.defaultTelemetryExpanded === "boolean"
          ? parsed.defaultTelemetryExpanded
          : DEFAULT_TICKLAB_SETTINGS.defaultTelemetryExpanded,
      themeMode: isValidThemeMode(parsed.themeMode)
        ? parsed.themeMode
        : DEFAULT_TICKLAB_SETTINGS.themeMode,
    };
  } catch {
    return DEFAULT_TICKLAB_SETTINGS;
  }
}

/**
 * Return a referentially stable settings snapshot from ``localStorage``.
 *
 * Why: React 19 `useSyncExternalStore` requires `getSnapshot` to return the same object
 * reference when underlying storage has not changed, otherwise it triggers a render loop.
 */
export function getClientSettingsSnapshot(): TickLabSettings {
  if (typeof window === "undefined") {
    return DEFAULT_TICKLAB_SETTINGS;
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (raw === cachedRawSettings) {
      return cachedSettingsSnapshot;
    }
    cachedRawSettings = raw;
    cachedSettingsSnapshot = raw ? parseStoredSettings(raw) : DEFAULT_TICKLAB_SETTINGS;
    return cachedSettingsSnapshot;
  } catch {
    return DEFAULT_TICKLAB_SETTINGS;
  }
}

function getServerSettingsSnapshot(): TickLabSettings {
  // Why: Keep SSR and initial client hydration markup identical before post-mount store sync.
  return DEFAULT_TICKLAB_SETTINGS;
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

function writeSettings(next: TickLabSettings): void {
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

export function updateTickLabSetting<K extends keyof TickLabSettings>(
  key: K,
  value: TickLabSettings[K],
): void {
  const current = getClientSettingsSnapshot();
  if (current[key] === value) {
    return;
  }
  writeSettings({ ...current, [key]: value });
}

export function useTickLabSettings() {
  const settings = useSyncExternalStore(
    subscribeSettings,
    getClientSettingsSnapshot,
    getServerSettingsSnapshot,
  );

  const updateSetting = useCallback(
    <K extends keyof TickLabSettings>(key: K, value: TickLabSettings[K]) => {
      updateTickLabSetting(key, value);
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
  };
}
