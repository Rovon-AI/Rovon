"use client";

import { useSyncExternalStore } from "react";

// Matches Tailwind's `lg` breakpoint (1024px) where sidebars switch between drawers and docked panes.
const DESKTOP_BREAKPOINT_QUERY = "(min-width: 1024px)";
const DEFAULT_IS_DESKTOP = true;

function getServerDesktopSnapshot(): boolean {
  // Why: Deterministic SSR fallback guarantees server HTML matches initial client hydration.
  return DEFAULT_IS_DESKTOP;
}

function getClientDesktopSnapshot(): boolean {
  if (typeof window === "undefined") {
    return DEFAULT_IS_DESKTOP;
  }
  return window.matchMedia(DESKTOP_BREAKPOINT_QUERY).matches;
}

function subscribeDesktopQuery(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  const mediaQuery = window.matchMedia(DESKTOP_BREAKPOINT_QUERY);
  mediaQuery.addEventListener("change", onStoreChange);
  return () => mediaQuery.removeEventListener("change", onStoreChange);
}

/**
 * Tracks whether the viewport meets the desktop (`lg`) breakpoint via `useSyncExternalStore`.
 */
export function useIsDesktop(): boolean {
  return useSyncExternalStore(
    subscribeDesktopQuery,
    getClientDesktopSnapshot,
    getServerDesktopSnapshot,
  );
}
