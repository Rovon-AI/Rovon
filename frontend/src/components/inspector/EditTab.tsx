import { RotateCcw, Scissors } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { clampNumber } from "@/lib/clipPlayback";
import { useLocale } from "@/lib/i18n";
import type { PlaybackStore } from "@/lib/playbackStore";
import type { EpisodeDetail, EpisodeSummary } from "@/types/rovon";
import { ClipsAccordionSection } from "./ClipsAccordionSection";

export function EditTab({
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
    const episodeChanged = syncedEpisodeIdRef.current !== activeSummaryId;
    const forcedSync = syncedRevisionRef.current !== draftSyncRevision;

    if (episodeChanged || forcedSync) {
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
      const taskDirty = taskDraftRef.current !== syncedBaseTaskRef.current;
      const trimDirty =
        inFrameRef.current !== 0 || outFrameRef.current !== syncedBaseMaxFrameRef.current;

      if (activeSummaryTask !== syncedBaseTaskRef.current) {
        if (!taskDirty || !remoteUpdatedNotice) {
          taskDraftRef.current = activeSummaryTask;
          setTaskDraft(activeSummaryTask);
        } else {
          setPendingRemoteDraftSync(true);
        }
        syncedBaseTaskRef.current = activeSummaryTask;
      }

      if (nextMaxFrame !== syncedBaseMaxFrameRef.current) {
        if (!trimDirty || !remoteUpdatedNotice) {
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

        <ClipsAccordionSection
          episodeId={episode.id}
          clips={episode.clips}
          editDisabled={editDisabled}
          onReorderClips={onReorderClips}
          onUnmergeClip={onUnmergeClip}
        />
      </Accordion>
    </div>
  );
}
