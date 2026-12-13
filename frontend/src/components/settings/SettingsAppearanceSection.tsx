"use client";

import { Check, Monitor, Moon, Sun } from "lucide-react";
import { formatMessage, useLocale } from "@/lib/i18n";
import { useRovonSettings, type ThemeMode } from "@/lib/settings";
import { useResolvedTheme } from "@/lib/theme";

export function SettingsAppearanceSection() {
  const { messages } = useLocale();
  const { settings, setThemeMode, setDefaultTelemetryExpanded } = useRovonSettings();
  const resolvedTheme = useResolvedTheme();
  const a = messages.settings.appearance;

  const themeOptions: ReadonlyArray<{
    mode: ThemeMode;
    title: string;
    desc: string;
    icon: typeof Sun;
  }> = [
    {
      mode: "system",
      title: a.themeSystemTitle,
      desc: a.themeSystemDesc,
      icon: Monitor,
    },
    {
      mode: "light",
      title: a.themeLightTitle,
      desc: a.themeLightDesc,
      icon: Sun,
    },
    {
      mode: "dark",
      title: a.themeDarkTitle,
      desc: a.themeDarkDesc,
      icon: Moon,
    },
  ];

  const resolvedThemeLabel =
    resolvedTheme === "dark" ? messages.common.themeDark : messages.common.themeLight;

  const renderWireframePreview = (mode: ThemeMode) => {
    if (mode === "system") {
      return (
        <div className="grid h-20 w-full grid-cols-2 border-b border-neutral-200 dark:border-neutral-800">
          <div className="border-r border-neutral-200 bg-white p-2.5 dark:border-neutral-800">
            <div className="h-2.5 w-10 rounded-xs bg-neutral-200" />
            <div className="mt-2.5 h-8 rounded-xs border border-neutral-200 bg-neutral-50" />
          </div>
          <div className="bg-neutral-950 p-2.5">
            <div className="h-2.5 w-10 rounded-xs bg-neutral-700" />
            <div className="mt-2.5 h-8 rounded-xs border border-neutral-800 bg-neutral-900" />
          </div>
        </div>
      );
    }

    const isDarkPreview = mode === "dark";
    return (
      <div
        className={`h-20 w-full border-b border-neutral-200 p-3 dark:border-neutral-800 ${
          isDarkPreview ? "bg-neutral-950" : "bg-white"
        }`}
      >
        <div
          className={`h-2.5 w-16 rounded-xs ${
            isDarkPreview ? "bg-neutral-700" : "bg-neutral-200"
          }`}
        />
        <div className="mt-2.5 grid grid-cols-3 gap-1.5">
          <div
            className={`h-8 rounded-xs border ${
              isDarkPreview
                ? "border-neutral-800 bg-neutral-900"
                : "border-neutral-200 bg-neutral-50"
            }`}
          />
          <div
            className={`col-span-2 h-8 rounded-xs border ${
              isDarkPreview
                ? "border-neutral-800 bg-neutral-900"
                : "border-neutral-200 bg-neutral-50"
            }`}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-8">
      {/* Theme mode */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
              {a.themeModeTitle}
            </h2>
            {settings.themeMode === "system" && (
              <span className="font-mono text-xs text-neutral-500 dark:text-neutral-400">
                {formatMessage(a.systemActive, { theme: resolvedThemeLabel })}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{a.themeModeDesc}</p>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {themeOptions.map((option) => {
            const Icon = option.icon;
            const selected = settings.themeMode === option.mode;
            return (
              <button
                key={option.mode}
                type="button"
                aria-pressed={selected}
                onClick={() => setThemeMode(option.mode)}
                className={`flex flex-col overflow-hidden rounded border text-left transition-colors duration-100 ${
                  selected
                    ? "border-[#0a4c95] ring-1 ring-[#0a4c95] dark:border-blue-500 dark:ring-blue-500"
                    : "border-neutral-200 hover:border-neutral-400 dark:border-neutral-800 dark:hover:border-neutral-600"
                }`}
              >
                {/* Mini wireframe preview */}
                {renderWireframePreview(option.mode)}

                <div className="flex flex-1 flex-col justify-between bg-white p-3.5 dark:bg-neutral-900">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-sm font-bold text-neutral-950 dark:text-neutral-50">
                      <Icon className="h-4 w-4 text-neutral-600 dark:text-neutral-400" strokeWidth={1.75} />
                      <span>{option.title}</span>
                    </span>
                    {selected && (
                      <Check
                        className="h-4 w-4 text-[#0a4c95] dark:text-blue-400"
                        strokeWidth={2.25}
                      />
                    )}
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                    {option.desc}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Density / Layout */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {a.densityTitle}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{a.densityDesc}</p>
        </div>

        <div className="space-y-3">
          <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {a.telemetryInitialLabel}
          </div>
          <div className="grid max-w-xl grid-cols-1 gap-3 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setDefaultTelemetryExpanded(true)}
              className={`rounded border p-4 text-left transition-colors duration-100 ${
                settings.defaultTelemetryExpanded
                  ? "border-[#0a4c95] bg-blue-50/40 ring-1 ring-[#0a4c95] dark:border-blue-500 dark:bg-blue-950/40 dark:ring-blue-500"
                  : "border-neutral-200 bg-white hover:border-neutral-400 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-neutral-600"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-neutral-950 dark:text-neutral-50">
                  {a.expandedTitle}
                </span>
                {settings.defaultTelemetryExpanded && (
                  <Check
                    className="h-4 w-4 text-[#0a4c95] dark:text-blue-400"
                    strokeWidth={2.25}
                  />
                )}
              </div>
              <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                {a.expandedDesc}
              </p>
            </button>

            <button
              type="button"
              onClick={() => setDefaultTelemetryExpanded(false)}
              className={`rounded border p-4 text-left transition-colors duration-100 ${
                !settings.defaultTelemetryExpanded
                  ? "border-[#0a4c95] bg-blue-50/40 ring-1 ring-[#0a4c95] dark:border-blue-500 dark:bg-blue-950/40 dark:ring-blue-500"
                  : "border-neutral-200 bg-white hover:border-neutral-400 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:border-neutral-600"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-neutral-950 dark:text-neutral-50">
                  {a.collapsedTitle}
                </span>
                {!settings.defaultTelemetryExpanded && (
                  <Check
                    className="h-4 w-4 text-[#0a4c95] dark:text-blue-400"
                    strokeWidth={2.25}
                  />
                )}
              </div>
              <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                {a.collapsedDesc}
              </p>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
