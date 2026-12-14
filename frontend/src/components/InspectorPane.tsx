import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Lock,
  RotateCcw,
  Scissors,
  Trash2,
  Unlink,
  Users,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { UserAvatar } from "@/components/UserAvatar";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchEpisodePreview, isAbortError } from "@/lib/api";
import { clampNumber, getClipsSignature } from "@/lib/clipPlayback";
import { formatMessage, useLocale } from "@/lib/i18n";
import { LruCache } from "@/lib/lruCache";
import type { PlaybackStore } from "@/lib/playbackStore";
import type {
  AxisGroupInfo,
  EpisodeDetail,
  EpisodeSummary,
  ParquetCellValue,
  ParquetPreviewResponse,
  PresenceParticipant,
} from "@/types/rovon";

type InspectorTab = "overview" | "data" | "edit";

const MAX_ARRAY_PREVIEW_ITEMS = 4;
const PREVIEW_CACHE_CAPACITY = 64;

const previewCache = new LruCache<string, ParquetPreviewResponse>(PREVIEW_CACHE_CAPACITY);

interface InspectorPaneProps {
  episode: EpisodeDetail | null;
  selectedSummary?: EpisodeSummary | null;
  playbackStore: PlaybackStore;
  isLoading: boolean;
  isMutating: boolean;
  canEdit?: boolean;
  hasBaseEditPermission?: boolean;
  confirmBeforeDelete: boolean;
  lockedByOther?: PresenceParticipant | null;
  otherEditorsOnEpisode?: PresenceParticipant[];
  isIdleReleased?: boolean;
  idleWarningSecondsLeft?: number | null;
  takenOverByOwnOtherTab?: boolean;
  canForceRelease?: boolean;
  episodeAutoLock?: boolean;
  remoteUpdatedNotice?: boolean;
  draftSyncRevision?: number;
  onContinueEditing?: () => void;
  onResumeEditing?: () => void;
  onForceReleaseLock?: (episodeId: string) => void;
  onApplyRemoteUpdate?: () => void;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
  onTrimEpisode: (episodeId: string, startFrame: number, endFrame: number) => void;
  onResetTrim: (episodeId: string) => void;
  onUpdateTask: (episodeId: string, taskText: string) => void;
  onSplitEpisode: (episodeId: string, splitAtFrame: number) => void;
  onReorderClips: (episodeId: string, clipIndices: number[]) => void;
  onUnmergeClip: (episodeId: string, clipIndex: number) => void;
  onClose?: () => void;
  className?: string;
}

function formatCellValue(value: ParquetCellValue): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_PREVIEW_ITEMS)
      .map((item) => (typeof item === "number" ? item.toFixed(2) : String(item)));
    const suffix = value.length > MAX_ARRAY_PREVIEW_ITEMS ? ", ..." : "";
    return `[${items.join(", ")}${suffix}]`;
  }
  return String(value);
}

function AxisAccordion({
  label,
  info,
  isOpen,
  onToggle,
}: {
  label: string;
  info: AxisGroupInfo;
  isOpen: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="rounded-md border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between px-3 py-2 text-left text-xs transition-colors hover:bg-slate-100 dark:hover:bg-neutral-800"
      >
        <span className="font-mono font-medium tabular-nums text-slate-900 dark:text-neutral-100">
          {label} ({info.dimension} dims)
        </span>
        {isOpen ? (
          <ChevronDown className="h-3.5 w-3.5 text-slate-500 dark:text-neutral-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-slate-500 dark:text-neutral-400" />
        )}
      </button>

      {isOpen && (
        <div className="border-t border-slate-100 bg-slate-50 px-3 py-2 dark:border-neutral-800 dark:bg-neutral-950">
          <ul className="space-y-1 font-mono text-xs tabular-nums text-slate-600 dark:text-neutral-400">
            {info.axis_names.map((axisName, idx) => (
              <li key={`${info.feature_key}:${idx}:${axisName}`} className="truncate">
                <span className="text-slate-400 dark:text-neutral-500">[{idx}]</span>{" "}
                <span className="text-slate-900 dark:text-neutral-100">{axisName}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function EpisodeLifecycleSection({
  targetId,
  episodeIndex,
  isDeleted,
  isMutating,
  confirmBeforeDelete,
  onDeleteEpisode,
  onRestoreEpisode,
}: {
  targetId: string;
  episodeIndex: number;
  isDeleted: boolean;
  isMutating: boolean;
  confirmBeforeDelete: boolean;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
}) {
  if (isDeleted) {
    return (
      <section className="space-y-2.5 rounded-md border border-slate-200 bg-slate-50 p-3 dark:border-neutral-800 dark:bg-neutral-950">
        <div className="flex items-center justify-between gap-2">
          <Badge variant="outline" className="border-slate-300 bg-white text-slate-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300">
            Marked as Deleted
          </Badge>
          <span className="text-xs text-slate-500 dark:text-neutral-400">Excluded from export</span>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={isMutating}
          onClick={() => onRestoreEpisode(targetId)}
          className="h-8 w-full border-slate-200 bg-white text-xs font-medium text-blue-700 hover:bg-blue-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-blue-400 dark:hover:bg-blue-950/60"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          <span>Restore (Undo)</span>
        </Button>
      </section>
    );
  }

  if (!confirmBeforeDelete) {
    return (
      <section>
        <Button
          variant="outline"
          size="sm"
          disabled={isMutating}
          onClick={() => onDeleteEpisode(targetId)}
          className="h-8 w-full border-rose-200 bg-white text-xs font-medium text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:border-rose-900/80 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/60 dark:hover:text-rose-300"
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete Episode</span>
        </Button>
      </section>
    );
  }

  return (
    <section>
      <AlertDialog>
        <AlertDialogTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              disabled={isMutating}
              className="h-8 w-full border-rose-200 bg-white text-xs font-medium text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:border-rose-900/80 dark:bg-neutral-900 dark:text-rose-400 dark:hover:bg-rose-950/60 dark:hover:text-rose-300"
            />
          }
        >
          <Trash2 className="h-3.5 w-3.5" />
          <span>Delete Episode</span>
        </AlertDialogTrigger>
        <AlertDialogContent className="border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm font-semibold text-slate-900 dark:text-neutral-50">
              Delete Episode #{episodeIndex}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs leading-relaxed text-slate-500 dark:text-neutral-400">
              This performs a non-destructive logical deletion. Source Parquet and MP4 files
              remain untouched on disk, and you can restore this episode at any time via
              Undo. Deleted episodes are excluded when exporting a clean ZIP.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="border-t border-slate-100 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950">
            <AlertDialogCancel className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => onDeleteEpisode(targetId)}
              className="bg-rose-600 text-xs text-white hover:bg-rose-700"
            >
              Mark as Deleted
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function formatShortUpdatedAt(iso: string | null | undefined): string {
  if (!iso) {
    return "";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${m}/${d} ${hh}:${mm}`;
}

function OverviewTab({
  episode,
  selectedSummary,
  isMutating,
  canEdit,
  confirmBeforeDelete,
  onDeleteEpisode,
  onRestoreEpisode,
}: {
  episode: EpisodeDetail;
  selectedSummary?: EpisodeSummary | null;
  isMutating: boolean;
  canEdit: boolean;
  confirmBeforeDelete: boolean;
  onDeleteEpisode: (episodeId: string) => void;
  onRestoreEpisode: (episodeId: string) => void;
}) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;
  const [openState, setOpenState] = useState<boolean>(false);
  const [openAction, setOpenAction] = useState<boolean>(false);

  const liveId = selectedSummary?.id ?? episode.id;
  const liveEpisodeIndex = selectedSummary?.episode_index ?? episode.episode_index;
  const liveIsDeleted = selectedSummary?.is_deleted ?? episode.is_deleted;
  const liveTaskSummary = selectedSummary?.task_summary ?? episode.task_summary;
  const liveLength = selectedSummary?.length ?? episode.length;
  const liveDurationS = selectedSummary?.duration_s ?? episode.duration_s;
  const updatedByUser = selectedSummary?.updated_by_user ?? episode.updated_by_user ?? null;
  const updatedAtLabel = formatShortUpdatedAt(selectedSummary?.updated_at ?? episode.updated_at);

  return (
    <div className="flex-1 space-y-5 overflow-y-auto p-4">
      <EpisodeLifecycleSection
        targetId={liveId}
        episodeIndex={liveEpisodeIndex}
        isDeleted={liveIsDeleted}
        isMutating={isMutating || !canEdit}
        confirmBeforeDelete={confirmBeforeDelete}
        onDeleteEpisode={onDeleteEpisode}
        onRestoreEpisode={onRestoreEpisode}
      />

      <section>
        <h3 className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Task
        </h3>
        <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs leading-relaxed text-slate-800 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-200">
          {liveTaskSummary}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Metadata
        </h3>
        <div className="grid grid-cols-2 gap-3 rounded-md border border-slate-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-950">
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">Robot</div>
            <div className="mt-0.5 font-mono text-xs font-medium text-slate-900 dark:text-neutral-100">
              {episode.robot_type ?? "unknown"}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">FPS</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900 dark:text-neutral-100">
              {episode.fps} Hz
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">Frames</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900 dark:text-neutral-100">
              {liveLength}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-neutral-400">Duration</div>
            <div className="mt-0.5 font-mono text-xs font-medium tabular-nums text-slate-900 dark:text-neutral-100">
              {liveDurationS.toFixed(2)}s
            </div>
          </div>
          <div className="col-span-2 border-t border-slate-100 pt-2.5 dark:border-neutral-800">
            <div className="text-xs text-slate-500 dark:text-neutral-400">{c.updatedByLabel}</div>
            {updatedByUser ? (
              <div className="mt-1 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <UserAvatar
                    displayName={updatedByUser.display_name}
                    username={updatedByUser.username}
                    avatarUrl={updatedByUser.avatar_url}
                    size="xs"
                    className="h-4 w-4 text-[9px]"
                  />
                  <span className="truncate text-xs font-medium text-slate-900 dark:text-neutral-100">
                    {updatedByUser.display_name}
                  </span>
                  <span className="truncate font-mono text-[11px] text-slate-500 dark:text-neutral-400">
                    @{updatedByUser.username}
                  </span>
                </div>
                {updatedAtLabel && (
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-400 dark:text-neutral-500">
                    {updatedAtLabel}
                  </span>
                )}
              </div>
            ) : (
              <div className="mt-0.5 font-mono text-xs text-slate-500 dark:text-neutral-400">
                {c.updatedByNone}
              </div>
            )}
          </div>
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Cameras
        </h3>
        <div className="divide-y divide-slate-100 rounded-md border border-slate-200 bg-white px-3 py-1 dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-950">
          {episode.cameras.map((cam) => (
            <div
              key={cam.camera_key}
              className="flex items-center justify-between gap-2 py-1.5 text-xs"
            >
              <span title={cam.camera_key} className="truncate text-slate-700 dark:text-neutral-200">
                {cam.label || cam.camera_key}
              </span>
              <span className="shrink-0 font-mono tabular-nums text-slate-500 dark:text-neutral-400">
                {cam.width && cam.height ? `${cam.width}×${cam.height}` : "—"}
              </span>
            </div>
          ))}
        </div>
      </section>

      {(episode.state_info || episode.action_info) && (
        <section>
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
            State &amp; Action
          </h3>
          <div className="space-y-2">
            {episode.state_info && (
              <AxisAccordion
                label="observation.state"
                info={episode.state_info}
                isOpen={openState}
                onToggle={() => setOpenState((prev) => !prev)}
              />
            )}
            {episode.action_info && (
              <AxisAccordion
                label="action"
                info={episode.action_info}
                isOpen={openAction}
                onToggle={() => setOpenAction((prev) => !prev)}
              />
            )}
          </div>
        </section>
      )}
    </div>
  );
}

function DataTab({
  episodeId,
  clipsSignature,
  isActive,
}: {
  episodeId: string;
  clipsSignature: string;
  isActive: boolean;
}) {
  const cacheKey = episodeId ? `${episodeId}:${clipsSignature}` : "";
  // Why: Initialize null so SSR and initial client hydration match before post-mount cache read.
  const [preview, setPreview] = useState<ParquetPreviewResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");

  // Fetch heavy Parquet preview rows only when the user actually opens the Data tab.
  useEffect(() => {
    if (!isActive || !episodeId || !cacheKey) {
      return;
    }
    const cached = previewCache.get(cacheKey);
    if (cached) {
      setPreview(cached);
      setIsLoading(false);
      setErrorMessage("");
      return;
    }

    const controller = new AbortController();
    setIsLoading(true);
    setErrorMessage("");
    fetchEpisodePreview(episodeId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          previewCache.set(cacheKey, res);
          setPreview(res);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && !isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "Failed to load Parquet preview");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [isActive, episodeId, cacheKey]);

  if (isLoading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-xs text-slate-500 dark:text-neutral-400">
        <Loader2 className="h-4 w-4 animate-spin text-slate-400 dark:text-neutral-500" />
        <span>Loading Parquet preview...</span>
      </div>
    );
  }

  if (errorMessage) {
    return (
      <div className="p-4">
        <div className="rounded-md border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
          {errorMessage}
        </div>
      </div>
    );
  }

  const columns = preview?.parquet_columns ?? [];
  const rows = preview?.preview_rows ?? [];

  return (
    <div className="flex-1 space-y-5 overflow-y-auto p-4">
      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Parquet Columns
        </h3>
        <div className="divide-y divide-slate-100 rounded-md border border-slate-200 bg-white px-3 py-1 dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-950">
          {columns.map((col) => (
            <div
              key={col.name}
              className="flex items-center justify-between gap-2 py-1.5 font-mono text-xs"
            >
              <span className="truncate font-medium text-slate-900 dark:text-neutral-100">{col.name}</span>
              <span className="shrink-0 text-slate-500 dark:text-neutral-400">{col.arrow_type}</span>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-neutral-500">
          Preview (Top 10 Rows)
        </h3>
        {rows.length === 0 ? (
          <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-xs text-slate-500 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
            No preview rows available
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-950">
            <table className="w-full border-collapse text-left font-mono text-xs tabular-nums">
              <thead className="border-b border-slate-200 bg-slate-50 text-slate-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
                <tr>
                  {columns.map((col) => (
                    <th
                      key={col.name}
                      className="whitespace-nowrap px-2.5 py-1.5 font-semibold"
                    >
                      {col.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-neutral-800/80">
                {rows.map((row, rowIdx) => (
                  <tr key={rowIdx} className="hover:bg-slate-100 dark:hover:bg-neutral-900">
                    {columns.map((col) => (
                      <td
                        key={`${rowIdx}:${col.name}`}
                        className="whitespace-nowrap px-2.5 py-1.5 text-slate-700 dark:text-neutral-300"
                      >
                        {formatCellValue(row[col.name] ?? null)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function EditTab({
  episode,
  selectedSummary,
  playbackStore,
  isMutating,
  canEdit,
  remoteUpdatedNotice = false,
  draftSyncRevision = 0,
  onApplyRemoteUpdate,
  onTrimEpisode,
  onResetTrim,
  onUpdateTask,
  onSplitEpisode,
  onReorderClips,
  onUnmergeClip,
}: {
  episode: EpisodeDetail;
  selectedSummary?: EpisodeSummary | null;
  playbackStore: PlaybackStore;
  isMutating: boolean;
  canEdit: boolean;
  remoteUpdatedNotice?: boolean;
  draftSyncRevision?: number;
  onApplyRemoteUpdate?: () => void;
  onTrimEpisode: (episodeId: string, startFrame: number, endFrame: number) => void;
  onResetTrim: (episodeId: string) => void;
  onUpdateTask: (episodeId: string, taskText: string) => void;
  onSplitEpisode: (episodeId: string, splitAtFrame: number) => void;
  onReorderClips: (episodeId: string, clipIndices: number[]) => void;
  onUnmergeClip: (episodeId: string, clipIndex: number) => void;
}) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;
  const isScrubbingPending = Boolean(selectedSummary && selectedSummary.id !== episode.id);
  const editDisabled = isMutating || isScrubbingPending || !canEdit;
  const activeSummaryId = selectedSummary?.id ?? episode.id;
  const activeSummaryTask = selectedSummary?.task_summary ?? episode.task_summary;
  const activeSummaryLength = selectedSummary?.length ?? episode.length;
  const activeSummaryTrimmed = selectedSummary?.is_trimmed ?? episode.is_trimmed;
  const maxFrame = Math.max(0, activeSummaryLength - 1);

  const [inFrame, setInFrame] = useState<number>(0);
  const [outFrame, setOutFrame] = useState<number>(maxFrame);
  const [taskDraft, setTaskDraft] = useState<string>(activeSummaryTask);
  const [pendingRemoteDraftSync, setPendingRemoteDraftSync] = useState<boolean>(false);
  const [openSections, setOpenSections] = useState<string[]>(() =>
    episode.clips.length >= 2 ? ["trim", "task", "clips"] : ["trim", "task"],
  );

  const syncedEpisodeIdRef = useRef<string>(activeSummaryId);
  const syncedRevisionRef = useRef<number>(draftSyncRevision);
  const syncedBaseTaskRef = useRef<string>(activeSummaryTask);
  const syncedBaseMaxFrameRef = useRef<number>(maxFrame);
  const taskDraftRef = useRef<string>(activeSummaryTask);
  const inFrameRef = useRef<number>(0);
  const outFrameRef = useRef<number>(maxFrame);

  const updateInFrame = useCallback((nextValue: number) => {
    inFrameRef.current = nextValue;
    setInFrame(nextValue);
  }, []);

  const updateOutFrame = useCallback((nextValue: number) => {
    outFrameRef.current = nextValue;
    setOutFrame(nextValue);
  }, []);

  const updateTaskDraft = useCallback((nextValue: string) => {
    taskDraftRef.current = nextValue;
    setTaskDraft(nextValue);
  }, []);

  const setInLabelRef = useRef<HTMLSpanElement | null>(null);
  const setOutLabelRef = useRef<HTMLSpanElement | null>(null);
  const splitLine1Ref = useRef<HTMLDivElement | null>(null);
  const splitLine2Ref = useRef<HTMLDivElement | null>(null);
  const splitBtnLabelRef = useRef<HTMLSpanElement | null>(null);
  const splitBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const nextMaxFrame = Math.max(0, activeSummaryLength - 1);
    if (
      syncedEpisodeIdRef.current !== activeSummaryId ||
      syncedRevisionRef.current !== draftSyncRevision
    ) {
      syncedEpisodeIdRef.current = activeSummaryId;
      syncedRevisionRef.current = draftSyncRevision;
      syncedBaseTaskRef.current = activeSummaryTask;
      syncedBaseMaxFrameRef.current = nextMaxFrame;
      inFrameRef.current = 0;
      outFrameRef.current = nextMaxFrame;
      taskDraftRef.current = activeSummaryTask;
      setInFrame(0);
      setOutFrame(nextMaxFrame);
      setTaskDraft(activeSummaryTask);
      setPendingRemoteDraftSync(false);
    } else {
      const taskChanged = activeSummaryTask !== syncedBaseTaskRef.current;
      const lengthChanged = nextMaxFrame !== syncedBaseMaxFrameRef.current;
      if (taskChanged) {
        if (!remoteUpdatedNotice || taskDraftRef.current === syncedBaseTaskRef.current) {
          taskDraftRef.current = activeSummaryTask;
          setTaskDraft(activeSummaryTask);
        } else {
          setPendingRemoteDraftSync(true);
        }
        syncedBaseTaskRef.current = activeSummaryTask;
      }
      if (lengthChanged) {
        if (
          !remoteUpdatedNotice ||
          (inFrameRef.current === 0 && outFrameRef.current === syncedBaseMaxFrameRef.current)
        ) {
          inFrameRef.current = 0;
          outFrameRef.current = nextMaxFrame;
          setInFrame(0);
          setOutFrame(nextMaxFrame);
        } else {
          setPendingRemoteDraftSync(true);
        }
        syncedBaseMaxFrameRef.current = nextMaxFrame;
      }
    }

    setOpenSections((prev) => {
      if (episode.clips.length >= 2 && !prev.includes("clips")) {
        return [...prev, "clips"];
      }
      return prev;
    });
  }, [
    activeSummaryId,
    activeSummaryLength,
    activeSummaryTask,
    draftSyncRevision,
    episode.clips.length,
    remoteUpdatedNotice,
  ]);

  const handleApplyRemoteDrafts = () => {
    const nextMaxFrame = Math.max(0, activeSummaryLength - 1);
    syncedBaseTaskRef.current = activeSummaryTask;
    syncedBaseMaxFrameRef.current = nextMaxFrame;
    inFrameRef.current = 0;
    outFrameRef.current = nextMaxFrame;
    taskDraftRef.current = activeSummaryTask;
    setInFrame(0);
    setOutFrame(nextMaxFrame);
    setTaskDraft(activeSummaryTask);
    setPendingRemoteDraftSync(false);
    onApplyRemoteUpdate?.();
  };

  const syncFrameLabels = useCallback(
    (frameIndex: number) => {
      const clamped = clampNumber(frameIndex, 0, maxFrame);
      const validSplit = clamped >= 1 && clamped < activeSummaryLength;
      if (setInLabelRef.current) {
        setInLabelRef.current.textContent = `Set In (#${clamped})`;
      }
      if (setOutLabelRef.current) {
        setOutLabelRef.current.textContent = `Set Out (#${clamped})`;
      }
      if (splitBtnLabelRef.current) {
        splitBtnLabelRef.current.textContent = `Split at Frame #${clamped} (S)`;
      }
      if (splitBtnRef.current) {
        splitBtnRef.current.disabled = editDisabled || !validSplit;
      }
      if (splitLine1Ref.current && splitLine2Ref.current) {
        if (validSplit) {
          splitLine1Ref.current.textContent = `Part 1: 0 .. ${clamped - 1} (${clamped}f)`;
          splitLine2Ref.current.textContent = `Part 2: ${clamped} .. ${maxFrame} (${activeSummaryLength - clamped}f)`;
          splitLine2Ref.current.style.display = "block";
        } else {
          splitLine1Ref.current.textContent = `Move playhead to frame 1..${maxFrame} to split.`;
          splitLine2Ref.current.style.display = "none";
        }
      }
    },
    [activeSummaryLength, editDisabled, maxFrame],
  );

  useEffect(() => {
    syncFrameLabels(playbackStore.getCurrentFrame());
    return playbackStore.subscribeFrame((frame) => {
      syncFrameLabels(frame);
    });
  }, [playbackStore, syncFrameLabels]);

  const canApplyTrim =
    !editDisabled && inFrame >= 0 && outFrame >= inFrame && outFrame <= maxFrame;
  const canSaveTask = !editDisabled && taskDraft.trim().length > 0;

  const moveClip = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= episode.clips.length) {
      return;
    }
    const order = episode.clips.map((_, idx) => idx);
    [order[index], order[target]] = [order[target], order[index]];
    onReorderClips(episode.id, order);
  };

  return (
    <div className="flex-1 overflow-y-auto px-4 py-2">
      {(pendingRemoteDraftSync || remoteUpdatedNotice) && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-blue-200 bg-blue-50 px-2.5 py-2 text-[11px] text-blue-800 dark:border-blue-800/80 dark:bg-blue-950/50 dark:text-blue-200">
          <span className="min-w-0 flex-1">{c.remoteUpdatedNotice}</span>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={handleApplyRemoteDrafts}
            className="h-6 shrink-0 rounded border-blue-300 bg-white px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-100 dark:border-blue-700 dark:bg-neutral-900 dark:text-blue-300 dark:hover:bg-blue-950"
          >
            {c.applyLatestButton}
          </Button>
        </div>
      )}
      {!canEdit && (
        <div className="mb-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
          Read-only permission: curation edits are disabled for your role.
        </div>
      )}
      <Accordion
        multiple
        value={openSections}
        onValueChange={(val) => setOpenSections(val.map(String))}
      >
        <AccordionItem value="trim">
          <AccordionTrigger>
            <span className="flex items-center gap-2">
              <span>Trim</span>
              {activeSummaryTrimmed && (
                <Badge
                  variant="outline"
                  className="border-blue-200 bg-blue-50 px-1.5 py-0 text-[10px] text-blue-700 dark:border-blue-800/80 dark:bg-blue-950/60 dark:text-blue-300"
                >
                  Trimmed
                </Badge>
              )}
            </span>
          </AccordionTrigger>
          <AccordionContent className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="block text-[11px] text-slate-500 dark:text-neutral-400">In Frame</label>
                <Input
                  type="number"
                  min={0}
                  max={maxFrame}
                  value={inFrame}
                  disabled={editDisabled}
                  onChange={(e) => updateInFrame(Number(e.target.value))}
                  className="h-8 border-slate-200 bg-slate-50 font-mono text-xs tabular-nums dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={editDisabled}
                  onClick={() => updateInFrame(playbackStore.getLiveFrame())}
                  className="w-full border-slate-200 bg-white text-[11px] text-slate-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                >
                  <span ref={setInLabelRef}>Set In (#0)</span>
                </Button>
              </div>

              <div className="space-y-1">
                <label className="block text-[11px] text-slate-500 dark:text-neutral-400">Out Frame</label>
                <Input
                  type="number"
                  min={0}
                  max={maxFrame}
                  value={outFrame}
                  disabled={editDisabled}
                  onChange={(e) => updateOutFrame(Number(e.target.value))}
                  className="h-8 border-slate-200 bg-slate-50 font-mono text-xs tabular-nums dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={editDisabled}
                  onClick={() => updateOutFrame(playbackStore.getLiveFrame())}
                  className="w-full border-slate-200 bg-white text-[11px] text-slate-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                >
                  <span ref={setOutLabelRef}>Set Out (#{maxFrame})</span>
                </Button>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={!canApplyTrim}
                onClick={() => onTrimEpisode(episode.id, inFrame, outFrame)}
                className="h-8 flex-1 bg-blue-600 text-xs text-white hover:bg-blue-700 dark:hover:bg-blue-500"
              >
                Apply Trim ({Math.max(0, outFrame - inFrame + 1)}f)
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={editDisabled || !activeSummaryTrimmed}
                onClick={() => onResetTrim(episode.id)}
                title="Reset all clips to full source frame range"
                className="h-8 border-slate-200 bg-white text-xs text-slate-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>Reset</span>
              </Button>
            </div>
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value="task">
          <AccordionTrigger>Task</AccordionTrigger>
          <AccordionContent className="space-y-2.5">
            <Input
              type="text"
              value={taskDraft}
              disabled={editDisabled}
              onChange={(e) => updateTaskDraft(e.target.value)}
              placeholder="Enter task instruction..."
              className="h-8 border-slate-200 bg-slate-50 text-xs text-slate-900 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:focus-visible:bg-neutral-950"
            />
            <Button
              type="button"
              size="sm"
              disabled={!canSaveTask || taskDraft.trim() === activeSummaryTask}
              onClick={() => onUpdateTask(episode.id, taskDraft)}
              className="h-8 w-full bg-slate-900 text-xs text-white hover:bg-slate-800 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-white"
            >
              Save Task
            </Button>
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value="split">
          <AccordionTrigger>Split</AccordionTrigger>
          <AccordionContent className="space-y-2.5">
            <div className="space-y-1 rounded-md border border-slate-200 bg-slate-50 p-2.5 font-mono text-[11px] text-slate-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
              <div ref={splitLine1Ref}>Move playhead to frame 1..{maxFrame} to split.</div>
              <div ref={splitLine2Ref} className="hidden" />
            </div>
            <Button
              ref={splitBtnRef}
              type="button"
              variant="outline"
              size="sm"
              disabled={editDisabled}
              onClick={() => {
                const target = playbackStore.getLiveFrame();
                if (target >= 1 && target < activeSummaryLength) {
                  onSplitEpisode(episode.id, target);
                }
              }}
              className="h-8 w-full border-slate-200 bg-white text-xs font-medium text-slate-800 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <Scissors className="h-3.5 w-3.5" />
              <span ref={splitBtnLabelRef}>Split at Frame #0 (S)</span>
            </Button>
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value="clips">
          <AccordionTrigger>
            <span className="flex items-center gap-2">
              <span>Clips / Merge</span>
              <Badge
                variant="outline"
                className="border-slate-200 bg-slate-50 px-1.5 py-0 font-mono text-[10px] text-slate-600 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300"
              >
                {episode.clips.length}
              </Badge>
            </span>
          </AccordionTrigger>
          <AccordionContent className="space-y-2">
            {episode.clips.map((clip, idx) => (
              <div
                key={`${clip.source_episode_id}:${clip.clip_index}:${clip.start_frame}:${clip.end_frame}`}
                className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-2 dark:border-neutral-800 dark:bg-neutral-950"
              >
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-medium text-slate-900 dark:text-neutral-100">
                    Clip #{idx + 1} · Src #{String(clip.source_episode_index).padStart(2, "0")}
                  </div>
                  <div className="font-mono text-[11px] text-slate-500 dark:text-neutral-400">
                    [{clip.start_frame}..{clip.end_frame}f] ({clip.frame_count}f)
                  </div>
                </div>

                {episode.clips.length >= 2 && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      disabled={editDisabled || idx === 0}
                      onClick={() => moveClip(idx, -1)}
                      title="Move clip up"
                      aria-label={`Move clip ${idx + 1} up`}
                      className="border-slate-200 bg-white text-slate-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    >
                      <ArrowUp className="h-3 w-3" />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      disabled={editDisabled || idx === episode.clips.length - 1}
                      onClick={() => moveClip(idx, 1)}
                      title="Move clip down"
                      aria-label={`Move clip ${idx + 1} down`}
                      className="border-slate-200 bg-white text-slate-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    >
                      <ArrowDown className="h-3 w-3" />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-xs"
                      disabled={editDisabled}
                      onClick={() => onUnmergeClip(episode.id, idx)}
                      title="Extract clip into a separate episode"
                      aria-label={`Unmerge clip ${idx + 1}`}
                      className="border-slate-200 bg-white text-slate-600 hover:text-rose-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800 dark:hover:text-rose-400"
                    >
                      <Unlink className="h-3 w-3" />
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  );
}

function InspectorPaneInner({
  episode,
  selectedSummary,
  playbackStore,
  isLoading,
  isMutating,
  canEdit = true,
  hasBaseEditPermission = true,
  confirmBeforeDelete,
  lockedByOther = null,
  otherEditorsOnEpisode = [],
  isIdleReleased = false,
  idleWarningSecondsLeft = null,
  takenOverByOwnOtherTab = false,
  canForceRelease = false,
  episodeAutoLock = false,
  remoteUpdatedNotice = false,
  draftSyncRevision = 0,
  onContinueEditing,
  onResumeEditing,
  onForceReleaseLock,
  onApplyRemoteUpdate,
  onDeleteEpisode,
  onRestoreEpisode,
  onTrimEpisode,
  onResetTrim,
  onUpdateTask,
  onSplitEpisode,
  onReorderClips,
  onUnmergeClip,
  onClose,
  className = "",
}: InspectorPaneProps) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;
  const [activeTab, setActiveTab] = useState<InspectorTab>("overview");
  const clipsSignature = episode ? getClipsSignature(episode.clips) : "";
  const liveEpisodeIndex = selectedSummary?.episode_index ?? episode?.episode_index ?? 0;

  return (
    <aside
      className={`flex h-full w-full flex-col border-l border-slate-200 bg-white lg:w-80 lg:shrink-0 dark:border-neutral-800 dark:bg-neutral-900 ${className}`}
    >
      {onClose && (
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-200 px-3 dark:border-neutral-800">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-neutral-400">
            Inspector
          </span>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close inspector drawer"
            className="text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      )}
      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as InspectorTab)}
      >
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="data">Data</TabsTrigger>
          <TabsTrigger value="edit">Edit</TabsTrigger>
        </TabsList>

        {isLoading ? (
          <div className="flex flex-1 items-center justify-center text-xs text-slate-500 dark:text-neutral-400">
            Loading inspector...
          </div>
        ) : !episode ? (
          <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-slate-500 dark:text-neutral-400">
            Select an episode to inspect metadata and edit clips
          </div>
        ) : (
          <>
            {lockedByOther && (
              <div className="border-b border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900/80 dark:bg-amber-950/40 dark:text-amber-200">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-start gap-2">
                    <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-400" strokeWidth={1.75} />
                    <div className="min-w-0">
                      <div className="font-semibold">
                        {formatMessage(c.lockedByBannerTitle, {
                          name: lockedByOther.display_name,
                          username: lockedByOther.username,
                        })}
                      </div>
                      <p className="mt-0.5 text-[11px] text-amber-800/90 dark:text-amber-300/90">
                        {c.lockedByBannerDesc}
                      </p>
                    </div>
                  </div>
                  {canForceRelease && onForceReleaseLock && (
                    <AlertDialog>
                      <AlertDialogTrigger
                        render={
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="h-6 shrink-0 rounded border-amber-300 bg-white px-2 text-[11px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-950"
                          />
                        }
                      >
                        {c.forceUnlockButton}
                      </AlertDialogTrigger>
                      <AlertDialogContent className="border border-slate-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
                        <AlertDialogHeader>
                          <AlertDialogTitle className="text-sm font-semibold">
                            {c.forceUnlockConfirmTitle}
                          </AlertDialogTitle>
                          <AlertDialogDescription className="text-xs leading-relaxed text-slate-600 dark:text-neutral-400">
                            {formatMessage(c.forceUnlockConfirmBody, {
                              name: lockedByOther.display_name,
                              username: lockedByOther.username,
                              episode: liveEpisodeIndex,
                            })}
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel className="text-xs">
                            {messages.common.cancel}
                          </AlertDialogCancel>
                          <AlertDialogAction
                            onClick={() => onForceReleaseLock(episode.id)}
                            className="bg-amber-600 text-xs text-white hover:bg-amber-700"
                          >
                            {c.forceUnlockButton}
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  )}
                </div>
              </div>
            )}

            {!lockedByOther && (isIdleReleased || takenOverByOwnOtherTab) && (
              <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-2.5 text-xs text-zinc-800 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-200">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold">
                      {takenOverByOwnOtherTab ? c.takenOverTitle : c.idleReleasedTitle}
                    </div>
                    <p className="mt-0.5 text-[11px] text-zinc-600 dark:text-neutral-400">
                      {takenOverByOwnOtherTab ? c.takenOverDesc : c.idleReleasedDesc}
                    </p>
                  </div>
                  {hasBaseEditPermission && onResumeEditing && (
                    <Button
                      type="button"
                      size="xs"
                      onClick={onResumeEditing}
                      className="h-6 shrink-0 rounded bg-[#0a4c95] px-2 text-[11px] font-medium text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
                    >
                      {c.resumeEditingButton}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {!lockedByOther &&
              !isIdleReleased &&
              !takenOverByOwnOtherTab &&
              idleWarningSecondsLeft !== null && (
                <div className="border-b border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900 dark:border-amber-900/80 dark:bg-amber-950/40 dark:text-amber-200">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      <Clock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700 dark:text-amber-400" strokeWidth={1.75} />
                      <div className="min-w-0">
                        <div className="font-semibold">{c.idleWarningTitle}</div>
                        <p className="mt-0.5 font-mono text-[11px] tabular-nums text-amber-800 dark:text-amber-300">
                          {formatMessage(c.idleWarningDesc, { seconds: idleWarningSecondsLeft })}
                        </p>
                      </div>
                    </div>
                    {onContinueEditing && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={onContinueEditing}
                        className="h-6 shrink-0 rounded border-amber-300 bg-white px-2 text-[11px] font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-950"
                      >
                        {c.continueEditingButton}
                      </Button>
                    )}
                  </div>
                </div>
              )}

            {!episodeAutoLock && otherEditorsOnEpisode.length > 0 && (
              <div className="flex items-center gap-2 border-b border-blue-200 bg-blue-50/70 px-3 py-2 text-[11px] text-blue-900 dark:border-blue-900/80 dark:bg-blue-950/40 dark:text-blue-200">
                <Users className="h-3.5 w-3.5 shrink-0 text-blue-700 dark:text-blue-400" strokeWidth={1.75} />
                <span className="truncate">
                  {formatMessage(c.softConcurrentBanner, {
                    names: otherEditorsOnEpisode.map((p) => `@${p.username}`).join(", "),
                  })}
                </span>
              </div>
            )}

            <TabsContent value="overview">
              <OverviewTab
                episode={episode}
                selectedSummary={selectedSummary}
                isMutating={isMutating}
                canEdit={canEdit}
                confirmBeforeDelete={confirmBeforeDelete}
                onDeleteEpisode={onDeleteEpisode}
                onRestoreEpisode={onRestoreEpisode}
              />
            </TabsContent>

            <TabsContent value="data">
              <DataTab
                episodeId={episode.id}
                clipsSignature={clipsSignature}
                isActive={activeTab === "data"}
              />
            </TabsContent>

            <TabsContent value="edit">
              <EditTab
                episode={episode}
                selectedSummary={selectedSummary}
                playbackStore={playbackStore}
                isMutating={isMutating}
                canEdit={canEdit}
                remoteUpdatedNotice={remoteUpdatedNotice}
                draftSyncRevision={draftSyncRevision}
                onApplyRemoteUpdate={onApplyRemoteUpdate}
                onTrimEpisode={onTrimEpisode}
                onResetTrim={onResetTrim}
                onUpdateTask={onUpdateTask}
                onSplitEpisode={onSplitEpisode}
                onReorderClips={onReorderClips}
                onUnmergeClip={onUnmergeClip}
              />
            </TabsContent>
          </>
        )}
      </Tabs>
    </aside>
  );
}

export const InspectorPane = memo(InspectorPaneInner);
InspectorPane.displayName = "InspectorPane";
