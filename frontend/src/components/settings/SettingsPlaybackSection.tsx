import { Switch } from "@/components/ui/switch";
import { formatMessage, useLocale } from "@/lib/i18n";
import {
  SUPPORTED_FRAME_SKIP_STEPS,
  SUPPORTED_PLAYBACK_RATES,
  useRovonSettings,
} from "@/lib/settings";

export function SettingsPlaybackSection() {
  const { messages } = useLocale();
  const p = messages.settings.playback;
  const {
    settings,
    setAutoPlay,
    setDefaultPlaybackRate,
    setFrameSkipStep,
    setShowDeleted,
    setConfirmBeforeDelete,
    setShowPresenceViewers,
    setShowConflictModal,
  } = useRovonSettings();

  const shortcuts: ReadonlyArray<{ keys: string; action: string }> = [
    { keys: "Space", action: p.shortcutPlayPause },
    { keys: "← / →", action: p.shortcutStepFrame },
    {
      keys: "Shift + ← / →",
      action: formatMessage(p.shortcutSkipFrames, { frames: settings.frameSkipStep }),
    },
    { keys: "↑ / ↓", action: p.shortcutSwitchEpisode },
    { keys: "I / O", action: p.shortcutTrim },
    { keys: "S", action: p.shortcutSplit },
    { keys: "Del / ⌫", action: p.shortcutDelete },
    { keys: "Ctrl / ⌘ + Z", action: p.shortcutUndo },
    { keys: "Ctrl + Y / ⌘⇧Z", action: p.shortcutRedo },
  ];

  return (
    <div className="space-y-8">
      {/* Playback */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {p.playbackTitle}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{p.playbackDesc}</p>
        </div>

        <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-900">
          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {p.autoPlayTitle}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {p.autoPlayDesc}
              </p>
            </div>
            <Switch checked={settings.autoPlay} onCheckedChange={setAutoPlay} />
          </label>

          <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {p.defaultRateTitle}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {p.defaultRateDesc}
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
                {p.frameSkipTitle}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {p.frameSkipDesc}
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
            {p.curationTitle}
          </h2>
        </div>

        <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-white dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-900">
          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {p.showDeletedTitle}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {p.showDeletedDesc}
              </p>
            </div>
            <Switch checked={settings.showDeleted} onCheckedChange={setShowDeleted} />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {p.confirmDeleteTitle}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {p.confirmDeleteDesc}
              </p>
            </div>
            <Switch
              checked={settings.confirmBeforeDelete}
              onCheckedChange={setConfirmBeforeDelete}
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {p.showPresenceViewersTitle}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {p.showPresenceViewersDesc}
              </p>
            </div>
            <Switch
              checked={settings.showPresenceViewers}
              onCheckedChange={setShowPresenceViewers}
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-4 px-5 py-4 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
            <div>
              <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                {p.showConflictModalTitle}
              </div>
              <p className="mt-0.5 text-xs text-neutral-600 dark:text-neutral-400">
                {p.showConflictModalDesc}
              </p>
            </div>
            <Switch
              checked={settings.showConflictModal}
              onCheckedChange={setShowConflictModal}
            />
          </label>
        </div>
      </section>

      {/* Keyboard shortcuts reference */}
      <section className="space-y-4">
        <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {p.shortcutsTitle}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{p.shortcutsDesc}</p>
        </div>

        <div className="overflow-hidden rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <table className="w-full border-collapse text-left text-sm">
            <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              <tr>
                <th className="w-48 px-5 py-2.5">{p.colShortcut}</th>
                <th className="px-5 py-2.5">{p.colAction}</th>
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
                  <td className="px-5 py-3 text-sm text-neutral-700 dark:text-neutral-300">
                    {item.action}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
