import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { CameraGrid } from "@/components/CameraGrid";
import { ConflictResolutionDialog } from "@/components/ConflictResolutionDialog";
import { DemoModeBanner } from "@/components/DemoModeBanner";
import { ExportDatasetModal } from "@/components/datasets/ExportDatasetModal";
import { EpisodeSidebar } from "@/components/EpisodeSidebar";
import { HeaderBar } from "@/components/HeaderBar";
import { ImportDatasetModal } from "@/components/ImportDatasetModal";
import { InspectorPane } from "@/components/InspectorPane";
import { ResetStateDialog } from "@/components/studio/ResetStateDialog";
import { StudioNotFoundView } from "@/components/studio/StudioNotFoundView";
import { StudioNotificationBanner } from "@/components/studio/StudioNotificationBanner";
import type { EpisodeSelectModifiers } from "@/components/studio/EpisodeRow";
import {
  type EpisodeSelectionState,
  type EpisodeSelectionUpdate,
  moveEpisodeFocusOnly,
  resolveAdjacentEpisodeId,
  selectEpisodeRange,
  pruneHiddenDeletedSelection,
  selectSingleEpisode,
  toggleCheckboxEpisode,
  toggleCtrlClickEpisode,
  toggleFocusedEpisodeSelection,
} from "@/components/studio/episodeSelectionModel";
import { useConflictResolution } from "@/components/studio/useConflictResolution";
import { useEpisodeSelection } from "@/components/studio/useEpisodeSelection";
import { useStudioBootstrap } from "@/components/studio/useStudioBootstrap";
import { useStudioEvents, type SseConnectionState } from "@/components/studio/useStudioEvents";
import { useStudioMutations } from "@/components/studio/useStudioMutations";
import { useStudioResultAppliers } from "@/components/studio/useStudioResultAppliers";
import { useStudioShortcuts } from "@/components/studio/useStudioShortcuts";
import { TelemetryGraph, type TelemetryPlotInsets } from "@/components/TelemetryGraph";
import { TimelineControls } from "@/components/TimelineControls";
import { fetchEpisodeDetail, triggerScan } from "@/lib/api";
import { IS_DEMO_MODE } from "@/demo/isDemoMode";
import { DEFAULT_FPS, detailToEpisodeSummary, getClipsSignature } from "@/lib/clipPlayback";
import type { EditDraftDirtyState } from "@/lib/collaboration";
import { LruCache } from "@/lib/lruCache";
import { PlaybackStore } from "@/lib/playbackStore";
import { useRovonSettings } from "@/lib/settings";
import { SpritePreviewStore } from "@/lib/spritePreviewStore";
import {
  findNextSubtaskBoundary,
  findPrevSubtaskBoundary,
  getEffectiveSubtasks,
  getSubtaskBoundaries,
  splitSubtaskAtFrame,
} from "@/lib/subtasks";
import { TelemetryBlockStore } from "@/lib/telemetryBlockStore";
import { useEpisodePresence } from "@/lib/useEpisodePresence";
import { useIsDesktop } from "@/lib/useViewport";
import type {
  AuthSession,
  CameraInfo,
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeSummary,
  ExportJobStatus,
  ImportDatasetResult,
  ResetDatasetResult,
  SubtaskItem,
  TeamPermissions,
  TeamSummary,
} from "@/types/rovon";

type MobileDrawer = "none" | "episodes" | "inspector";

const EPISODE_DETAIL_CACHE_CAPACITY = 256;
const SEARCH_DEBOUNCE_MS = 200;
const SPRITE_WARM_DELAY_MS = 50;
const TELEMETRY_WARM_DELAY_MS = 120;

export interface CurationStudioProps {
  initialDatasetId: string;
  initialEpisodeId?: string;
  authSession: AuthSession;
  supportsLocalScan?: boolean;
  isLoggingOut: boolean;
  logoutError?: string;
  onLogout: () => void;
}

export function CurationStudio({
  initialDatasetId,
  initialEpisodeId,
  authSession,
  supportsLocalScan = true,
  isLoggingOut,
  logoutError,
  onLogout,
}: CurationStudioProps) {
  const navigate = useNavigate();
  const {
    settings,
    setAutoPlay,
    setShowDeleted,
    setShowPresenceViewers,
    setShowConflictModal,
  } = useRovonSettings();

  const [teams, setTeams] = useState<TeamSummary[]>([]);
  const [selectedTeamId, setSelectedTeamId] = useState<string>("");
  const [selectedTeamPermissions, setSelectedTeamPermissions] = useState<TeamPermissions | null>(null);
  const [datasetNotFound, setDatasetNotFound] = useState<boolean>(false);

  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>(initialDatasetId);
  const [datasetCameras, setDatasetCameras] = useState<CameraInfo[]>([]);
  const [allEpisodes, setAllEpisodes] = useState<EpisodeSummary[]>([]);
  const [totalMatchingCount, setTotalMatchingCount] = useState<number>(0);
  const [activeEpisodeCount, setActiveEpisodeCount] = useState<number>(0);
  const [deletedEpisodeCount, setDeletedEpisodeCount] = useState<number>(0);
  const [hasMoreEpisodes, setHasMoreEpisodes] = useState<boolean>(false);
  const [isLoadingMoreEpisodes, setIsLoadingMoreEpisodes] = useState<boolean>(false);

  const [selectedEpisodeId, setSelectedEpisodeId] = useState<string>("");
  const [focusedEpisodeId, setFocusedEpisodeId] = useState<string>("");
  const [episodeDetail, setEpisodeDetail] = useState<EpisodeDetail | null>(null);
  const [committedMediaDetail, setCommittedMediaDetail] = useState<EpisodeDetail | null>(null);
  const [historyState, setHistoryState] = useState<EditHistoryState | null>(null);
  const [selectedMergeIds, setSelectedMergeIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");

  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanRevision, setScanRevision] = useState<number>(0);
  const [isLoadingDataset, setIsLoadingDataset] = useState<boolean>(true);
  const [isMutatingEpisode, setIsMutatingEpisode] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<number | null>(null);
  const [isImportModalOpen, setIsImportModalOpen] = useState<boolean>(false);
  const [isExportModalOpen, setIsExportModalOpen] = useState<boolean>(false);
  const [showTelemetryGraph, setShowTelemetryGraph] = useState<boolean>(
    () => settings.defaultTelemetryExpanded,
  );
  const [timelineInsets, setTimelineInsets] = useState<TelemetryPlotInsets | null>(null);
  const [showLeftPane, setShowLeftPane] = useState<boolean>(true);
  const [showRightPane, setShowRightPane] = useState<boolean>(false);
  const [mobileDrawer, setMobileDrawer] = useState<MobileDrawer>("none");
  const mainStageRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const mainEl = mainStageRef.current;
    if (mainEl) {
      mainEl.inert = mobileDrawer !== "none";
    }
    if (mobileDrawer === "none") {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMobileDrawer("none");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileDrawer]);
  const [activeClipIndex, setActiveClipIndex] = useState<number>(0);
  const [isWaitingForSyncBarrier, setIsWaitingForSyncBarrier] = useState<boolean>(false);
  const [remoteUpdatedNotice, setRemoteUpdatedNotice] = useState<boolean>(false);
  const [autoMergedNotice, setAutoMergedNotice] = useState<boolean>(false);
  const [hfExportNotice, setHfExportNotice] = useState<ExportJobStatus | null>(null);
  const [isApplyingRemote, setIsApplyingRemote] = useState<boolean>(false);
  const [draftSyncRevision, setDraftSyncRevision] = useState<number>(0);
  const [partialSyncRevision, setPartialSyncRevision] = useState<number>(0);
  const [sseConnectionState, setSseConnectionState] = useState<SseConnectionState>("connected");
  const [resetDialogState, setResetDialogState] = useState<
    | { mode: "dataset" }
    | { mode: "episodes"; episodeIds: string[] }
    | null
  >(null);

  const playbackStore = useMemo(() => new PlaybackStore(), []);
  const playbackStoreRef = useRef<PlaybackStore>(playbackStore);
  playbackStoreRef.current = playbackStore;

  useEffect(() => {
    playbackStore.setPlaybackRate(settings.defaultPlaybackRate);
  }, [playbackStore, settings.defaultPlaybackRate]);

  const spritePreviewStore = useMemo(() => new SpritePreviewStore(), []);
  const telemetryBlockStore = useMemo(() => new TelemetryBlockStore(), []);

  const selectedDatasetIdRef = useRef<string>("");
  selectedDatasetIdRef.current = selectedDatasetId;
  const selectedTeamIdRef = useRef<string>("");
  selectedTeamIdRef.current = selectedTeamId;
  const datasetCamerasRef = useRef<CameraInfo[]>([]);
  datasetCamerasRef.current = datasetCameras;
  const episodeDetailCacheRef = useRef<LruCache<string, EpisodeDetail>>(
    new LruCache(EPISODE_DETAIL_CACHE_CAPACITY),
  );
  const episodeDetailRef = useRef<EpisodeDetail | null>(null);
  episodeDetailRef.current = episodeDetail;
  const committedMediaDetailRef = useRef<EpisodeDetail | null>(null);
  committedMediaDetailRef.current = committedMediaDetail;
  const selectedEpisodeIdRef = useRef<string>("");
  selectedEpisodeIdRef.current = selectedEpisodeId;
  const focusedEpisodeIdRef = useRef<string>("");
  focusedEpisodeIdRef.current = focusedEpisodeId;
  const selectionAnchorIdRef = useRef<string>("");
  const lastSyncedSelectedIdRef = useRef<string>("");
  const selectedMergeIdsRef = useRef<string[]>([]);
  selectedMergeIdsRef.current = selectedMergeIds;

  useEffect(() => {
    if (lastSyncedSelectedIdRef.current === selectedEpisodeId) {
      return;
    }
    lastSyncedSelectedIdRef.current = selectedEpisodeId;
    setFocusedEpisodeId(selectedEpisodeId);
    focusedEpisodeIdRef.current = selectedEpisodeId;
    selectionAnchorIdRef.current = selectedEpisodeId;
  }, [selectedEpisodeId]);
  const scanRevisionRef = useRef<number>(0);
  scanRevisionRef.current = scanRevision;
  const allEpisodesRef = useRef<EpisodeSummary[]>([]);
  allEpisodesRef.current = allEpisodes;
  const allEpisodesLengthRef = useRef<number>(0);
  allEpisodesLengthRef.current = allEpisodes.length;
  const isLoadingMoreRef = useRef<boolean>(false);
  isLoadingMoreRef.current = isLoadingMoreEpisodes;

  const visibleEpisodes = useMemo(
    () => (settings.showDeleted ? allEpisodes : allEpisodes.filter((ep) => !ep.is_deleted)),
    [allEpisodes, settings.showDeleted],
  );
  const visibleEpisodesRef = useRef<EpisodeSummary[]>([]);
  visibleEpisodesRef.current = visibleEpisodes;

  const { clearPendingNavigation, scheduleNeighborPrefetch, selectEpisodeImmediate } =
    useEpisodeSelection({
      selectedDatasetIdRef,
      datasetCamerasRef,
      selectedEpisodeIdRef,
      episodeDetailRef,
      committedMediaDetailRef,
      visibleEpisodesRef,
      allEpisodesRef,
      scanRevisionRef,
      episodeDetailCacheRef,
      playbackStoreRef,
      spritePreviewStore,
      telemetryBlockStore,
      setSelectedEpisodeId,
      setEpisodeDetail,
      setCommittedMediaDetail,
      setHistoryState,
      setErrorMessage,
    });

  useEffect(() => {
    return () => {
      clearPendingNavigation();
      spritePreviewStore.destroy();
      telemetryBlockStore.destroy();
      playbackStore.destroy();
    };
  }, [clearPendingNavigation, playbackStore, spritePreviewStore, telemetryBlockStore]);

  useEffect(() => {
    if (IS_DEMO_MODE || !selectedDatasetId || datasetCameras.length === 0 || allEpisodes.length === 0) return;
    const timer = window.setTimeout(() => {
      spritePreviewStore.warmBlocksForEpisodes(
        selectedDatasetId,
        datasetCameras,
        allEpisodes,
        scanRevision,
        2,
      );
    }, SPRITE_WARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [allEpisodes, datasetCameras, scanRevision, selectedDatasetId, spritePreviewStore]);

  useEffect(() => {
    if (IS_DEMO_MODE || !selectedDatasetId || allEpisodes.length === 0) return;
    const timer = window.setTimeout(() => {
      telemetryBlockStore.warmBlocksForEpisodes(selectedDatasetId, allEpisodes, scanRevision, 2);
    }, TELEMETRY_WARM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [allEpisodes, scanRevision, selectedDatasetId, telemetryBlockStore]);

  useEffect(() => {
    playbackStore.setAutoPlayEnabled(settings.autoPlay);
  }, [playbackStore, settings.autoPlay]);

  useEffect(() => {
    return playbackStore.subscribeStatus((snapshot) => {
      setActiveClipIndex((prev) =>
        prev === snapshot.activeClipIndex ? prev : snapshot.activeClipIndex,
      );
      setIsWaitingForSyncBarrier((prev) =>
        prev === snapshot.isWaitingForSyncBarrier ? prev : snapshot.isWaitingForSyncBarrier,
      );
    });
  }, [playbackStore]);

  const isDesktop = useIsDesktop();
  useEffect(() => {
    if (isDesktop) setMobileDrawer("none");
  }, [isDesktop]);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (trimmed === debouncedSearchQuery) return;
    const timer = window.setTimeout(() => setDebouncedSearchQuery(trimmed), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [searchQuery, debouncedSearchQuery]);

  const { loadTeamWorkspace, handleLoadMoreEpisodes, silentlySyncDatasetWindow, refreshAfterConflict } =
    useStudioBootstrap({
      initialDatasetId,
      initialEpisodeId,
      currentUserId: authSession.user.id,
      selectedDatasetId,
      debouncedSearchQuery,
      showDeleted: settings.showDeleted,
      scanRevision,
      hasMoreEpisodes,
      isLoadingDataset,
      selectedTeamIdRef,
      selectedEpisodeIdRef,
      episodeDetailRef,
      allEpisodesLengthRef,
      isLoadingMoreRef,
      scanRevisionRef,
      episodeDetailCacheRef,
      playbackStoreRef,
      spritePreviewStore,
      telemetryBlockStore,
      clearPendingNavigation,
      scheduleNeighborPrefetch,
      selectEpisodeImmediate,
      setTeams,
      setSelectedTeamId,
      setSelectedTeamPermissions,
      setDatasetNotFound,
      setDatasets,
      setSelectedDatasetId,
      setDatasetCameras,
      setAllEpisodes,
      setTotalMatchingCount,
      setActiveEpisodeCount,
      setDeletedEpisodeCount,
      setHasMoreEpisodes,
      setIsLoadingMoreEpisodes,
      setSelectedEpisodeId,
      setEpisodeDetail,
      setCommittedMediaDetail,
      setHistoryState,
      setSelectedMergeIds,
      setIsLoadingDataset,
      setErrorMessage,
    });

  const committedActiveClip = useMemo(() => {
    if (!committedMediaDetail || committedMediaDetail.clips.length === 0) return null;
    return committedMediaDetail.clips[activeClipIndex] ?? committedMediaDetail.clips[0] ?? null;
  }, [committedMediaDetail, activeClipIndex]);

  const committedClipsSignature = useMemo(
    () => (committedMediaDetail ? getClipsSignature(committedMediaDetail.clips) : ""),
    [committedMediaDetail],
  );

  const selectedEpisodeSummary = useMemo(
    () => allEpisodes.find((ep) => ep.id === selectedEpisodeId) ?? null,
    [allEpisodes, selectedEpisodeId],
  );
  const selectedEpisodeIndex =
    selectedEpisodeSummary?.episode_index ??
    (episodeDetail?.id === selectedEpisodeId ? episodeDetail.episode_index : null);
  const selectedEpisodeDeleted =
    selectedEpisodeSummary?.is_deleted ??
    (episodeDetail?.id === selectedEpisodeId ? episodeDetail.is_deleted : false);

  const selectedTeamSummary = useMemo(
    () => teams.find((team) => team.id === selectedTeamId) ?? null,
    [teams, selectedTeamId],
  );
  const activePermissions = selectedTeamPermissions ?? selectedTeamSummary?.my_permissions ?? null;
  const canEdit = Boolean(activePermissions?.can_edit);
  const canImport = Boolean(activePermissions?.can_import);
  const canDeleteDataset = Boolean(activePermissions?.can_delete_dataset);
  const canExport = Boolean(activePermissions?.can_export);

  const presence = useEpisodePresence({
    datasetId: selectedDatasetId,
    selectedEpisodeId,
    currentUserId: authSession.user.id,
    canEdit,
    showViewers: settings.showPresenceViewers,
  });

  const canEditCurrentEpisode = canEdit;
  const draftDirtyRef = useRef<boolean>(false);
  const subtaskDraggingRef = useRef<boolean>(false);
  const hasLocalEditIntentRef = useRef<boolean>(false);
  const canEditRef = useRef<boolean>(canEdit);
  canEditRef.current = canEdit;

  const refreshPresenceRef = useRef(presence.refreshPresence);
  refreshPresenceRef.current = presence.refreshPresence;

  const handleDirtyStateChange = useCallback((state: EditDraftDirtyState) => {
    draftDirtyRef.current = state.isDirty;
    hasLocalEditIntentRef.current = draftDirtyRef.current || subtaskDraggingRef.current;
  }, []);

  const handleSubtaskDraggingChange = useCallback((dragging: boolean) => {
    subtaskDraggingRef.current = dragging;
    hasLocalEditIntentRef.current = draftDirtyRef.current || subtaskDraggingRef.current;
  }, []);

  useEffect(() => {
    draftDirtyRef.current = false;
    subtaskDraggingRef.current = false;
    hasLocalEditIntentRef.current = false;
    setRemoteUpdatedNotice(false);
    setAutoMergedNotice(false);
  }, [selectedDatasetId, selectedEpisodeId]);

  useEffect(() => {
    if (!autoMergedNotice) return undefined;
    const timer = window.setTimeout(() => setAutoMergedNotice(false), 4500);
    return () => window.clearTimeout(timer);
  }, [autoMergedNotice]);

  useStudioEvents({
    selectedDatasetId,
    currentUserId: authSession.user.id,
    selectedTeamIdRef,
    selectedEpisodeIdRef,
    episodeDetailRef,
    allEpisodesRef,
    scanRevisionRef,
    episodeDetailCacheRef,
    playbackStoreRef,
    refreshPresenceRef,
    hasLocalEditIntentRef,
    canEditRef,
    loadTeamWorkspace,
    silentlySyncDatasetWindow,
    setAllEpisodes,
    setActiveEpisodeCount,
    setDeletedEpisodeCount,
    setTotalMatchingCount,
    setEpisodeDetail,
    setCommittedMediaDetail,
    setRemoteUpdatedNotice,
    setDraftSyncRevision,
    setSseConnectionState,
  });

  const getKnownEpisodeVersion = useCallback((episodeId: string): number | undefined => {
    if (episodeDetailRef.current?.id === episodeId && episodeDetailRef.current.version !== undefined) {
      return episodeDetailRef.current.version;
    }
    const cached = episodeDetailCacheRef.current.get(episodeId);
    if (cached?.version !== undefined) return cached.version;
    return allEpisodesRef.current.find((ep) => ep.id === episodeId)?.version;
  }, []);

  const {
    applyInPlaceEditResult,
    applyStructuralEditResult,
    applyEpisodeDeletionState,
    applyBulkEpisodeDeletionState,
  } =
    useStudioResultAppliers({
      allEpisodes,
      showDeleted: settings.showDeleted,
      playbackStore,
      selectedEpisodeIdRef,
      episodeDetailRef,
      scanRevisionRef,
      episodeDetailCacheRef,
      clearPendingNavigation,
      selectEpisodeImmediate,
      silentlySyncDatasetWindow,
      setAllEpisodes,
      setSelectedEpisodeId,
      setEpisodeDetail,
      setCommittedMediaDetail,
      setHistoryState,
      setRemoteUpdatedNotice,
      setAutoMergedNotice,
      setDraftSyncRevision,
      setActiveEpisodeCount,
      setDeletedEpisodeCount,
      setTotalMatchingCount,
    });

  const {
    conflictDialogState,
    isResolvingConflict,
    handleEditFailure,
    handleAdoptConflictLatest,
    handleOverwriteConflict,
    handleSkipConflictHistory,
  } = useConflictResolution({
    selectedDatasetId,
    showConflictModal: settings.showConflictModal,
    playbackStore,
    refreshAfterConflict,
    applyInPlaceEditResult,
    applyStructuralEditResult,
    applyEpisodeDeletionState,
    setHistoryState,
    setRemoteUpdatedNotice,
    setDraftSyncRevision,
    setErrorMessage,
  });

  const mutations = useStudioMutations({
    selectedDatasetId,
    selectedEpisodeId,
    historyState,
    allEpisodes,
    selectedMergeIds,
    isMutatingEpisode,
    playbackStore,
    episodeDetailRef,
    allEpisodesRef,
    getKnownEpisodeVersion,
    setIsMutatingEpisode,
    setSelectedMergeIds,
    setErrorMessage,
    applyInPlaceEditResult,
    applyStructuralEditResult,
    applyEpisodeDeletionState,
    applyBulkEpisodeDeletionState,
    handleEditFailure,
  });

  const handleApplyRemoteUpdate = useCallback(async () => {
    const targetId = selectedEpisodeIdRef.current;
    const datasetId = selectedDatasetIdRef.current;
    if (!targetId) {
      setRemoteUpdatedNotice(false);
      return;
    }
    setIsApplyingRemote(true);
    try {
      const fresh = await fetchEpisodeDetail(targetId, undefined, { includePreview: false });
      episodeDetailCacheRef.current.set(fresh.id, fresh);
      setAllEpisodes((prev) =>
        prev.map((ep) => (ep.id === fresh.id ? detailToEpisodeSummary(fresh) : ep)),
      );
      if (selectedEpisodeIdRef.current === fresh.id) {
        episodeDetailRef.current = fresh;
        setEpisodeDetail(fresh);
        setCommittedMediaDetail(fresh);
        setHistoryState(fresh.history);
        setPartialSyncRevision((prev) => prev + 1);
        playbackStoreRef.current.setEpisode(fresh, {
          preservePlayback: true,
          frameBeforeEdit: playbackStoreRef.current.getLiveFrame(),
          cacheVersion: scanRevisionRef.current,
        });
      }
      setRemoteUpdatedNotice(false);
    } catch {
      setRemoteUpdatedNotice(false);
      if (datasetId) {
        await silentlySyncDatasetWindow(datasetId, undefined);
      }
    } finally {
      setIsApplyingRemote(false);
    }
  }, [silentlySyncDatasetWindow]);

  const handleRescan = useCallback(async () => {
    setIsScanning(true);
    setErrorMessage("");
    try {
      const scanRes = await triggerScan(selectedTeamIdRef.current || undefined);
      if (scanRes.errors.length > 0) setErrorMessage(scanRes.errors[0]);
      episodeDetailCacheRef.current.clear();
      await loadTeamWorkspace(
        selectedTeamIdRef.current || undefined,
        selectedDatasetIdRef.current || undefined,
      );
      setScanRevision((prev) => prev + 1);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Rescan failed");
    } finally {
      setIsScanning(false);
    }
  }, [loadTeamWorkspace]);

  const handleImported = useCallback(
    async (result: ImportDatasetResult) => {
      clearPendingNavigation();
      episodeDetailCacheRef.current.clear();
      if (result.dataset_id && result.dataset_id !== selectedDatasetIdRef.current) {
        navigate(`/datasets/${encodeURIComponent(result.dataset_id)}`);
        return;
      }
      await loadTeamWorkspace(
        result.team_id ?? (selectedTeamIdRef.current || undefined),
        result.dataset_id,
      );
      setScanRevision((prev) => prev + 1);
    },
    [clearPendingNavigation, loadTeamWorkspace, navigate],
  );

  const handleOpenExportModal = useCallback(() => {
    if (!selectedDatasetId) return;
    setErrorMessage("");
    setHfExportNotice(null);
    setIsExportModalOpen(true);
  }, [selectedDatasetId]);

  const handleExportStateChange = useCallback((running: boolean, progress: number | null) => {
    setIsExporting(running);
    setExportProgress(progress);
  }, []);

  const handleHfExportCompleted = useCallback(
    (repoId: string, revision: string | null | undefined, job: ExportJobStatus, isPr: boolean) => {
      if (!isPr) {
        setDatasets((prev) =>
          prev.map((ds) =>
            ds.id === selectedDatasetId
              ? { ...ds, hf_repo_id: repoId, hf_revision: revision ?? ds.hf_revision ?? "v3.0" }
              : ds,
          ),
        );
      }
      setHfExportNotice(job);
    },
    [selectedDatasetId],
  );

  useEffect(() => {
    setHfExportNotice(null);
  }, [selectedDatasetId]);

  const getSelectionSnapshot = useCallback((): EpisodeSelectionState => {
    const activeId = selectedEpisodeIdRef.current;
    return {
      activeEpisodeId: activeId,
      focusedEpisodeId: focusedEpisodeIdRef.current || activeId,
      anchorEpisodeId: selectionAnchorIdRef.current || activeId,
      checkedEpisodeIds: selectedMergeIdsRef.current,
    };
  }, []);

  const applySelectionUpdate = useCallback(
    (update: EpisodeSelectionUpdate, options?: { debounceMedia?: boolean }) => {
      setFocusedEpisodeId(update.focusedEpisodeId);
      focusedEpisodeIdRef.current = update.focusedEpisodeId;
      selectionAnchorIdRef.current = update.anchorEpisodeId;
      setSelectedMergeIds(update.checkedEpisodeIds);
      selectedMergeIdsRef.current = update.checkedEpisodeIds;
      if (update.activeEpisodeId && update.activeEpisodeId !== selectedEpisodeIdRef.current) {
        lastSyncedSelectedIdRef.current = update.activeEpisodeId;
        selectEpisodeImmediate(update.activeEpisodeId, options);
      }
    },
    [selectEpisodeImmediate],
  );

  const handleToggleMergeId = useCallback(
    (episodeId: string) => {
      applySelectionUpdate(toggleCheckboxEpisode(getSelectionSnapshot(), episodeId));
    },
    [applySelectionUpdate, getSelectionSnapshot],
  );

  const handleClearMergeSelection = useCallback(() => {
    setSelectedMergeIds([]);
    selectedMergeIdsRef.current = [];
  }, []);

  useEffect(() => {
    if (settings.showDeleted) {
      return;
    }
    setSelectedMergeIds((prev) => pruneHiddenDeletedSelection(prev, allEpisodes, false));
  }, [allEpisodes, settings.showDeleted]);
  const handleOpenImport = useCallback(() => {
    playbackStore.pause();
    setIsImportModalOpen(true);
  }, [playbackStore]);
  const handleCloseDrawer = useCallback(() => setMobileDrawer("none"), []);
  const handleToggleTelemetryGraph = useCallback(() => setShowTelemetryGraph((prev) => !prev), []);
  const handlePlotInsetsChange = useCallback((insets: TelemetryPlotInsets | null) => {
    setTimelineInsets(insets);
  }, []);
  const handleUpdateSubtasksCurrent = useCallback(
    (next: SubtaskItem[]) => {
      const targetId = episodeDetailRef.current?.id;
      if (!targetId) return;
      void mutations.handleUpdateSubtasks(targetId, next);
    },
    [mutations],
  );
  const handleAddSubtaskBoundaryAtLiveFrame = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail || !canEditRef.current) return;
    const liveFrame = playbackStore.getLiveFrame();
    const next = splitSubtaskAtFrame(detail.subtasks, detail.length, liveFrame);
    if (next) {
      void mutations.handleUpdateSubtasks(detail.id, next);
    }
  }, [mutations, playbackStore]);
  const handleJumpPrevSubtaskBoundary = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail) return;
    const boundaries = getSubtaskBoundaries(getEffectiveSubtasks(detail.subtasks, detail.length));
    const prev = findPrevSubtaskBoundary(boundaries, playbackStore.getLiveFrame());
    if (prev !== null) {
      playbackStore.seekToFrame(prev);
    }
  }, [playbackStore]);
  const handleJumpNextSubtaskBoundary = useCallback(() => {
    const detail = episodeDetailRef.current;
    if (!detail) return;
    const boundaries = getSubtaskBoundaries(getEffectiveSubtasks(detail.subtasks, detail.length));
    const next = findNextSubtaskBoundary(boundaries, playbackStore.getLiveFrame());
    if (next !== null) {
      playbackStore.seekToFrame(next);
    }
  }, [playbackStore]);
  const handleToggleLeftPane = useCallback(() => setShowLeftPane((prev) => !prev), []);
  const handleToggleRightPane = useCallback(() => setShowRightPane((prev) => !prev), []);
  const handleToggleLeftDrawer = useCallback(
    () => setMobileDrawer((prev) => (prev === "episodes" ? "none" : "episodes")),
    [],
  );
  const handleToggleRightDrawer = useCallback(
    () => setMobileDrawer((prev) => (prev === "inspector" ? "none" : "inspector")),
    [],
  );
  const handleSelectEpisodeWithModifiers = useCallback(
    (
      episodeId: string,
      modifiers?: EpisodeSelectModifiers,
      options?: { debounceMedia?: boolean },
    ) => {
      const snapshot = getSelectionSnapshot();
      if (canEditRef.current && modifiers?.shiftKey) {
        applySelectionUpdate(
          selectEpisodeRange(visibleEpisodesRef.current, snapshot, episodeId),
          options,
        );
        return;
      }
      if (canEditRef.current && modifiers?.ctrlKey) {
        applySelectionUpdate(
          toggleCtrlClickEpisode(visibleEpisodesRef.current, snapshot, episodeId),
          options,
        );
        return;
      }
      applySelectionUpdate(selectSingleEpisode(episodeId), options);
    },
    [applySelectionUpdate, getSelectionSnapshot],
  );

  const handleSelectEpisodeDesktop = useCallback(
    (episodeId: string, modifiers?: EpisodeSelectModifiers) => {
      handleSelectEpisodeWithModifiers(episodeId, modifiers);
    },
    [handleSelectEpisodeWithModifiers],
  );

  const handleSelectEpisodeMobile = useCallback(
    (episodeId: string, modifiers?: EpisodeSelectModifiers) => {
      handleSelectEpisodeWithModifiers(episodeId, modifiers);
      if (!modifiers?.shiftKey && !modifiers?.ctrlKey) {
        setMobileDrawer("none");
      }
    },
    [handleSelectEpisodeWithModifiers],
  );

  const handleNavigateEpisodeDelta = useCallback(
    (
      delta: number,
      mode: "single" | "range" | "focus",
      options?: { debounceMedia?: boolean },
    ) => {
      const episodes = visibleEpisodesRef.current;
      const snapshot = getSelectionSnapshot();
      if (mode === "focus") {
        applySelectionUpdate(moveEpisodeFocusOnly(episodes, snapshot, delta), options);
        return;
      }
      const currentId = snapshot.focusedEpisodeId || snapshot.activeEpisodeId;
      const nextId = resolveAdjacentEpisodeId(episodes, currentId, delta);
      if (!nextId) {
        return;
      }
      if (mode === "range") {
        applySelectionUpdate(selectEpisodeRange(episodes, snapshot, nextId), options);
      } else {
        applySelectionUpdate(selectSingleEpisode(nextId), options);
      }
    },
    [applySelectionUpdate, getSelectionSnapshot],
  );

  const handleToggleFocusedSelection = useCallback(() => {
    applySelectionUpdate(
      toggleFocusedEpisodeSelection(visibleEpisodesRef.current, getSelectionSnapshot()),
    );
  }, [applySelectionUpdate, getSelectionSnapshot]);
  const handleOpenImportMobile = useCallback(() => {
    playbackStore.pause();
    setMobileDrawer("none");
    setIsImportModalOpen(true);
  }, [playbackStore]);

  useStudioShortcuts({
    visibleEpisodesRef,
    modalOpen:
      isImportModalOpen ||
      isExportModalOpen ||
      Boolean(conflictDialogState) ||
      Boolean(resetDialogState),
    canEdit: canEditCurrentEpisode,
    frameSkipStep: settings.frameSkipStep,
    onNavigateEpisodeDelta: handleNavigateEpisodeDelta,
    onToggleFocusedSelection: handleToggleFocusedSelection,
    onClearMultiSelection: handleClearMergeSelection,
    onTogglePlay: playbackStore.togglePlay,
    onStepFrame: playbackStore.stepFrame,
    onTrimIn: mutations.handleTrimStartAtLiveFrame,
    onTrimOut: mutations.handleTrimEndAtLiveFrame,
    onSplitCurrent: mutations.handleSplitAtLiveFrame,
    onAddSubtaskBoundary: handleAddSubtaskBoundaryAtLiveFrame,
    onJumpPrevSubtaskBoundary: handleJumpPrevSubtaskBoundary,
    onJumpNextSubtaskBoundary: handleJumpNextSubtaskBoundary,
    onDeleteSelected: () => {
      const targetId = selectedEpisodeIdRef.current;
      const currentSummary = visibleEpisodesRef.current.find((ep) => ep.id === targetId);
      const isDeleted =
        currentSummary?.is_deleted ??
        (episodeDetailRef.current?.id === targetId ? episodeDetailRef.current.is_deleted : false);
      if (targetId && !isDeleted && !isMutatingEpisode) {
        void mutations.handleDeleteEpisode(targetId);
      }
    },
    onUndo: () => void mutations.handleUndo(),
    onRedo: () => void mutations.handleRedo(),
  });

  const sharedSidebarProps = {
    episodes: allEpisodes,
    datasetCameras,
    cacheVersion: scanRevision,
    selectedEpisodeId,
    focusedEpisodeId,
    selectedDatasetId,
    selectedMergeIds,
    searchQuery,
    showDeleted: settings.showDeleted,
    exportableCount: activeEpisodeCount,
    totalMatchingCount,
    deletedCount: deletedEpisodeCount,
    hasMore: hasMoreEpisodes,
    isLoadingMore: isLoadingMoreEpisodes,
    isLoadingEpisodes: isLoadingDataset,
    isExporting,
    exportProgress,
    isMutating: isMutatingEpisode,
    canEdit,
    canImport,
    canExport,
    presenceByEpisode: presence.presenceByEpisode,
    onSearchChange: setSearchQuery,
    onToggleMergeId: handleToggleMergeId,
    onClearMergeSelection: handleClearMergeSelection,
    onMergeSelected: mutations.handleMergeSelected,
    onBulkDeleteSelected: mutations.handleBulkDeleteSelected,
    onBulkRestoreSelected: mutations.handleBulkRestoreSelected,
    onResetSelected: () => {
      const selectedSet = new Set(selectedMergeIdsRef.current);
      const ids = visibleEpisodesRef.current
        .filter((ep) => selectedSet.has(ep.id))
        .map((ep) => ep.id);
      if (ids.length > 0) {
        playbackStore.pause();
        setResetDialogState({ mode: "episodes", episodeIds: ids });
      }
    },
    onDeleteEpisode: mutations.handleDeleteEpisode,
    onRestoreEpisode: mutations.handleRestoreEpisode,
    onExportZip: handleOpenExportModal,
    onLoadMore: handleLoadMoreEpisodes,
  };

  const sharedInspectorProps = {
    episode: episodeDetail,
    selectedSummary: selectedEpisodeSummary,
    playbackStore,
    isLoading: isLoadingDataset,
    isMutating: isMutatingEpisode,
    canEdit: canEditCurrentEpisode,
    otherEditorsOnEpisode: presence.otherEditorsOnEpisode,
    draftSyncRevision,
    partialSyncRevision,
    onDirtyStateChange: handleDirtyStateChange,
    onRestoreEpisode: mutations.handleRestoreEpisode,
    onTrimEpisode: (epId: string, s: number, e: number) => void mutations.handleTrimEpisode(epId, s, e),
    onResetTrim: (epId: string) => void mutations.handleResetTrim(epId),
    onOpenResetEpisode: (epId: string) => {
      playbackStore.pause();
      setResetDialogState({ mode: "episodes", episodeIds: [epId] });
    },
    onUpdateTask: (epId: string, t: string) => void mutations.handleUpdateTask(epId, t),
    onSplitEpisode: (epId: string, f: number) => void mutations.handleSplitEpisode(epId, f),
    onReorderClips: (epId: string, c: number[]) => void mutations.handleReorderClips(epId, c),
    onUnmergeClip: (epId: string, c: number) => void mutations.handleUnmergeClip(epId, c),
  };

  const activeDatasetSummary = useMemo(
    () => datasets.find((ds) => ds.id === selectedDatasetId) ?? null,
    [datasets, selectedDatasetId],
  );
  const displayDatasetName = activeDatasetSummary?.name || selectedDatasetId;

  if (datasetNotFound) {
    return <StudioNotFoundView />;
  }

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-neutral-50 text-neutral-950 dark:bg-neutral-950 dark:text-neutral-50">
      <DemoModeBanner />
      <HeaderBar
        teamId={selectedTeamId || undefined}
        teamName={selectedTeamSummary?.name}
        datasetName={displayDatasetName}
        hfRepoId={activeDatasetSummary?.hf_repo_id}
        hfRevision={activeDatasetSummary?.hf_revision}
        canEdit={canEdit}
        canImport={canImport}
        canDeleteDataset={canDeleteDataset}
        selectedEpisodeIndex={selectedEpisodeIndex}
        selectedEpisodeDeleted={selectedEpisodeDeleted}
        isScanning={isScanning}
        isMutating={isMutatingEpisode}
        history={historyState}
        showLeftPane={showLeftPane}
        showRightPane={showRightPane}
        isLeftDrawerOpen={mobileDrawer === "episodes"}
        isRightDrawerOpen={mobileDrawer === "inspector"}
        showDeleted={settings.showDeleted}
        autoPlay={settings.autoPlay}
        showPresenceViewers={settings.showPresenceViewers}
        showConflictModal={settings.showConflictModal}
        collaborators={presence.visibleParticipants}
        selfScopedActorId={presence.selfScopedActorId}
        sseConnectionState={sseConnectionState}
        authSession={authSession}
        supportsLocalScan={supportsLocalScan}
        isLoggingOut={isLoggingOut}
        logoutError={logoutError}
        onRescan={handleRescan}
        onUndo={() => void mutations.handleUndo()}
        onRedo={() => void mutations.handleRedo()}
        onToggleLeftPane={handleToggleLeftPane}
        onToggleRightPane={handleToggleRightPane}
        onToggleLeftDrawer={handleToggleLeftDrawer}
        onToggleRightDrawer={handleToggleRightDrawer}
        onToggleShowDeleted={setShowDeleted}
        onToggleAutoPlay={setAutoPlay}
        onToggleShowPresenceViewers={setShowPresenceViewers}
        onToggleShowConflictModal={setShowConflictModal}
        onJumpToEpisode={handleSelectEpisodeDesktop}
        onOpenResetDataset={() => {
          playbackStore.pause();
          setResetDialogState({ mode: "dataset" });
        }}
        onLogout={onLogout}
      />

      <StudioNotificationBanner
        errorMessage={errorMessage}
        remoteUpdatedNotice={remoteUpdatedNotice}
        autoMergedNotice={autoMergedNotice}
        hfExportCompleted={hfExportNotice}
        isApplyingRemote={isApplyingRemote}
        onApplyRemoteUpdate={() => void handleApplyRemoteUpdate()}
        onDismissError={() => setErrorMessage("")}
        onDismissAutoMerged={() => setAutoMergedNotice(false)}
        onDismissHfExport={() => setHfExportNotice(null)}
      />

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {showLeftPane && (
          <div className="hidden lg:flex lg:w-[284px] lg:shrink-0">
            <EpisodeSidebar
              {...sharedSidebarProps}
              onSelectEpisode={handleSelectEpisodeDesktop}
              onOpenImport={handleOpenImport}
            />
          </div>
        )}

        <main
          ref={mainStageRef}
          style={
            timelineInsets && showTelemetryGraph
              ? ({
                  "--rovon-timeline-inset-left": `${timelineInsets.left}px`,
                  "--rovon-timeline-inset-right": `${timelineInsets.right}px`,
                } as React.CSSProperties)
              : undefined
          }
          className="flex min-w-0 flex-1 flex-col overflow-hidden bg-neutral-50 dark:bg-neutral-950"
        >
          <CameraGrid
            datasetId={selectedDatasetId}
            datasetCameras={datasetCameras}
            activeClip={committedActiveClip}
            isLoadingMetadata={isLoadingDataset}
            isWaitingForSyncBarrier={isWaitingForSyncBarrier}
            cacheVersion={scanRevision}
            playbackStore={playbackStore}
            spritePreviewStore={spritePreviewStore}
          />

          <TelemetryGraph
            episodeId={committedMediaDetail?.id ?? ""}
            clipsSignature={committedClipsSignature}
            totalFrames={committedMediaDetail?.length ?? 0}
            clipBoundaries={committedMediaDetail?.clip_boundaries ?? []}
            playbackStore={playbackStore}
            telemetryBlockStore={telemetryBlockStore}
            visible={showTelemetryGraph}
            onPlotInsetsChange={handlePlotInsetsChange}
          />

          <TimelineControls
            playbackStore={playbackStore}
            totalFrames={episodeDetail?.length ?? 0}
            fps={episodeDetail?.fps ?? DEFAULT_FPS}
            disabled={!episodeDetail}
            isMutating={isMutatingEpisode}
            canEdit={canEditCurrentEpisode}
            clipBoundaries={episodeDetail?.clip_boundaries ?? []}
            subtasks={episodeDetail?.subtasks}
            isTrimmed={episodeDetail?.is_trimmed ?? false}
            showTelemetryGraph={showTelemetryGraph}
            onToggleTelemetryGraph={handleToggleTelemetryGraph}
            onTrimStart={mutations.handleTrimStartAtLiveFrame}
            onTrimEnd={mutations.handleTrimEndAtLiveFrame}
            onSplit={mutations.handleSplitAtLiveFrame}
            onResetTrim={mutations.handleResetTrimCurrent}
            onUpdateSubtasks={handleUpdateSubtasksCurrent}
            onSubtaskDraggingChange={handleSubtaskDraggingChange}
          />
        </main>

        {showRightPane && (
          <div className="hidden lg:flex lg:w-80 lg:shrink-0">
            <InspectorPane {...sharedInspectorProps} />
          </div>
        )}

        {mobileDrawer !== "none" && (
          <div className="lg:hidden">
            <div
              aria-hidden="true"
              onClick={handleCloseDrawer}
              className="fixed inset-0 z-40 bg-neutral-950/40 dark:bg-black/60"
            />

            {mobileDrawer === "episodes" && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Episodes drawer"
                className="fixed inset-y-0 left-0 z-50 flex w-[calc(min(88vw,320px)+28px)] border-r border-neutral-200 dark:border-neutral-800"
              >
                <EpisodeSidebar
                  {...sharedSidebarProps}
                  onSelectEpisode={handleSelectEpisodeMobile}
                  onOpenImport={handleOpenImportMobile}
                  onClose={handleCloseDrawer}
                />
              </div>
            )}

            {mobileDrawer === "inspector" && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Inspector drawer"
                className="fixed inset-y-0 right-0 z-50 flex w-[min(92vw,360px)] border-l border-neutral-200 dark:border-neutral-800"
              >
                <InspectorPane {...sharedInspectorProps} onClose={handleCloseDrawer} />
              </div>
            )}
          </div>
        )}
      </div>

      <ImportDatasetModal
        open={isImportModalOpen}
        teamId={selectedTeamId || undefined}
        teamName={selectedTeamSummary?.name}
        onOpenChange={setIsImportModalOpen}
        onImportStart={playbackStore.pause}
        onImported={handleImported}
      />

      <ExportDatasetModal
        open={isExportModalOpen}
        datasetId={selectedDatasetId}
        datasetName={displayDatasetName}
        activeEpisodeCount={activeEpisodeCount}
        defaultHfRepoId={activeDatasetSummary?.hf_repo_id}
        defaultCodebaseVersion={activeDatasetSummary?.codebase_version}
        onOpenChange={setIsExportModalOpen}
        onHfExportCompleted={handleHfExportCompleted}
        onExportStateChange={handleExportStateChange}
      />

      <ConflictResolutionDialog
        conflict={conflictDialogState}
        isResolving={isResolvingConflict}
        onAdoptLatest={() => void handleAdoptConflictLatest()}
        onOverwriteWithMine={() => void handleOverwriteConflict()}
        onSkipHistoryConflict={() => void handleSkipConflictHistory()}
      />

      {resetDialogState && (
        <ResetStateDialog
          open={Boolean(resetDialogState)}
          onOpenChange={(open) => {
            if (!open) setResetDialogState(null);
          }}
          mode={resetDialogState.mode}
          datasetId={selectedDatasetId}
          datasetName={displayDatasetName}
          episodeIds={resetDialogState.mode === "episodes" ? resetDialogState.episodeIds : []}
          activeCollaboratorCount={presence.visibleParticipants.filter(
            (p) =>
              p.actor_id !== presence.selfScopedActorId &&
              p.user_id !== authSession.user.id,
          ).length}
          onDatasetResetComplete={(res: ResetDatasetResult) => {
            episodeDetailCacheRef.current.clear();
            setSelectedMergeIds([]);
            setHistoryState(res.history);
            setDraftSyncRevision((prev) => prev + 1);
            setRemoteUpdatedNotice(false);
            setAutoMergedNotice(false);
            void silentlySyncDatasetWindow(selectedDatasetId, undefined);
          }}
          onEpisodesResetComplete={(res: EditMutationResult) => {
            setSelectedMergeIds([]);
            setDraftSyncRevision((prev) => prev + 1);
            void applyStructuralEditResult(res, { pauseAtStart: true });
          }}
        />
      )}
    </div>
  );
}
