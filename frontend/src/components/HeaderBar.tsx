import {
  ArrowLeft,
  PanelLeft,
  PanelRight,
  Redo2,
  RefreshCw,
  Undo2,
} from "lucide-react";
import { memo } from "react";
import { Link } from "react-router";
import { CollaboratorsPopover } from "@/components/CollaboratorsPopover";
import {
  ShortcutsPopover,
  StudioAccountPopover,
  StudioSettingsPopover,
} from "@/components/studio/HeaderPopovers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import type { AuthSession, EditHistoryState, PresenceParticipant } from "@/types/rovon";

interface HeaderBarProps {
  teamId?: string;
  teamName?: string;
  datasetName: string;
  canEdit: boolean;
  canImport: boolean;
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
  showPresenceViewers?: boolean;
  showConflictModal?: boolean;
  collaborators?: PresenceParticipant[];
  selfScopedActorId?: string | null;
  episodeAutoLock?: boolean;
  authSession: AuthSession;
  isLoggingOut?: boolean;
  logoutError?: string;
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
  onToggleShowPresenceViewers?: (checked: boolean) => void;
  onToggleShowConflictModal?: (checked: boolean) => void;
  onJumpToEpisode?: (episodeId: string) => void;
  onLogout: () => void;
}

function HeaderBarInner({
  teamId,
  teamName,
  datasetName,
  canEdit,
  canImport,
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
  showPresenceViewers = true,
  showConflictModal = true,
  collaborators = [],
  selfScopedActorId = null,
  episodeAutoLock = false,
  authSession,
  isLoggingOut = false,
  logoutError = "",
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
  onToggleShowPresenceViewers,
  onToggleShowConflictModal,
  onJumpToEpisode,
  onLogout,
}: HeaderBarProps) {
  const { messages } = useLocale();
  const canUndo = canEdit && Boolean(history?.can_undo) && !isMutating;
  const canRedo = canEdit && Boolean(history?.can_redo) && !isMutating;

  return (
    <header className="flex h-12 shrink-0 select-none items-center justify-between gap-2 border-b border-zinc-200 bg-white px-2.5 sm:px-3.5 dark:border-neutral-800 dark:bg-neutral-900">
      {/* Left: Focused studio breadcrumb (<- Datasets / Team / Dataset / Episode) */}
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        <Button
          variant="outline"
          size="icon"
          onClick={onToggleLeftDrawer ?? onToggleLeftPane}
          title={isLeftDrawerOpen ? "Hide episode drawer" : "Show episode drawer"}
          aria-label="Toggle episodes drawer"
          aria-pressed={isLeftDrawerOpen}
          className={`inline-flex h-7 w-7 shrink-0 rounded-md border-zinc-200 lg:hidden dark:border-neutral-700 ${
            isLeftDrawerOpen
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-zinc-600 hover:bg-zinc-100 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          }`}
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </Button>

        <Link
          to="/datasets"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs font-medium text-zinc-600 transition-colors duration-100 hover:bg-zinc-100 hover:text-zinc-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span>{messages.studio.backToDatasets}</span>
        </Link>

        {teamName && (
          <>
            <span className="hidden text-zinc-300 sm:inline dark:text-neutral-700">/</span>
            {teamId ? (
              <Link
                to={`/teams/${encodeURIComponent(teamId)}`}
                className="hidden max-w-[140px] truncate rounded-md px-1 py-0.5 text-xs font-medium text-zinc-500 transition-colors duration-100 hover:bg-zinc-100 hover:text-zinc-900 sm:inline dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
              >
                {teamName}
              </Link>
            ) : (
              <span className="hidden max-w-[140px] truncate text-xs font-medium text-zinc-500 sm:inline dark:text-neutral-400">
                {teamName}
              </span>
            )}
          </>
        )}

        <span className="text-zinc-300 dark:text-neutral-700">/</span>

        <span
          title={datasetName}
          className="max-w-[140px] truncate text-[13px] font-semibold text-zinc-900 sm:max-w-[220px] md:max-w-xs dark:text-neutral-50"
        >
          {datasetName}
        </span>

        {!canEdit && (
          <Badge
            variant="outline"
            className="hidden h-5 rounded-md border-amber-200 bg-amber-50 px-1.5 text-[11px] font-medium text-amber-800 sm:inline-flex dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200"
          >
            {messages.team.readOnlyBadge}
          </Badge>
        )}

        {selectedEpisodeIndex !== null && (
          <>
            <span className="hidden text-zinc-300 md:inline dark:text-neutral-700">/</span>
            <span className="hidden font-mono text-xs tabular-nums text-zinc-500 md:inline dark:text-neutral-400">
              Episode #{selectedEpisodeIndex}
            </span>
            <span className="hidden shrink-0 font-mono text-xs tabular-nums text-zinc-500 sm:inline md:hidden dark:text-neutral-400">
              #{selectedEpisodeIndex}
            </span>
            {selectedEpisodeDeleted && (
              <Badge
                variant="outline"
                className="hidden h-5 rounded-md border-zinc-300 bg-zinc-100 px-1.5 text-[11px] text-zinc-600 sm:inline-flex dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
              >
                Deleted
              </Badge>
            )}
          </>
        )}
      </div>

      {/* Right: Error notice, Undo/Redo, Rescan, Help, Quick Settings, Account, Panel toggles */}
      {errorMessage && (
        <span
          title={errorMessage}
          className="ml-auto hidden max-w-xs min-w-0 truncate rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs text-rose-700 md:inline-block dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
        >
          {errorMessage}
        </span>
      )}

      <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
        <div className="flex items-center gap-1 border-r border-zinc-200 pr-1.5 dark:border-neutral-800">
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
            className="h-7 w-7 rounded-md border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          >
            <Undo2 className="h-3.5 w-3.5" strokeWidth={1.75} />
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
            className="h-7 w-7 rounded-md border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          >
            <Redo2 className="h-3.5 w-3.5" strokeWidth={1.75} />
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={onRescan}
            disabled={isScanning || !canImport}
            title={isScanning ? "Rescanning..." : "Rescan datasets"}
            aria-label={isScanning ? "Rescanning datasets" : "Rescan datasets"}
            className="h-7 rounded-md border-zinc-200 bg-white px-2 text-xs font-medium text-zinc-700 hover:bg-zinc-100 sm:px-2.5 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isScanning ? "animate-spin" : ""}`}
              strokeWidth={1.75}
            />
            <span className="hidden sm:inline">{isScanning ? "Rescanning..." : "Rescan"}</span>
          </Button>
        </div>

        <div className="flex items-center gap-0.5">
          <div className="hidden md:inline-flex">
            <ShortcutsPopover />
          </div>

          <StudioSettingsPopover
            autoPlay={autoPlay}
            showDeleted={showDeleted}
            confirmBeforeDelete={confirmBeforeDelete}
            showPresenceViewers={showPresenceViewers}
            showConflictModal={showConflictModal}
            onToggleAutoPlay={onToggleAutoPlay}
            onToggleShowDeleted={onToggleShowDeleted}
            onToggleConfirmBeforeDelete={onToggleConfirmBeforeDelete}
            onToggleShowPresenceViewers={onToggleShowPresenceViewers}
            onToggleShowConflictModal={onToggleShowConflictModal}
          />
        </div>

        <div className="flex items-center gap-1.5">
          {onJumpToEpisode && (
            <CollaboratorsPopover
              participants={collaborators}
              selfScopedActorId={selfScopedActorId}
              episodeAutoLock={episodeAutoLock}
              showViewers={showPresenceViewers}
              onToggleShowViewers={(checked) => onToggleShowPresenceViewers?.(checked)}
              onSelectEpisode={onJumpToEpisode}
            />
          )}

          <StudioAccountPopover
            authSession={authSession}
            isLoggingOut={isLoggingOut}
            logoutError={logoutError}
            onLogout={onLogout}
          />
        </div>

        <div aria-hidden="true" className="hidden h-5 w-px bg-zinc-200 sm:block dark:bg-neutral-800" />

        <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="icon"
          onClick={onToggleLeftPane}
          title={showLeftPane ? "Hide episode sidebar" : "Show episode sidebar"}
          aria-label="Toggle left panel"
          aria-pressed={showLeftPane}
          className={`hidden h-7 w-7 rounded-md border-zinc-200 lg:inline-flex dark:border-neutral-700 ${
            showLeftPane
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-zinc-500 hover:bg-zinc-100 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
          }`}
        >
          <PanelLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
        </Button>

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleRightPane}
          title={showRightPane ? "Hide inspector pane" : "Show inspector pane"}
          aria-label="Toggle right panel"
          aria-pressed={showRightPane}
          className={`hidden h-7 w-7 rounded-md border-zinc-200 lg:inline-flex dark:border-neutral-700 ${
            showRightPane
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-zinc-500 hover:bg-zinc-100 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
          }`}
        >
          <PanelRight className="h-3.5 w-3.5" strokeWidth={1.75} />
        </Button>

        <Button
          variant="outline"
          size="icon"
          onClick={onToggleRightDrawer ?? onToggleRightPane}
          title={isRightDrawerOpen ? "Hide inspector drawer" : "Show inspector drawer"}
          aria-label="Toggle inspector drawer"
          aria-pressed={isRightDrawerOpen}
          className={`inline-flex h-7 w-7 rounded-md border-zinc-200 lg:hidden dark:border-neutral-700 ${
            isRightDrawerOpen
              ? "bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-zinc-600 hover:bg-zinc-100 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          }`}
        >
          <PanelRight className="h-3.5 w-3.5" strokeWidth={1.75} />
        </Button>
        </div>
      </div>
    </header>
  );
}

export const HeaderBar = memo(HeaderBarInner);
HeaderBar.displayName = "HeaderBar";
