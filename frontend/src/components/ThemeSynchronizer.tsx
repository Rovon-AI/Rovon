"use client";

import { useEffect } from "react";
import { applyResolvedThemeToDocument, useResolvedTheme } from "@/lib/theme";

/**
 * Keeps `<html>` dark class and color-scheme synchronized with user settings and OS theme.
 */
export function ThemeSynchronizer() {
  const resolvedTheme = useResolvedTheme();

  useEffect(() => {
    applyResolvedThemeToDocument(resolvedTheme);
  }, [resolvedTheme]);

  return null;
}
