"use client";

import { useCallback, useSyncExternalStore } from "react";

export interface TickLabSettings {
  showDeleted: boolean;
  confirmBeforeDelete: boolean;
  autoPlay: boolean;
  defaultPlaybackRate: number;
}

export const SUPPORTED_PLAYBACK_RATES = [0.25, 0.5, 1, 1.5, 2] as const;

export const DEFAULT_TICKLAB_SETTINGS: TickLabSettings = Object.freeze({
  showDeleted: true,
  confirmBeforeDelete: true,
  autoPlay: true,
  defaultPlaybackRate: 1,
});

const SETTINGS_STORAGE_KEY = "ticklab.workspace.settings.v1";

const settingsListeners = new Set<() => void>();
let cachedRawSettings: string | null | undefined;
let cachedSettingsSnapshot: TickLabSettings = DEFAULT_TICKLAB_SETTINGS;

function parseStoredSettings(raw: string | null): TickLabSettings {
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
        SUPPORTED_PLAYBACK_RATES.includes(
          parsed.defaultPlaybackRate as (typeof SUPPORTED_PLAYBACK_RATES)[number],
        )
          ? parsed.defaultPlaybackRate
          : DEFAULT_TICKLAB_SETTINGS.defaultPlaybackRate,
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
function getClientSettingsSnapshot(): TickLabSettings {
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

export function useTickLabSettings() {
  const settings = useSyncExternalStore(
    subscribeSettings,
    getClientSettingsSnapshot,
    getServerSettingsSnapshot,
  );

  const updateSetting = useCallback(
    <K extends keyof TickLabSettings>(key: K, value: TickLabSettings[K]) => {
      const current = getClientSettingsSnapshot();
      if (current[key] === value) {
        return;
      }
      writeSettings({ ...current, [key]: value });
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
      (rate: number) => updateSetting("defaultPlaybackRate", rate),
      [updateSetting],
    ),
  };
}
