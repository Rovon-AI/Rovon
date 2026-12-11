"use client";

import { Check, Globe, Monitor, Moon, Sun } from "lucide-react";
import { SUPPORTED_LOCALES, useLocale } from "@/lib/i18n";
import { useTickLabSettings, type ThemeMode } from "@/lib/settings";
import { useResolvedTheme } from "@/lib/theme";

export function SettingsAppearanceSection() {
  const { locale, setLocale } = useLocale();
  const { settings, setThemeMode, setDefaultTelemetryExpanded } = useTickLabSettings();
  const resolvedTheme = useResolvedTheme();
  const isJa = locale === "ja";

  const themeOptions: ReadonlyArray<{
    mode: ThemeMode;
    title: string;
    desc: string;
    icon: typeof Sun;
  }> = [
    {
      mode: "system",
      title: isJa ? "システムと同期" : "Sync with system",
      desc: isJa ? "OS の外観設定に自動追従します。" : "Match your operating system appearance.",
      icon: Monitor,
    },
    {
      mode: "light",
      title: isJa ? "ライト" : "Light",
      desc: isJa ? "高コントラストな白ベースの標準テーマ。" : "High-contrast crisp light workspace.",
      icon: Sun,
    },
    {
      mode: "dark",
      title: isJa ? "ダーク" : "Dark",
      desc: isJa
        ? "暗所や長時間レビュー向けの高コントラストなダーク配色。"
        : "High-contrast dark palette tuned for extended curation sessions.",
      icon: Moon,
    },
  ];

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
              {isJa ? "テーマモード" : "Theme mode"}
            </h2>
            {settings.themeMode === "system" && (
              <span className="font-mono text-xs text-neutral-500 dark:text-neutral-400">
                {isJa
                  ? `現在のシステム適用: ${resolvedTheme === "dark" ? "ダーク" : "ライト"}`
                  : `System active: ${resolvedTheme === "dark" ? "Dark" : "Light"}`}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {isJa
              ? "TickLab の表示テーマを選択します。設定はブラウザに保存され、全画面へ即座に反映されます。"
              : "Choose how TickLab looks. Preference is saved in your browser and applied immediately."}
          </p>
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
            {isJa ? "密度・レイアウト" : "Density & Layout"}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {isJa
              ? "キュレーションスタジオを開いた際の初期レイアウトを設定します。"
              : "Configure default panel layout when opening Curation Studio."}
          </p>
        </div>

        <div className="space-y-3">
          <div className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
            {isJa
              ? "タイムライン波形グラフの初期状態"
              : "Initial state of timeline telemetry graph"}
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
                  {isJa ? "展開（デフォルト表示）" : "Expanded"}
                </span>
                {settings.defaultTelemetryExpanded && (
                  <Check
                    className="h-4 w-4 text-[#0a4c95] dark:text-blue-400"
                    strokeWidth={2.25}
                  />
                )}
              </div>
              <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "スタジオを開いた直後から状態・アクション波形グラフを表示します。"
                  : "Show state and action telemetry waveforms immediately on open."}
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
                  {isJa ? "折りたたみ（映像優先）" : "Collapsed (video focus)"}
                </span>
                {!settings.defaultTelemetryExpanded && (
                  <Check
                    className="h-4 w-4 text-[#0a4c95] dark:text-blue-400"
                    strokeWidth={2.25}
                  />
                )}
              </div>
              <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "波形グラフを閉じた状態で開き、カメラ映像領域を最大化します。"
                  : "Start with telemetry collapsed to maximize camera viewport height."}
              </p>
            </button>
          </div>
        </div>
      </section>

      {/* Interface language */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {isJa ? "表示言語" : "Language"}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Globe className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
          {SUPPORTED_LOCALES.map((item) => {
            const active = locale === item.code;
            return (
              <button
                key={item.code}
                type="button"
                onClick={() => setLocale(item.code)}
                className={`h-9 rounded border px-4 text-sm font-semibold transition-colors duration-100 ${
                  active
                    ? "border-[#0a4c95] bg-[#0a4c95] text-white dark:border-blue-600 dark:bg-blue-600"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
