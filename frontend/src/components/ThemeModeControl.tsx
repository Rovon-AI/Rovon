"use client";

import { Monitor, Moon, Sun } from "lucide-react";
import { useLocale } from "@/lib/i18n";
import { type ThemeMode, useRovonSettings } from "@/lib/settings";

interface ThemeModeControlProps {
  compact?: boolean;
  className?: string;
}

/**
 * Compact segmented control for switching between Sync with system, Light, and Dark themes.
 */
export function ThemeModeControl({ compact = false, className = "" }: ThemeModeControlProps) {
  const { messages } = useLocale();
  const { settings, setThemeMode } = useRovonSettings();

  const themeItems: ReadonlyArray<{
    mode: ThemeMode;
    icon: typeof Sun;
    label: string;
  }> = [
    { mode: "system", icon: Monitor, label: messages.common.themeSystem },
    { mode: "light", icon: Sun, label: messages.common.themeLight },
    { mode: "dark", icon: Moon, label: messages.common.themeDark },
  ];

  return (
    <div
      role="group"
      aria-label={messages.common.themeModeAria}
      className={`inline-flex items-center rounded border border-neutral-200 bg-neutral-50 p-0.5 dark:border-neutral-800 dark:bg-neutral-950 ${className}`}
    >
      {themeItems.map((item) => {
        const Icon = item.icon;
        const active = settings.themeMode === item.mode;
        return (
          <button
            key={item.mode}
            type="button"
            title={item.label}
            aria-label={item.label}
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
            {!compact && <span>{item.label}</span>}
          </button>
        );
      })}
    </div>
  );
}
