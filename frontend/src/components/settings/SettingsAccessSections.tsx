import { LogOut, MonitorSmartphone } from "lucide-react";
import { UnimplementedBadge } from "@/components/UnimplementedBadge";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import type { AuthSession } from "@/types/rovon";

function formatDateTime(iso: string): string {
  if (!iso) {
    return "—";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

interface SettingsSessionsSectionProps {
  authSession: AuthSession;
  isLoggingOut: boolean;
  onLogout: () => Promise<void>;
}

export function SettingsSessionsSection({
  authSession,
  isLoggingOut,
  onLogout,
}: SettingsSessionsSectionProps) {
  const { messages } = useLocale();
  const s = messages.settings.sessions;

  return (
    <div className="space-y-6">
      <div className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
          {s.title}
        </h2>
        <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">{s.description}</p>
      </div>

      <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
            <tr>
              <th className="px-5 py-3">{s.colDeviceMode}</th>
              <th className="px-4 py-3">{s.colIp}</th>
              <th className="px-4 py-3">{s.colLastActive}</th>
              <th className="px-4 py-3">{s.colExpires}</th>
              <th className="px-5 py-3 text-right">{s.colAction}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
            <tr>
              <td className="px-5 py-3.5">
                <div className="flex items-center gap-2.5">
                  <MonitorSmartphone className="h-4 w-4 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-neutral-950 dark:text-neutral-100">
                        {s.currentBrowser}
                      </span>
                      <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800 ring-1 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-800/80">
                        {s.currentBadge}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-neutral-500 dark:text-neutral-400">
                      auth_mode: {authSession.auth_mode}
                    </div>
                  </div>
                </div>
              </td>
              <td className="px-4 py-3.5 font-mono text-xs text-neutral-600 tabular-nums dark:text-neutral-400">—</td>
              <td className="px-4 py-3.5 font-mono text-xs text-neutral-700 tabular-nums dark:text-neutral-300">
                {formatDateTime(authSession.user.last_login_at ?? authSession.user.created_at)}
              </td>
              <td className="px-4 py-3.5 font-mono text-xs text-neutral-700 tabular-nums dark:text-neutral-300">
                {formatDateTime(authSession.expires_at)}
              </td>
              <td className="px-5 py-3.5 text-right">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isLoggingOut}
                  onClick={() => void onLogout()}
                  className="h-8 gap-1.5 rounded border-rose-300 bg-white px-3 text-xs font-semibold text-rose-700 hover:bg-rose-50 dark:border-rose-800 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/60"
                >
                  <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>{s.signOut}</span>
                </Button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded border border-neutral-200 bg-neutral-50 px-4 py-3 text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
        <UnimplementedBadge compact />
        <span>{s.unimplementedNotice}</span>
      </div>
    </div>
  );
}
