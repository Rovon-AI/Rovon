"use client";

import { useCallback, useEffect, useState } from "react";

export interface TickLabSettings {
  showDeleted: boolean;
  confirmBeforeDelete: boolean;
  autoPlay: boolean;
}

export const DEFAULT_TICKLAB_SETTINGS: TickLabSettings = {
  showDeleted: true,
  confirmBeforeDelete: true,
  autoPlay: true,
};

const SETTINGS_STORAGE_KEY = "ticklab.workspace.settings.v1";

function loadStoredSettings(): TickLabSettings {
  if (typeof window === "undefined") {
    return DEFAULT_TICKLAB_SETTINGS;
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return DEFAULT_TICKLAB_SETTINGS;
    }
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
    };
  } catch {
    return DEFAULT_TICKLAB_SETTINGS;
  }
}

function persistSettings(settings: TickLabSettings): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or private-mode exceptions.
  }
}

export function useTickLabSettings() {
  const [settings, setSettings] = useState<TickLabSettings>(DEFAULT_TICKLAB_SETTINGS);

  useEffect(() => {
    setSettings(loadStoredSettings());
  }, []);

  const updateSetting = useCallback(
    <K extends keyof TickLabSettings>(key: K, value: TickLabSettings[K]) => {
      setSettings((prev) => {
        const next = { ...prev, [key]: value };
        persistSettings(next);
        return next;
      });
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
  };
}
