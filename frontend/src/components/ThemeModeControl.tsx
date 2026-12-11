"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useLocale } from "@/lib/i18n";
import { type ThemeMode, useTickLabSettings } from "@/lib/settings";

interface ThemeModeControlProps {
  compact?: boolean;
  className?: string;
}

const THEME_ITEMS: ReadonlyArray<{
  mode: ThemeMode;
  icon: typeof Sun;
  labelJa: string;
  labelEn: string;
}> = [
  { mode: "system", icon: Monitor, labelJa: "システム", labelEn: "System" },
  { mode: "light", icon: Sun, labelJa: "ライト", labelEn: "Light" },
  { mode: "dark", icon: Moon, labelJa: "ダーク", labelEn: "Dark" },
];

/**
 * Compact segmented control for switching between Sync with system, Light, and Dark themes.
 */
export function ThemeModeControl({ compact = false, className = "" }: ThemeModeControlProps) {
  const { locale } = useLocale();
  const { settings, setThemeMode } = useTickLabSettings();
  const isJa = locale === "ja";

  return (
    <div
      role="group"
      aria-label={isJa ? "テーマモード" : "Theme mode"}
      className={`inline-flex items-center rounded border border-neutral-200 bg-neutral-50 p-0.5 dark:border-neutral-800 dark:bg-neutral-950 ${className}`}
    >
      {THEME_ITEMS.map((item) => {
        const Icon = item.icon;
        const active = settings.themeMode === item.mode;
        const label = isJa ? item.labelJa : item.labelEn;
        return (
          <button
            key={item.mode}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={active}
            onClick={() => setThemeMode(item.mode)}
            className={`inline-flex flex-1 items-center justify-center gap-1 rounded-xs transition-colors duration-100 ${
              compact ? "px-2 py-1 text-[11px]" : "px-2 py-1.5 text-xs"
            } font-semibold ${
              active
                ? "bg-white text-neutral-950 ring-1 ring-neutral-300 dark:bg-neutral-800 dark:text-neutral-50 dark:ring-neutral-700"
                : "text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
            }`}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
            {!compact && <span>{label}</span>}
          </button>
        );
      })}
    </div>
  );
}
