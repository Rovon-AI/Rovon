"use client";

import { useLocale } from "@/lib/i18n";

interface UnimplementedBadgeProps {
  compact?: boolean;
  className?: string;
}

/**
 * Consistent inline indicator for UI placeholders whose backend API or runtime behavior
 * has not been implemented yet.
 */
export function UnimplementedBadge({
  compact = false,
  className = "",
}: UnimplementedBadgeProps) {
  const { locale } = useLocale();
  const label = locale === "ja" ? "未実装" : "Not implemented";

  return (
    <span
      className={`inline-flex shrink-0 items-center rounded border border-amber-300 bg-amber-50 font-semibold text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200 ${
        compact ? "px-1.5 py-0 text-[10px] leading-4" : "px-2 py-0.5 text-[11px] leading-4"
      } ${className}`}
    >
      {label}
    </span>
  );
}
