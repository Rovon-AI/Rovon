import { HelpCircle, LogOut, RotateCcw, Settings } from "lucide-react";
import { Link } from "react-router";
import { ThemeModeControl } from "@/components/ThemeModeControl";
import { UserAvatar } from "@/components/UserAvatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useLocale } from "@/lib/i18n";
import type { AuthSession } from "@/types/rovon";

const KEYBOARD_SHORTCUT_ITEMS: ReadonlyArray<{ keys: string; action: string }> = [
  { keys: "Space", action: "Play / Pause" },
  { keys: "← / →", action: "Step backward / forward 1 frame" },
  { keys: "↑ / ↓", action: "Previous / Next episode" },
  { keys: "I / O", action: "Trim In / Out at current frame" },
  { keys: "S", action: "Split episode at current frame" },
  { keys: "B", action: "Add subtask boundary at current frame" },
  { keys: "[ / ]", action: "Jump to previous / next subtask boundary" },
  { keys: "Del / ⌫", action: "Mark episode deleted" },
  { keys: "Ctrl / ⌘ + Z", action: "Undo curation edit" },
  { keys: "Ctrl + Y / ⌘⇧Z", action: "Redo curation edit" },
];

export function ShortcutsPopover() {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="icon"
            title="Keyboard shortcuts"
            aria-label="Keyboard shortcuts"
            className="h-7 w-7 rounded border-neutral-200 bg-white text-neutral-600 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          />
        }
      >
        <HelpCircle className="h-3.5 w-3.5" strokeWidth={1.75} />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(92vw,18rem)] rounded-md border border-neutral-200 bg-white p-3 shadow-md dark:border-neutral-800 dark:bg-neutral-900"
      >
        <PopoverHeader className="border-b border-neutral-100 pb-2 dark:border-neutral-800">
          <PopoverTitle className="text-xs font-semibold text-neutral-700 dark:text-neutral-200">
            Keyboard shortcuts
          </PopoverTitle>
        </PopoverHeader>
        <div className="space-y-1.5 pt-2">
          {KEYBOARD_SHORTCUT_ITEMS.map((item) => (
            <div
              key={item.keys}
              className="flex items-center justify-between gap-3 text-xs"
            >
              <span className="text-neutral-600 dark:text-neutral-300">{item.action}</span>
              <kbd className="shrink-0 rounded-sm bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                {item.keys}
              </kbd>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface StudioSettingsPopoverProps {
  autoPlay: boolean;
  showDeleted: boolean;
  showPresenceViewers: boolean;
  showConflictModal: boolean;
  canDeleteDataset?: boolean;
  onToggleAutoPlay: (checked: boolean) => void;
  onToggleShowDeleted: (checked: boolean) => void;
  onToggleShowPresenceViewers?: (checked: boolean) => void;
  onToggleShowConflictModal?: (checked: boolean) => void;
  onOpenResetDataset?: () => void;
}

export function StudioSettingsPopover({
  autoPlay,
  showDeleted,
  showPresenceViewers,
  showConflictModal,
  canDeleteDataset = false,
  onToggleAutoPlay,
  onToggleShowDeleted,
  onToggleShowPresenceViewers,
  onToggleShowConflictModal,
  onOpenResetDataset,
}: StudioSettingsPopoverProps) {
  const { messages } = useLocale();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="icon"
            title="Viewer settings"
            aria-label="Viewer settings"
            className="h-7 w-7 rounded-md border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          />
        }
      >
        <Settings className="h-3.5 w-3.5" strokeWidth={1.75} />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(92vw,18rem)] rounded-md border border-neutral-200 bg-white p-3 shadow-md dark:border-neutral-800 dark:bg-neutral-900"
      >
        <PopoverHeader className="border-b border-neutral-100 pb-2 dark:border-neutral-800">
          <PopoverTitle className="text-xs font-semibold text-neutral-700 dark:text-neutral-200">
            Studio settings
          </PopoverTitle>
        </PopoverHeader>

        <div className="space-y-3 py-2">
          <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-zinc-700 dark:text-neutral-200">
            <span>Autoplay on select</span>
            <Switch checked={autoPlay} onCheckedChange={onToggleAutoPlay} />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-zinc-700 dark:text-neutral-200">
            <span>Show deleted episodes</span>
            <Switch checked={showDeleted} onCheckedChange={onToggleShowDeleted} />
          </label>

          {onToggleShowPresenceViewers && (
            <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-zinc-700 dark:text-neutral-200">
              <span>{messages.studio.collaboration.showViewersLabel}</span>
              <Switch
                checked={showPresenceViewers}
                onCheckedChange={onToggleShowPresenceViewers}
              />
            </label>
          )}

          {onToggleShowConflictModal && (
            <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-zinc-700 dark:text-neutral-200">
              <span>{messages.studio.collaboration.showConflictModalLabel}</span>
              <Switch
                checked={showConflictModal}
                onCheckedChange={onToggleShowConflictModal}
              />
            </label>
          )}
        </div>

        {canDeleteDataset && onOpenResetDataset && (
          <div className="border-t border-zinc-100 py-2 dark:border-neutral-800">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenResetDataset}
              className="h-8 w-full justify-start gap-2 rounded border-rose-200 bg-rose-50/60 text-xs font-medium text-rose-700 hover:bg-rose-100 hover:text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-950/70"
            >
              <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
              <span>{messages.studio.reset.datasetMenuLabel}</span>
            </Button>
          </div>
        )}

        <div className="border-t border-zinc-100 pt-2 dark:border-neutral-800">
          <Link
            to="/settings?section=playback"
            className="block rounded px-2 py-1.5 text-center text-xs font-semibold text-[#0a4c95] transition-colors duration-100 hover:bg-neutral-100 dark:text-blue-400 dark:hover:bg-neutral-800"
          >
            All settings...
          </Link>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface StudioAccountPopoverProps {
  authSession: AuthSession;
  isLoggingOut: boolean;
  logoutError: string;
  onLogout: () => void;
}

export function StudioAccountPopover({
  authSession,
  isLoggingOut,
  logoutError,
  onLogout,
}: StudioAccountPopoverProps) {
  const { messages } = useLocale();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            title={`${authSession.user.display_name} (@${authSession.user.username})`}
            aria-label={`${messages.account.menuTitle}: ${authSession.user.display_name} (@${authSession.user.username})`}
            className="relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full p-0 outline-none transition-colors duration-100 hover:ring-2 hover:ring-zinc-300 focus-visible:ring-2 focus-visible:ring-[#0a4c95] dark:hover:ring-neutral-600 dark:focus-visible:ring-blue-500"
          />
        }
      >
        <UserAvatar
          displayName={authSession.user.display_name}
          username={authSession.user.username}
          avatarUrl={authSession.user.avatar_url}
          size="sm"
        />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[min(92vw,16rem)] rounded-md border border-neutral-200 bg-white p-3 shadow-md dark:border-neutral-800 dark:bg-neutral-900"
      >
        <PopoverHeader className="border-b border-neutral-100 pb-2 dark:border-neutral-800">
          <PopoverTitle className="text-xs font-semibold text-neutral-700 dark:text-neutral-200">
            {messages.account.menuTitle}
          </PopoverTitle>
        </PopoverHeader>

        <div className="space-y-2.5 py-2.5">
          <div className="flex items-start gap-2.5">
            <UserAvatar
              displayName={authSession.user.display_name}
              username={authSession.user.username}
              avatarUrl={authSession.user.avatar_url}
              size="md"
            />
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <p className="truncate text-xs font-semibold text-neutral-900 dark:text-neutral-50">
                  {authSession.user.display_name}
                </p>
                {authSession.auth_mode === "dev" ? (
                  <Badge
                    variant="secondary"
                    className="shrink-0 bg-amber-500/10 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
                  >
                    {messages.account.devModeBadge}
                  </Badge>
                ) : (
                  <Badge variant="secondary" className="shrink-0">
                    {authSession.user.role}
                  </Badge>
                )}
              </div>
              <p className="truncate font-mono text-xs text-zinc-500 dark:text-neutral-400">
                @{authSession.user.username}
              </p>
              {authSession.user.email && (
                <p className="truncate text-xs text-zinc-600 dark:text-neutral-300">
                  {authSession.user.email}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1.5 border-t border-zinc-100 pt-2 dark:border-neutral-800">
            <div className="text-xs text-zinc-600 dark:text-neutral-400">
              {messages.common.themeLabel}
            </div>
            <ThemeModeControl compact className="w-full" />
          </div>

          {logoutError && (
            <p
              role="alert"
              className="rounded-md border border-rose-200 bg-rose-50 px-2 py-1.5 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
            >
              {logoutError}
            </p>
          )}

          <Link
            to="/settings"
            className="flex h-8 w-full items-center justify-center gap-1.5 rounded border border-zinc-200 bg-white text-xs font-medium text-zinc-700 transition-colors duration-100 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            <Settings className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>{messages.nav.settings}</span>
          </Link>

          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isLoggingOut}
            onClick={onLogout}
            className="h-8 w-full justify-center gap-1.5 rounded-md border-zinc-200 bg-white text-xs text-zinc-700 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            <LogOut className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>
              {isLoggingOut ? messages.account.loggingOut : messages.account.logout}
            </span>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
