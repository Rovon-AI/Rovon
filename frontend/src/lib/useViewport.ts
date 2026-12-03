"use client";

import { useEffect, useState } from "react";

// Matches Tailwind's `lg` breakpoint (1024px) where sidebars switch between drawers and docked panes.
const DESKTOP_BREAKPOINT_QUERY = "(min-width: 1024px)";

/**
 * Tracks whether the viewport meets the desktop (`lg`) breakpoint.
 * Defaults to `true` during SSR to avoid hydration mismatches; CSS `lg:` utilities
 * handle initial visual visibility before hydration completes.
 */
export function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(true);

  useEffect(() => {
    const mediaQuery = window.matchMedia(DESKTOP_BREAKPOINT_QUERY);
    const updateMatch = () => setIsDesktop(mediaQuery.matches);
    updateMatch();

    mediaQuery.addEventListener("change", updateMatch);
    return () => mediaQuery.removeEventListener("change", updateMatch);
  }, []);

  return isDesktop;
}
