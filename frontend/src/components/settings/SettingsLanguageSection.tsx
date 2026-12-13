"use client";

import { Check } from "lucide-react";
import { LanguageFlag } from "@/components/LanguageFlag";
import { getLocaleMeta, SUPPORTED_LOCALES, useLocale } from "@/lib/i18n";

const LANGUAGE_ROW_GRID_CLASS =
  "grid grid-cols-[20px_132px_minmax(0,1fr)_auto] items-center gap-x-3";

/**
 * Language & Region settings section showing the active language pinned on top
 * followed by a full selectable list with flag icons and aligned English names.
 */
export function SettingsLanguageSection() {
  const { locale, setLocale, messages } = useLocale();
  const t = messages.settings.language;
  const current = getLocaleMeta(locale);

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
          {t.title}
        </h2>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{t.description}</p>
      </div>

      {/* Currently selected language pinned at the top */}
      <section className="space-y-2">
        <div className="text-xs font-semibold tracking-wider text-neutral-500 uppercase dark:text-neutral-400">
          {t.currentLabel}
        </div>
        <div
          className={`${LANGUAGE_ROW_GRID_CLASS} rounded border border-[#0a4c95]/40 bg-blue-50/40 px-4 py-3 dark:border-blue-500/50 dark:bg-blue-950/30`}
        >
          <LanguageFlag flag={current.flag} />
          <span className="truncate text-sm font-semibold text-neutral-950 dark:text-neutral-50">
            {current.nativeLabel}
          </span>
          <span className="truncate text-sm text-neutral-500 dark:text-neutral-400">
            {current.englishLabel}
          </span>
          <span className="rounded border border-[#0a4c95]/30 bg-white px-2 py-0.5 text-[11px] font-semibold text-[#0a4c95] dark:border-blue-500/40 dark:bg-neutral-900 dark:text-blue-300">
            {t.selectedBadge}
          </span>
        </div>
      </section>

      {/* Full list of supported languages */}
      <section className="space-y-2 pt-2">
        <div className="text-xs font-semibold tracking-wider text-neutral-500 uppercase dark:text-neutral-400">
          {t.listLabel}
        </div>
        <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-900">
          {SUPPORTED_LOCALES.map((item) => {
            const active = item.code === locale;
            return (
              <button
                key={item.code}
                type="button"
                aria-pressed={active}
                onClick={() => setLocale(item.code)}
                className={`${LANGUAGE_ROW_GRID_CLASS} w-full px-4 py-3 text-left transition-colors duration-100 ${
                  active
                    ? "bg-neutral-50/80 dark:bg-neutral-800/40"
                    : "hover:bg-neutral-50 dark:hover:bg-neutral-800/60"
                }`}
              >
                <LanguageFlag flag={item.flag} />
                <span className="truncate text-sm font-semibold text-neutral-950 dark:text-neutral-50">
                  {item.nativeLabel}
                </span>
                <span className="truncate text-sm text-neutral-500 dark:text-neutral-400">
                  {item.englishLabel}
                </span>
                <span className="flex h-4 w-4 items-center justify-center">
                  {active && (
                    <Check
                      className="h-4 w-4 text-[#0a4c95] dark:text-blue-400"
                      strokeWidth={2.25}
                    />
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
