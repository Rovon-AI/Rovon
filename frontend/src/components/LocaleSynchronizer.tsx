"use client";

import { useEffect } from "react";
import { applyLocaleToDocument, useLocale } from "@/lib/i18n";

/**
 * Keeps `<html lang="...">` synchronized with the active UI locale after mount.
 */
export function LocaleSynchronizer() {
  const { locale } = useLocale();

  useEffect(() => {
    applyLocaleToDocument(locale);
  }, [locale]);

  return null;
}
