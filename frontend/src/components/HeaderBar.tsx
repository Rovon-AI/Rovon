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
import { HfRepoLinkBadge } from "@/components/datasets/HfRepoLinkBadge";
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
  hfRepoId?: string | null;
  hfRevision?: string | null;
  canEdit: boolean;
  canImport: boolean;
  canDeleteDataset?: boolean;
  selectedEpisodeIndex: number | null;
  selectedEpisodeDeleted: boolean;
  isScanning: boolean;
  isMutating: boolean;
  history: EditHistoryState | null;
  showLeftPane: boolean;
  showRightPane: boolean;
  isLeftDrawerOpen?: boolean;
  isRightDrawerOpen?: boolean;
  showDeleted: boolean;
  autoPlay: boolean;
  showPresenceViewers?: boolean;
  showConflictModal?: boolean;
  collaborators?: PresenceParticipant[];
  selfScopedActorId?: string | null;
  sseConnectionState?: "connected" | "reconnecting";
  authSession: AuthSession;
  isLoggingOut?: boolean;
  logoutError?: string;
  supportsLocalScan?: boolean;
  onRescan: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleLeftPane: () => void;
  onToggleRightPane: () => void;
  onToggleLeftDrawer?: () => void;
  onToggleRightDrawer?: () => void;
  onToggleShowDeleted: (checked: boolean) => void;
  onToggleAutoPlay: (checked: boolean) => void;
  onToggleShowPresenceViewers?: (checked: boolean) => void;
  onToggleShowConflictModal?: (checked: boolean) => void;
  onJumpToEpisode?: (episodeId: string) => void;
  onOpenResetDataset?: () => void;
  onLogout: () => void;
}

function HeaderBarInner({
  teamId,
  teamName,
  datasetName,
  hfRepoId,
  hfRevision,
  canEdit,
  canImport,
  canDeleteDataset = false,
  selectedEpisodeIndex,
  selectedEpisodeDeleted,
  isScanning,
  isMutating,
  history,
  showLeftPane,
  showRightPane,
  isLeftDrawerOpen = false,
  isRightDrawerOpen = false,
  showDeleted,
  autoPlay,
  showPresenceViewers = true,
  showConflictModal = true,
  collaborators = [],
  selfScopedActorId = null,
  sseConnectionState = "connected",
  authSession,
  isLoggingOut = false,
  logoutError = "",
  supportsLocalScan = true,
  onRescan,
  onUndo,
  onRedo,
  onToggleLeftPane,
  onToggleRightPane,
  onToggleLeftDrawer,
  onToggleRightDrawer,
  onToggleShowDeleted,
  onToggleAutoPlay,
  onToggleShowPresenceViewers,
  onToggleShowConflictModal,
  onJumpToEpisode,
  onOpenResetDataset,
  onLogout,
}: HeaderBarProps) {
  const { messages } = useLocale();
  const canUndo = canEdit && Boolean(history?.can_undo) && !isMutating;
  const canRedo = canEdit && Boolean(history?.can_redo) && !isMutating;

  return (
    <header className="flex h-12 shrink-0 select-none items-center justify-between gap-2 border-b border-neutral-200 bg-white px-2.5 sm:px-3.5 dark:border-neutral-800 dark:bg-neutral-900">
      {/* Left: Focused studio breadcrumb (Logo / Datasets / Team / Dataset / Episode) */}
      <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
        <Button
          variant="outline"
          size="icon"
          onClick={onToggleLeftDrawer ?? onToggleLeftPane}
          title={isLeftDrawerOpen ? "Hide episode drawer" : "Show episode drawer"}
          aria-label="Toggle episodes drawer"
          aria-pressed={isLeftDrawerOpen}
          className={`inline-flex h-7 w-7 shrink-0 rounded border-neutral-200 lg:hidden dark:border-neutral-700 ${
            isLeftDrawerOpen
              ? "bg-[#0a4c95]/10 text-[#0a4c95] hover:bg-[#0a4c95]/15 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-neutral-600 hover:bg-neutral-100 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          }`}
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </Button>

        <Link
          to="/home"
          aria-label="Rovon Home"
          className="flex shrink-0 items-center rounded px-1 py-1 transition-colors duration-100 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <img
            src="/images/rovon-logo.png"
            alt="Rovon"
            className="h-5 w-auto object-contain dark:invert dark:hue-rotate-180"
          />
        </Link>

        <span className="text-neutral-300 dark:text-neutral-700">/</span>

        <Link
          to="/datasets"
          aria-label={messages.studio.backToDatasets}
          title={messages.studio.backToDatasets}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded px-1.5 text-xs font-medium text-neutral-600 transition-colors duration-100 hover:bg-neutral-100 hover:text-neutral-950 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
          <span className="hidden md:inline">{messages.studio.backToDatasets}</span>
        </Link>

        {teamName && (
          <>
            <span className="hidden text-neutral-300 md:inline dark:text-neutral-700">/</span>
            {teamId ? (
              <Link
                to={`/teams/${encodeURIComponent(teamId)}`}
                className="hidden max-w-[140px] truncate rounded px-1 py-0.5 text-xs font-medium text-neutral-500 transition-colors duration-100 hover:bg-neutral-100 hover:text-neutral-950 md:inline dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
              >
                {teamName}
              </Link>
            ) : (
              <span className="hidden max-w-[140px] truncate text-xs font-medium text-neutral-500 md:inline dark:text-neutral-400">
                {teamName}
              </span>
            )}
          </>
        )}

        <span className="text-neutral-300 dark:text-neutral-700">/</span>

        <span
          title={datasetName}
          className="min-w-[48px] max-w-[140px] truncate text-[13px] font-semibold text-neutral-950 sm:max-w-[220px] md:max-w-xs dark:text-neutral-50"
        >
          {datasetName}
        </span>

        {hfRepoId && (
          <span className="hidden sm:inline-flex">
            <HfRepoLinkBadge repoId={hfRepoId} revision={hfRevision} compact />
          </span>
        )}

        {!canEdit && (
          <Badge
            variant="secondary"
            className="hidden bg-amber-500/10 text-amber-800 sm:inline-flex dark:bg-amber-500/15 dark:text-amber-300"
          >
            {messages.team.readOnlyBadge}
          </Badge>
        )}

        {selectedEpisodeIndex !== null && (
          <>
            <span className="hidden text-neutral-300 md:inline dark:text-neutral-700">/</span>
            <span className="hidden text-xs tabular-nums text-neutral-500 md:inline dark:text-neutral-400">
              Episode #{selectedEpisodeIndex}
            </span>
            <span className="hidden shrink-0 text-xs tabular-nums text-neutral-500 sm:inline md:hidden dark:text-neutral-400">
              #{selectedEpisodeIndex}
            </span>
            {selectedEpisodeDeleted && (
              <Badge
                variant="secondary"
                className="hidden text-neutral-600 sm:inline-flex dark:text-neutral-300"
              >
                Deleted
              </Badge>
            )}
          </>
        )}
      </div>

      {/* Right: Connection indicator, Undo/Redo, Rescan, Help, Quick Settings, Account, Panel toggles */}
      {sseConnectionState === "reconnecting" && (
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200">
          <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
          <span>{messages.studio.collaboration.sseReconnectingLabel}</span>
        </span>
      )}

      <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
        <div className="flex items-center gap-1 border-r border-neutral-200 pr-1.5 dark:border-neutral-800">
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
            className="h-7 w-7 rounded border-neutral-200 bg-white text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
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
            className="h-7 w-7 rounded border-neutral-200 bg-white text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          >
            <Redo2 className="h-3.5 w-3.5" strokeWidth={1.75} />
          </Button>

          {supportsLocalScan && (
            <Button
              variant="outline"
              size="sm"
              onClick={onRescan}
              disabled={isScanning || !canImport}
              title={isScanning ? "Rescanning..." : "Rescan datasets"}
              aria-label={isScanning ? "Rescanning datasets" : "Rescan datasets"}
              className="h-7 rounded border-neutral-200 bg-white px-2 text-xs font-medium text-neutral-700 hover:bg-neutral-100 sm:px-2.5 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${isScanning ? "animate-spin" : ""}`}
                strokeWidth={1.75}
              />
              <span className="hidden sm:inline">{isScanning ? "Rescanning..." : "Rescan"}</span>
            </Button>
          )}
        </div>

        <div className="flex items-center gap-0.5">
          <div className="hidden md:inline-flex">
            <ShortcutsPopover />
          </div>

          <StudioSettingsPopover
            autoPlay={autoPlay}
            showDeleted={showDeleted}
            showPresenceViewers={showPresenceViewers}
            showConflictModal={showConflictModal}
            canDeleteDataset={canDeleteDataset}
            onToggleAutoPlay={onToggleAutoPlay}
            onToggleShowDeleted={onToggleShowDeleted}
            onToggleShowPresenceViewers={onToggleShowPresenceViewers}
            onToggleShowConflictModal={onToggleShowConflictModal}
            onOpenResetDataset={onOpenResetDataset}
          />
        </div>

        <div className="flex items-center gap-1.5">
          {onJumpToEpisode && (
            <CollaboratorsPopover
              participants={collaborators}
              selfUserId={authSession.user.id}
              selfScopedActorId={selfScopedActorId}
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

        <div aria-hidden="true" className="hidden h-5 w-px bg-neutral-200 sm:block dark:bg-neutral-800" />

        <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="icon"
          onClick={onToggleLeftPane}
          title={showLeftPane ? "Hide episode sidebar" : "Show episode sidebar"}
          aria-label="Toggle left panel"
          aria-pressed={showLeftPane}
          className={`hidden h-7 w-7 rounded border-neutral-200 lg:inline-flex dark:border-neutral-700 ${
            showLeftPane
              ? "bg-[#0a4c95]/10 text-[#0a4c95] hover:bg-[#0a4c95]/15 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-neutral-500 hover:bg-neutral-100 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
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
          className={`hidden h-7 w-7 rounded border-neutral-200 lg:inline-flex dark:border-neutral-700 ${
            showRightPane
              ? "bg-[#0a4c95]/10 text-[#0a4c95] hover:bg-[#0a4c95]/15 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-neutral-500 hover:bg-neutral-100 dark:bg-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800"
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
          className={`inline-flex h-7 w-7 rounded border-neutral-200 lg:hidden dark:border-neutral-700 ${
            isRightDrawerOpen
              ? "bg-[#0a4c95]/10 text-[#0a4c95] hover:bg-[#0a4c95]/15 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-950"
              : "bg-white text-neutral-600 hover:bg-neutral-100 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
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
