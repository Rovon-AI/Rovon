"use client";

import {
  Globe,
  HelpCircle,
  LogOut,
  PanelLeft,
  PanelRight,
  Redo2,
  RefreshCw,
  Settings,
  Undo2,
  User,
  Users,
} from "lucide-react";
import { memo } from "react";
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
import { SUPPORTED_LOCALES, useLocale, type Locale } from "@/lib/i18n";
import type {
  AuthSession,
  DatasetSummary,
  EditHistoryState,
  TeamSummary,
} from "@/types/ticklab";

interface HeaderBarProps {
  teams: TeamSummary[];
  selectedTeamId: string;
  canEdit: boolean;
  canImport: boolean;
  datasets: DatasetSummary[];
  selectedDatasetId: string;
  selectedEpisodeIndex: number | null;
  selectedEpisodeDeleted: boolean;
  errorMessage: string;
  isScanning: boolean;
  isMutating: boolean;
  history: EditHistoryState | null;
  showLeftPane: boolean;
  showRightPane: boolean;
  isLeftDrawerOpen?: boolean;
  isRightDrawerOpen?: boolean;
  showDeleted: boolean;
  confirmBeforeDelete: boolean;
  autoPlay: boolean;
  authSession: AuthSession;
  isLoggingOut?: boolean;
  logoutError?: string;
  onSelectTeam: (teamId: string) => void;
  onOpenTeamModal: () => void;
  onSelectDataset: (datasetId: string) => void;
  onRescan: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleLeftPane: () => void;
  onToggleRightPane: () => void;
  onToggleLeftDrawer?: () => void;
  onToggleRightDrawer?: () => void;
  onToggleShowDeleted: (checked: boolean) => void;
  onToggleConfirmBeforeDelete: (checked: boolean) => void;
  onToggleAutoPlay: (checked: boolean) => void;
  onLogout: () => void;
}

const KEYBOARD_SHORTCUT_ITEMS: ReadonlyArray<{ keys: string; action: string }> = [
  { keys: "Space", action: "Play / Pause" },
  { keys: "← / →", action: "Step backward / forward 1 frame" },
  { keys: "↑ / ↓", action: "Previous / Next episode" },
  { keys: "I / O", action: "Trim In / Out at current frame" },
  { keys: "S", action: "Split episode at current frame" },
  { keys: "Del / ⌫", action: "Mark episode deleted" },
  { keys: "Ctrl / ⌘ + Z", action: "Undo curation edit" },
  { keys: "Ctrl + Y / ⌘⇧Z", action: "Redo curation edit" },
];

function HeaderBarInner({
  teams,
  selectedTeamId,
  canEdit,
  canImport,
  datasets,
  selectedDatasetId,
  selectedEpisodeIndex,
  selectedEpisodeDeleted,
  errorMessage,
  isScanning,
  isMutating,
  history,
  showLeftPane,
  showRightPane,
  isLeftDrawerOpen = false,
  isRightDrawerOpen = false,
  showDeleted,
  confirmBeforeDelete,
  autoPlay,
  authSession,
  isLoggingOut = false,
  logoutError = "",
  onSelectTeam,
  onOpenTeamModal,
  onSelectDataset,
  onRescan,
  onUndo,
  onRedo,
  onToggleLeftPane,
  onToggleRightPane,
  onToggleLeftDrawer,
  onToggleRightDrawer,
  onToggleShowDeleted,
  onToggleConfirmBeforeDelete,
  onToggleAutoPlay,
  onLogout,
}: HeaderBarProps) {
  const { locale, setLocale, messages } = useLocale();
  const canUndo = canEdit && Boolean(history?.can_undo) && !isMutating;
  const canRedo = canEdit && Boolean(history?.can_redo) && !isMutating;

  return (
    <header className="flex h-12 shrink-0 select-none items-center justify-between gap-2 border-b border-slate-200 bg-white px-2.5 sm:px-4">
      {/* Left: Mobile drawer trigger, Dataset selector & episode breadcrumb */}
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        <Button
          variant="outline"
          size="icon"
          onClick={onToggleLeftDrawer ?? onToggleLeftPane}
          title={isLeftDrawerOpen ? "Hide episode drawer" : "Show episode drawer"}
          aria-label="Toggle episodes drawer"
          aria-pressed={isLeftDrawerOpen}
          className={`inline-flex h-8 w-8 shrink-0 border-slate-200 lg:hidden ${
            isLeftDrawerOpen
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100"
              : "bg-white text-slate-600 hover:bg-slate-100"
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </Button>

        <span className="hidden text-sm font-semibold tracking-tight text-slate-900 sm:inline">
          TickLab
        </span>
        <span className="hidden text-slate-300 sm:inline">/</span>

        <select
          aria-label="Team selector"
          value={selectedTeamId}
          onChange={(event) => onSelectTeam(event.target.value)}
          className="min-w-0 max-w-[110px] cursor-pointer truncate rounded-md bg-slate-50 px-1.5 py-1 text-xs font-medium text-slate-800 outline-none ring-1 ring-slate-200 transition-colors hover:bg-slate-100 focus:bg-slate-100 sm:max-w-[160px] sm:px-2"
        >
          {teams.length === 0 ? (
            <option value="">No teams</option>
          ) : (
            teams.map((team) => {
              const tag = team.is_personal
                ? ` (${messages.team.personalTag})`
                : team.is_default
                  ? ` (${messages.team.defaultTag})`
                  : "";
              return (
                <option key={team.id} value={team.id}>
                  {team.name}
                  {tag}
                </option>
              );
            })
          )}
        </select>

        <Button
          variant="outline"
          size="icon"
          onClick={onOpenTeamModal}
          title={messages.team.manageButton}
          aria-label={messages.team.manageButton}
          className="h-7 w-7 shrink-0 border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
        >
          <Users className="h-3.5 w-3.5" />
        </Button>

        {!canEdit && (
          <Badge
            variant="outline"
            className="hidden border-amber-200 bg-amber-50 text-[11px] font-medium text-amber-800 sm:inline-flex"
          >
            {messages.team.readOnlyBadge}
          </Badge>
        )}

        <span className="hidden text-slate-300 sm:inline">/</span>

        <select
          aria-label="Dataset selector"
          value={selectedDatasetId}
          onChange={(event) => onSelectDataset(event.target.value)}
          className="min-w-0 max-w-[110px] cursor-pointer truncate rounded-md bg-transparent px-1.5 py-1 text-sm font-medium text-slate-900 outline-none transition-colors hover:bg-slate-100 focus:bg-slate-100 sm:max-w-[200px] sm:px-2 md:max-w-xs"
        >
          {datasets.length === 0 ? (
            <option value="">No datasets</option>
          ) : (
            datasets.map((dataset) => (
              <option key={dataset.id} value={dataset.id}>
                {dataset.name || dataset.id}
              </option>
            ))
          )}
        </select>

        {selectedEpisodeIndex !== null && (
          <>
            <span className="hidden text-slate-300 md:inline">/</span>
            <span className="hidden font-mono text-sm tabular-nums text-slate-500 md:inline">
              Episode #{selectedEpisodeIndex}
            </span>
            <span className="hidden shrink-0 font-mono text-xs tabular-nums text-slate-500 sm:inline md:hidden">
              #{selectedEpisodeIndex}
            </span>
            {selectedEpisodeDeleted && (
              <Badge
                variant="outline"
                className="hidden border-slate-300 bg-slate-100 text-slate-600 sm:inline-flex"
              >
                Deleted
              </Badge>
            )}
          </>
        )}
      </div>

      {/* Right: Error notice (isolated sibling so button bar never shifts), Undo/Redo, Rescan, Help, Settings, Panel toggles */}
      {errorMessage && (
        <span
          title={errorMessage}
          className="ml-auto hidden max-w-xs min-w-0 truncate rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs text-rose-700 md:inline-block"
        >
          {errorMessage}
        </span>
      )}

      <div className="flex shrink-0 items-center gap-1 sm:gap-1.5 md:gap-2">

        <div className="flex items-center gap-1 border-r border-slate-200 pr-1.5 sm:pr-2">
          <Button
            variant="outline"
            size="icon"
            onClick={onUndo}
            disabled={!canUndo}
            title={
              history?.undo_label
                ? `Undo: ${history.undo_label} (Ctrl/Cmd+Z)`
                : "Undo (Ctrl/Cmd+Z)"
            }
            aria-label="Undo edit"
            className="h-8 w-8 border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
          >
            <Undo2 className="h-4 w-4" />
          </Button>

          <Button
            variant="outline"
            size="icon"
            onClick={onRedo}
            disabled={!canRedo}
            title={
              history?.redo_label
                ? `Redo: ${history.redo_label} (Ctrl+Y / Cmd+Shift+Z)`
                : "Redo (Ctrl+Y / Cmd+Shift+Z)"
            }
            aria-label="Redo edit"
            className="h-8 w-8 border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
          >
            <Redo2 className="h-4 w-4" />
          </Button>
        </div>

        <Button
          variant="outline"
          size="sm"
          onClick={onRescan}
          disabled={isScanning || !canImport}
          title={isScanning ? "Rescanning..." : "Rescan datasets"}
          aria-label={isScanning ? "Rescanning datasets" : "Rescan datasets"}
          className="h-8 border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 hover:bg-slate-100 sm:min-w-[5.5rem] sm:px-2.5"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isScanning ? "animate-spin" : ""}`} />
          <span className="hidden sm:inline">{isScanning ? "Rescanning..." : "Rescan"}</span>
        </Button>

        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                size="icon"
                title="Keyboard shortcuts"
                aria-label="Keyboard shortcuts"
                className="hidden h-8 w-8 border-slate-200 bg-white text-slate-600 hover:bg-slate-100 md:inline-flex"
              />
            }
          >
            <HelpCircle className="h-4 w-4" />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-[min(92vw,20rem)] border border-slate-200 bg-white p-3">
            <PopoverHeader className="border-b border-slate-100 pb-2">
              <PopoverTitle className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Keyboard Shortcuts
              </PopoverTitle>
            </PopoverHeader>
            <div className="space-y-1.5 pt-2">
              {KEYBOARD_SHORTCUT_ITEMS.map((item) => (
                <div
                  key={item.keys}
                  className="flex items-center justify-between gap-3 text-xs"
                >
                  <span className="text-slate-600">{item.action}</span>
                  <kbd className="shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-700">
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </PopoverContent>
        </Popover>

        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                size="icon"
                title="Viewer settings"
                aria-label="Viewer settings"
                className="h-8 w-8 border-slate-200 bg-white text-slate-600 hover:bg-slate-100"
              />
            }
          >
            <Settings className="h-4 w-4" />
          </PopoverTrigger>
          <PopoverContent align="end" className="w-[min(92vw,18rem)] border border-slate-200 bg-white p-3">
            <PopoverHeader className="border-b border-slate-100 pb-2">
              <PopoverTitle className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Workspace Settings
              </PopoverTitle>
            </PopoverHeader>

            <div className="space-y-3 py-2">
              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-slate-700">
                <span>Autoplay on select</span>
                <Switch
                  checked={autoPlay}
                  onCheckedChange={onToggleAutoPlay}
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-slate-700">
                <span>Show deleted episodes</span>
                <Switch
                  checked={showDeleted}
                  onCheckedChange={onToggleShowDeleted}
                />
              </label>

              <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-slate-700">
                <span>Confirm before deleting</span>
                <Switch
                  checked={confirmBeforeDelete}
                  onCheckedChange={onToggleConfirmBeforeDelete}
                />
              </label>
            </div>
          </PopoverContent>
        </Popover>

        <Popover>
          <PopoverTrigger
            render={
              <Button
                variant="outline"
                size="sm"
                title={`Account: ${authSession.user.username}`}
                aria-label="Account menu"
                className="h-8 gap-1.5 border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 hover:bg-slate-100 sm:px-2.5"
              />
            }
          >
            <User className="h-3.5 w-3.5 text-slate-600" />
            <span className="hidden max-w-[96px] truncate sm:inline">
              {authSession.user.username}
            </span>
            {authSession.auth_mode === "dev" && (
              <Badge
                variant="outline"
                className="border-amber-300 bg-amber-50 px-1.5 py-0 text-xs font-semibold text-amber-800"
              >
                DEV
              </Badge>
            )}
          </PopoverTrigger>
          <PopoverContent align="end" className="w-[min(92vw,16rem)] border border-slate-200 bg-white p-3">
            <PopoverHeader className="border-b border-slate-100 pb-2">
              <PopoverTitle className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                {messages.account.menuTitle}
              </PopoverTitle>
            </PopoverHeader>

            <div className="space-y-2.5 py-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-xs font-semibold text-slate-900">
                    {authSession.user.display_name}
                  </p>
                  <p className="truncate font-mono text-xs text-slate-500">
                    @{authSession.user.username}
                  </p>
                </div>
                {authSession.auth_mode === "dev" ? (
                  <Badge
                    variant="outline"
                    className="shrink-0 border-amber-300 bg-amber-50 text-xs font-semibold text-amber-800"
                  >
                    {messages.account.devModeBadge}
                  </Badge>
                ) : (
                  <Badge
                    variant="outline"
                    className="shrink-0 border-slate-200 bg-slate-50 text-xs text-slate-600"
                  >
                    {authSession.user.role}
                  </Badge>
                )}
              </div>

              <label className="flex items-center justify-between gap-2 border-t border-slate-100 pt-2 text-xs text-slate-600">
                <span className="flex items-center gap-1.5">
                  <Globe className="h-3.5 w-3.5 text-slate-400" />
                  <span>{messages.account.languageLabel}</span>
                </span>
                <select
                  aria-label={messages.account.languageLabel}
                  value={locale}
                  onChange={(event) => setLocale(event.target.value as Locale)}
                  className="cursor-pointer rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-xs text-slate-700 outline-none"
                >
                  {SUPPORTED_LOCALES.map((item) => (
                    <option key={item.code} value={item.code}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>

              {logoutError && (
                <p
                  role="alert"
                  className="rounded border border-rose-200 bg-rose-50 px-2 py-1.5 text-xs text-rose-700"
                >
                  {logoutError}
                </p>
              )}

              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isLoggingOut}
                onClick={onLogout}
                className="h-8 w-full justify-center gap-1.5 border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>
                  {isLoggingOut
                    ? messages.account.loggingOut
                    : messages.account.logout}
                </span>
              </Button>
            </div>
          </PopoverContent>
        </Popover>

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleLeftPane}
          title={showLeftPane ? "Hide episode sidebar" : "Show episode sidebar"}
          aria-label="Toggle left panel"
          aria-pressed={showLeftPane}
          className={`hidden h-8 w-8 border-slate-200 lg:inline-flex ${
            showLeftPane
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100"
              : "bg-white text-slate-500 hover:bg-slate-100"
          }`}
        >
          <PanelLeft className="h-4 w-4" />
        </Button>

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleRightPane}
          title={showRightPane ? "Hide inspector pane" : "Show inspector pane"}
          aria-label="Toggle right panel"
          aria-pressed={showRightPane}
          className={`hidden h-8 w-8 border-slate-200 lg:inline-flex ${
            showRightPane
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100"
              : "bg-white text-slate-500 hover:bg-slate-100"
          }`}
        >
          <PanelRight className="h-4 w-4" />
        </Button>

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleRightDrawer ?? onToggleRightPane}
          title={isRightDrawerOpen ? "Hide inspector drawer" : "Show inspector drawer"}
          aria-label="Toggle inspector drawer"
          aria-pressed={isRightDrawerOpen}
          className={`inline-flex h-8 w-8 border-slate-200 lg:hidden ${
            isRightDrawerOpen
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100"
              : "bg-white text-slate-600 hover:bg-slate-100"
          }`}
        >
          <PanelRight className="h-4 w-4" />
        </Button>
      </div>
    </header>
  );
}

export const HeaderBar = memo(HeaderBarInner);
HeaderBar.displayName = "HeaderBar";
