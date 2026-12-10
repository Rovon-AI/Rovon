"use client";

import { Check, Globe, Monitor, Moon, Sun } from "lucide-react";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { SUPPORTED_LOCALES, useLocale } from "@/lib/i18n";
import { useTickLabSettings, type ThemeMode } from "@/lib/settings";

export function SettingsAppearanceSection() {
  const { locale, setLocale } = useLocale();
  const { settings, setThemeMode, setDefaultTelemetryExpanded } = useTickLabSettings();
  const isJa = locale === "ja";

  const themeOptions: ReadonlyArray<{
    mode: ThemeMode;
    title: string;
    desc: string;
    icon: typeof Sun;
    previewBg: string;
    previewBar: string;
    previewBlock: string;
  }> = [
    {
      mode: "system",
      title: isJa ? "システムと同期" : "Sync with system",
      desc: isJa ? "OS の外観設定に自動追従します。" : "Match your operating system appearance.",
      icon: Monitor,
      previewBg: "bg-neutral-100",
      previewBar: "bg-neutral-300",
      previewBlock: "bg-white border-neutral-300",
    },
    {
      mode: "light",
      title: isJa ? "ライト" : "Light",
      desc: isJa ? "高コントラストな白ベースの標準テーマ。" : "High-contrast crisp light workspace.",
      icon: Sun,
      previewBg: "bg-white",
      previewBar: "bg-neutral-200",
      previewBlock: "bg-neutral-50 border-neutral-200",
    },
    {
      mode: "dark",
      title: isJa ? "ダーク" : "Dark",
      desc: isJa ? "暗所や長時間レビュー向け配色（順次拡張中）。" : "Low-glare dark palette (rollout in progress).",
      icon: Moon,
      previewBg: "bg-neutral-900",
      previewBar: "bg-neutral-700",
      previewBlock: "bg-neutral-800 border-neutral-700",
    },
  ];

  return (
    <div className="space-y-8">
      {/* Theme mode */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950">
            {isJa ? "テーマモード" : "Theme mode"}
          </h2>
          <p className="mt-1 text-sm text-neutral-600">
            {isJa
              ? "TickLab の表示テーマを選択します。設定はブラウザに保存されます。"
              : "Choose how TickLab looks. Preference is persisted in your browser."}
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
                onClick={() => setThemeMode(option.mode)}
                className={`flex flex-col overflow-hidden rounded border text-left transition-colors duration-100 ${
                  selected
                    ? "border-[#0a4c95] ring-1 ring-[#0a4c95]"
                    : "border-neutral-200 hover:border-neutral-400"
                }`}
              >
                {/* Mini wireframe preview */}
                <div className={`h-20 w-full border-b border-neutral-200 p-3 ${option.previewBg}`}>
                  <div className={`h-2.5 w-16 rounded-xs ${option.previewBar}`} />
                  <div className="mt-2.5 grid grid-cols-3 gap-1.5">
                    <div className={`h-8 rounded-xs border ${option.previewBlock}`} />
                    <div className={`col-span-2 h-8 rounded-xs border ${option.previewBlock}`} />
                  </div>
                </div>

                <div className="flex flex-1 flex-col justify-between bg-white p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-sm font-bold text-neutral-950">
                      <Icon className="h-4 w-4 text-neutral-600" strokeWidth={1.75} />
                      <span>{option.title}</span>
                      {option.mode !== "light" && <UnimplementedBadge compact />}
                    </span>
                    {selected && (
                      <Check className="h-4 w-4 text-[#0a4c95]" strokeWidth={2.25} />
                    )}
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-neutral-600">{option.desc}</p>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Density / Layout */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950">
            {isJa ? "密度・レイアウト" : "Density & Layout"}
          </h2>
          <p className="mt-1 text-sm text-neutral-600">
            {isJa
              ? "キュレーションスタジオを開いた際の初期レイアウトを設定します。"
              : "Configure default panel layout when opening Curation Studio."}
          </p>
        </div>

        <div className="space-y-3">
          <div className="text-sm font-semibold text-neutral-900">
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
                  ? "border-[#0a4c95] bg-blue-50/40 ring-1 ring-[#0a4c95]"
                  : "border-neutral-200 bg-white hover:border-neutral-400"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-neutral-950">
                  {isJa ? "展開（デフォルト表示）" : "Expanded"}
                </span>
                {settings.defaultTelemetryExpanded && (
                  <Check className="h-4 w-4 text-[#0a4c95]" strokeWidth={2.25} />
                )}
              </div>
              <p className="mt-1 text-xs text-neutral-600">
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
                  ? "border-[#0a4c95] bg-blue-50/40 ring-1 ring-[#0a4c95]"
                  : "border-neutral-200 bg-white hover:border-neutral-400"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-bold text-neutral-950">
                  {isJa ? "折りたたみ（映像優先）" : "Collapsed (video focus)"}
                </span>
                {!settings.defaultTelemetryExpanded && (
                  <Check className="h-4 w-4 text-[#0a4c95]" strokeWidth={2.25} />
                )}
              </div>
              <p className="mt-1 text-xs text-neutral-600">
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
        <div className="border-b border-neutral-200 pb-3">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950">
            {isJa ? "表示言語" : "Language"}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <Globe className="h-4 w-4 text-neutral-500" strokeWidth={1.75} />
          {SUPPORTED_LOCALES.map((item) => {
            const active = locale === item.code;
            return (
              <button
                key={item.code}
                type="button"
                onClick={() => setLocale(item.code)}
                className={`h-9 rounded border px-4 text-sm font-semibold transition-colors duration-100 ${
                  active
                    ? "border-[#0a4c95] bg-[#0a4c95] text-white"
                    : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50"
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
