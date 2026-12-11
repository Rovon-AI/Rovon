"use client";

import { useSyncExternalStore } from "react";
import { SETTINGS_STORAGE_KEY, type ThemeMode, useTickLabSettings } from "@/lib/settings";

export type ResolvedTheme = "light" | "dark";

export const SYSTEM_DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

/**
 * Resolve a user theme preference against the operating system color-scheme flag.
 */
export function resolveThemeMode(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === "dark") {
    return "dark";
  }
  if (mode === "light") {
    return "light";
  }
  return systemPrefersDark ? "dark" : "light";
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia(SYSTEM_DARK_MEDIA_QUERY).matches;
  } catch {
    return false;
  }
}

function getServerSystemPrefersDark(): boolean {
  // Why: Keep SSR and initial client hydration snapshots deterministic before mount.
  return false;
}

export function subscribeSystemColorScheme(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  let mediaQuery: MediaQueryList;
  try {
    mediaQuery = window.matchMedia(SYSTEM_DARK_MEDIA_QUERY);
  } catch {
    return () => {};
  }

  const handleChange = () => {
    onStoreChange();
  };

  if (typeof mediaQuery.addEventListener === "function") {
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }
  if (typeof mediaQuery.addListener === "function") {
    mediaQuery.addListener(handleChange);
    return () => {
      mediaQuery.removeListener(handleChange);
    };
  }
  return () => {};
}

export function applyResolvedThemeToDocument(
  resolved: ResolvedTheme,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc) {
    return;
  }
  const root = doc.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
}

/**
 * Subscribe to the effective theme ("light" | "dark"), reacting to both explicit
 * settings changes and OS-level `prefers-color-scheme` changes when in "system" mode.
 */
export function useResolvedTheme(): ResolvedTheme {
  const { settings } = useTickLabSettings();
  const systemPrefersDark = useSyncExternalStore(
    subscribeSystemColorScheme,
    getSystemPrefersDark,
    getServerSystemPrefersDark,
  );
  return resolveThemeMode(settings.themeMode, systemPrefersDark);
}

/**
 * Inline blocking script executed in `<head>` before first paint to prevent a light-mode
 * flash (FOUC) when Dark or Sync-with-system (on a dark OS) is active.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var mode="system";try{var raw=window.localStorage.getItem(${JSON.stringify(SETTINGS_STORAGE_KEY)});if(raw){var parsed=JSON.parse(raw);if(parsed&&(parsed.themeMode==="light"||parsed.themeMode==="dark"||parsed.themeMode==="system")){mode=parsed.themeMode;}}}catch(_storageErr){}var prefersDark=typeof window.matchMedia==="function"&&window.matchMedia(${JSON.stringify(SYSTEM_DARK_MEDIA_QUERY)}).matches;var resolved=mode==="dark"||(mode==="system"&&prefersDark)?"dark":"light";var root=document.documentElement;root.classList.toggle("dark",resolved==="dark");root.dataset.theme=resolved;root.style.colorScheme=resolved;}catch(_e){}})();`;
