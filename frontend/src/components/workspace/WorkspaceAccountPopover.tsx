import { BookOpen, LogOut, Settings } from "lucide-react";
import { Link } from "react-router";
import { ThemeModeControl } from "@/components/ThemeModeControl";
import { UserAvatar } from "@/components/UserAvatar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useLocale } from "@/lib/i18n";
import type { AuthSession } from "@/types/rovon";

interface WorkspaceAccountPopoverProps {
  authSession: AuthSession;
  isLoggingOut: boolean;
  onShowTutorial: () => void;
  onLogout: () => void;
}

export function WorkspaceAccountPopover({
  authSession,
  isLoggingOut,
  onShowTutorial,
  onLogout,
}: WorkspaceAccountPopoverProps) {
  const { messages } = useLocale();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            title={`${authSession.user.display_name} (@${authSession.user.username})`}
            aria-label={`${messages.account.menuTitle}: ${authSession.user.display_name} (@${authSession.user.username})`}
            className="relative flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full p-0 outline-none transition-colors duration-100 hover:ring-2 hover:ring-neutral-300 focus-visible:ring-2 focus-visible:ring-[#0a4c95] dark:hover:ring-neutral-600 dark:focus-visible:ring-blue-500"
          />
        }
      >
        <UserAvatar
          displayName={authSession.user.display_name}
          username={authSession.user.username}
          avatarUrl={authSession.user.avatar_url}
          size="md"
        />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-64 rounded-md border-neutral-200 p-3.5 shadow-md dark:border-neutral-800 dark:bg-neutral-900"
      >
        <div className="space-y-3">
          <div className="flex items-start gap-2.5 border-b border-neutral-200 pb-3 dark:border-neutral-800">
            <UserAvatar
              displayName={authSession.user.display_name}
              username={authSession.user.username}
              avatarUrl={authSession.user.avatar_url}
              size="md"
            />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-sm font-semibold text-neutral-950 dark:text-neutral-50">
                  {authSession.user.display_name}
                </span>
                {authSession.user.is_dev_account && (
                  <span className="shrink-0 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200">
                    {messages.account.devModeBadge}
                  </span>
                )}
              </div>
              <div className="truncate font-mono text-xs text-neutral-500 dark:text-neutral-400">
                @{authSession.user.username}
              </div>
              {authSession.user.email && (
                <div className="truncate text-xs text-neutral-600 dark:text-neutral-300">
                  {authSession.user.email}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
              {messages.common.themeLabel}
            </div>
            <ThemeModeControl className="w-full" />
          </div>

          <div className="flex flex-col gap-1 border-t border-neutral-200 pt-2 dark:border-neutral-800">
            <Link
              to="/settings"
              className="flex h-9 w-full items-center gap-2.5 rounded px-2.5 text-left text-sm font-medium text-neutral-800 transition-colors duration-100 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <Settings className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
              <span>{messages.nav.settings}</span>
            </Link>

            <button
              type="button"
              onClick={onShowTutorial}
              className="flex h-9 w-full items-center gap-2.5 rounded px-2.5 text-left text-sm font-medium text-neutral-800 transition-colors duration-100 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <BookOpen className="h-4 w-4 text-neutral-500 dark:text-neutral-400" strokeWidth={1.75} />
              <span>{messages.nav.showTutorial}</span>
            </button>

            <button
              type="button"
              disabled={isLoggingOut}
              onClick={onLogout}
              className="flex h-9 w-full items-center gap-2.5 rounded px-2.5 text-left text-sm font-medium text-rose-700 transition-colors duration-100 hover:bg-rose-50 disabled:opacity-50 dark:text-rose-400 dark:hover:bg-rose-950/50"
            >
              <LogOut className="h-4 w-4" strokeWidth={1.75} />
              <span>
                {isLoggingOut ? messages.account.loggingOut : messages.account.logout}
              </span>
            </button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
