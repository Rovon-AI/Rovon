"use client";

import { Switch } from "@/components/ui/switch";
import { useLocale } from "@/lib/i18n";
import {
  SUPPORTED_FRAME_SKIP_STEPS,
  SUPPORTED_PLAYBACK_RATES,
  useTickLabSettings,
} from "@/lib/settings";

export function SettingsPlaybackSection() {
  const { locale } = useLocale();
  const isJa = locale === "ja";
  const {
    settings,
    setAutoPlay,
    setDefaultPlaybackRate,
    setFrameSkipStep,
    setShowDeleted,
    setConfirmBeforeDelete,
  } = useTickLabSettings();

  const shortcuts: ReadonlyArray<{ keys: string; action: string }> = isJa
    ? [
        { keys: "Space", action: "再生 / 一時停止" },
        { keys: "← / →", action: "1 フレーム戻る / 進む" },
        {
          keys: "Shift + ← / →",
          action: `${settings.frameSkipStep} フレーム戻る / 進む（下のスキップ幅と連動）`,
        },
        { keys: "↑ / ↓", action: "前のエピソード / 次のエピソード" },
        { keys: "I / O", action: "現在フレームで Trim In / Out" },
        { keys: "S", action: "現在フレームでエピソードを分割（Split）" },
        { keys: "Del / ⌫", action: "選択中のエピソードを論理削除" },
        { keys: "Ctrl / ⌘ + Z", action: "キュレーション操作を元に戻す（Undo）" },
        { keys: "Ctrl + Y / ⌘⇧Z", action: "キュレーション操作をやり直す（Redo）" },
      ]
    : [
        { keys: "Space", action: "Play / Pause" },
        { keys: "← / →", action: "Step backward / forward 1 frame" },
        {
          keys: "Shift + ← / →",
          action: `Skip backward / forward ${settings.frameSkipStep} frames`,
        },
        { keys: "↑ / ↓", action: "Previous / Next episode" },
        { keys: "I / O", action: "Trim In / Out at current frame" },
        { keys: "S", action: "Split episode at current frame" },
        { keys: "Del / ⌫", action: "Soft-delete selected episode" },
        { keys: "Ctrl / ⌘ + Z", action: "Undo curation edit" },
        { keys: "Ctrl + Y / ⌘⇧Z", action: "Redo curation edit" },
      ];

  return (
    <div className="space-y-8">
      {/* Playback */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {isJa ? "再生設定" : "Playback"}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {isJa
              ? "変更内容はブラウザに自動保存され、キュレーションスタジオへ即座に反映されます。"
              : "Changes save automatically and take effect immediately in Curation Studio."}
          </p>
        </div>

        <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-900">
          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {isJa ? "エピソード選択時に自動再生（Autoplay）" : "Autoplay on episode select"}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "サイドバーやキーボードでエピソードを切り替えたときに自動再生を開始します。"
                  : "Automatically begin playback whenever you switch episodes."}
              </p>
            </div>
            <Switch checked={settings.autoPlay} onCheckedChange={setAutoPlay} />
          </label>

          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {isJa ? "デフォルト再生速度" : "Default playback speed"}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "スタジオ起動時の基準再生速度を選択します。"
                  : "Initial playback rate used when opening Curation Studio."}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {SUPPORTED_PLAYBACK_RATES.map((rate) => {
                const active = settings.defaultPlaybackRate === rate;
                return (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => setDefaultPlaybackRate(rate)}
                    className={`h-8 min-w-[56px] rounded border px-3 font-mono text-xs font-semibold tabular-nums transition-colors duration-100 ${
                      active
                        ? "border-[#0a4c95] bg-[#0a4c95] text-white dark:border-blue-600 dark:bg-blue-600"
                        : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
                    }`}
                  >
                    {rate === 1 ? "1.0x" : `${rate}x`}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {isJa ? "コマ送りスキップ幅（Shift + ← / →）" : "Frame skip step (Shift + ← / →)"}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "Shift キーを押しながら左右矢印を押したときにスキップするフレーム数です。"
                  : "Number of frames jumped when holding Shift with Left/Right arrow keys."}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {SUPPORTED_FRAME_SKIP_STEPS.map((step) => {
                const active = settings.frameSkipStep === step;
                return (
                  <button
                    key={step}
                    type="button"
                    onClick={() => setFrameSkipStep(step)}
                    className={`h-8 min-w-[64px] rounded border px-3 font-mono text-xs font-semibold tabular-nums transition-colors duration-100 ${
                      active
                        ? "border-[#0a4c95] bg-[#0a4c95] text-white dark:border-blue-600 dark:bg-blue-600"
                        : "border-neutral-300 bg-white text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
                    }`}
                  >
                    {step}f
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Curation */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {isJa ? "キュレーション編集" : "Curation"}
          </h2>
        </div>

        <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-900">
          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {isJa ? "論理削除済みエピソードをデフォルト表示" : "Show soft-deleted episodes by default"}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "オフにすると削除済みエピソードを一覧から隠し、有効なエピソードだけに集中できます。"
                  : "Hide soft-deleted episodes in the sidebar to focus on active episodes."}
              </p>
            </div>
            <Switch checked={settings.showDeleted} onCheckedChange={setShowDeleted} />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {isJa ? "削除時の確認ダイアログを表示" : "Show confirmation dialog before deleting"}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {isJa
                  ? "オフにするとキーボードやボタンからワンアクションで高速に論理削除できます（Undo 可）。"
                  : "Turn off for rapid one-key soft-deletion while curating large datasets (Undo still available)."}
              </p>
            </div>
            <Switch
              checked={settings.confirmBeforeDelete}
              onCheckedChange={setConfirmBeforeDelete}
            />
          </label>
        </div>
      </section>

      {/* Keyboard shortcuts reference */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {isJa ? "キーボードショートカット" : "Keyboard shortcuts"}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {isJa
              ? "キュレーションスタジオで利用できるキーボード操作一覧です。"
              : "Keyboard shortcuts active inside Curation Studio."}
          </p>
        </div>

        <div className="overflow-hidden rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              <tr>
                <th className="w-48 px-5 py-2.5">{isJa ? "キー" : "Shortcut"}</th>
                <th className="px-5 py-2.5">{isJa ? "動作" : "Action"}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {shortcuts.map((item) => (
                <tr key={item.keys}>
                  <td className="px-5 py-3">
                    <kbd className="rounded border border-neutral-300 bg-neutral-50 px-2 py-0.5 font-mono text-xs font-semibold text-neutral-900 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                      {item.keys}
                    </kbd>
                  </td>
                  <td className="px-5 py-3 text-sm text-neutral-700 dark:text-neutral-300">{item.action}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
