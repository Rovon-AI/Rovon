import { RotateCcw, Scissors } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { clampNumber } from "@/lib/clipPlayback";
import {
  computeEditDraftDirtyState,
  mergePartialRemoteEpisodeDrafts,
  type EditDraftBaseline,
  type EditDraftDirtyState,
} from "@/lib/collaboration";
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
  draftSyncRevision = 0,
  partialSyncRevision = 0,
  onDirtyStateChange,
  onTrimEpisode,
  onResetTrim,
  onOpenResetEpisode,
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
  draftSyncRevision?: number;
  partialSyncRevision?: number;
  onDirtyStateChange?: (state: EditDraftDirtyState) => void;
  onTrimEpisode: (episodeId: string, startFrame: number, endFrame: number) => void;
  onResetTrim: (episodeId: string) => void;
  onOpenResetEpisode?: (episodeId: string) => void;
  onUpdateTask: (episodeId: string, taskText: string) => void;
  onSplitEpisode: (episodeId: string, splitAtFrame: number) => void;
  onReorderClips: (episodeId: string, clipIndices: number[]) => void;
  onUnmergeClip: (episodeId: string, clipIndex: number) => void;
}) {
  const { messages } = useLocale();
  const isScrubbingPending = Boolean(selectedSummary && selectedSummary.id !== episode.id);
  const editDisabled = isMutating || isScrubbingPending || !canEdit;
  const baseTask = episode.task_summary;
  const baseLength = episode.length;
  const baseTrimmed = episode.is_trimmed;
  const maxFrame = Math.max(0, baseLength - 1);

  const [inFrame, setInFrame] = useState<number>(0);
  const [outFrame, setOutFrame] = useState<number>(maxFrame);
  const [taskDraft, setTaskDraft] = useState<string>(baseTask);
  const [syncedBaseline, setSyncedBaseline] = useState<EditDraftBaseline>(() => ({
    episodeId: episode.id,
    task: baseTask,
    maxFrame,
  }));
  const [openSections, setOpenSections] = useState<string[]>(() =>
    episode.clips.length >= 2 ? ["trim", "task", "clips"] : ["trim", "task"],
  );

  const syncedBaselineRef = useRef<EditDraftBaseline>(syncedBaseline);
  const syncedDraftRevRef = useRef<number>(draftSyncRevision);
  const syncedPartialRevRef = useRef<number>(partialSyncRevision);
  const taskDraftRef = useRef<string>(baseTask);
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
    const nextBaseline: EditDraftBaseline = {
      episodeId: episode.id,
      task: baseTask,
      maxFrame,
    };
    const episodeChanged = syncedBaselineRef.current.episodeId !== episode.id;
    const forcedFullSync = syncedDraftRevRef.current !== draftSyncRevision;
    const partialSyncRequested = syncedPartialRevRef.current !== partialSyncRevision;
    const baselineChanged =
      syncedBaselineRef.current.task !== nextBaseline.task ||
      syncedBaselineRef.current.maxFrame !== nextBaseline.maxFrame;

    if (episodeChanged || forcedFullSync) {
      syncedBaselineRef.current = nextBaseline;
      syncedDraftRevRef.current = draftSyncRevision;
      syncedPartialRevRef.current = partialSyncRevision;
      inFrameRef.current = 0;
      outFrameRef.current = maxFrame;
      taskDraftRef.current = baseTask;
      setSyncedBaseline(nextBaseline);
      setInFrame(0);
      setOutFrame(maxFrame);
      setTaskDraft(baseTask);
    } else if (partialSyncRequested || baselineChanged) {
      const merged = mergePartialRemoteEpisodeDrafts(
        {
          taskDraft: taskDraftRef.current,
          inFrame: inFrameRef.current,
          outFrame: outFrameRef.current,
        },
        syncedBaselineRef.current,
        nextBaseline,
      );
      syncedBaselineRef.current = nextBaseline;
      syncedPartialRevRef.current = partialSyncRevision;
      inFrameRef.current = merged.inFrame;
      outFrameRef.current = merged.outFrame;
      taskDraftRef.current = merged.taskDraft;
      setSyncedBaseline(nextBaseline);
      setInFrame(merged.inFrame);
      setOutFrame(merged.outFrame);
      setTaskDraft(merged.taskDraft);
    }

    setOpenSections((prev) => {
      if (episode.clips.length >= 2 && !prev.includes("clips")) {
        return [...prev, "clips"];
      }
      return prev;
    });
  }, [
    baseTask,
    draftSyncRevision,
    episode.clips.length,
    episode.id,
    maxFrame,
    partialSyncRevision,
  ]);

  const dirtyState = useMemo(
    () =>
      syncedBaseline.episodeId === episode.id
        ? computeEditDraftDirtyState({ taskDraft, inFrame, outFrame }, syncedBaseline)
        : { isDirty: false, isTaskDirty: false, isTrimDirty: false },
    [episode.id, inFrame, outFrame, syncedBaseline, taskDraft],
  );

  useEffect(() => {
    onDirtyStateChange?.(dirtyState);
  }, [dirtyState, onDirtyStateChange]);

  const syncFrameLabels = useCallback(
    (frameIndex: number) => {
      const clamped = clampNumber(frameIndex, 0, maxFrame);
      const validSplit = clamped >= 1 && clamped < baseLength;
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
          splitLine2Ref.current.textContent = `Part 2: ${clamped} .. ${maxFrame} (${baseLength - clamped}f)`;
          splitLine2Ref.current.style.display = "block";
        } else {
          splitLine1Ref.current.textContent = `Move playhead to frame 1..${maxFrame} to split.`;
          splitLine2Ref.current.style.display = "none";
        }
      }
    },
    [baseLength, editDisabled, maxFrame],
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
              {baseTrimmed && (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0a4c95] dark:text-blue-400">
                  <span className="h-1.5 w-1.5 rounded-full bg-[#0a4c95] dark:bg-blue-400" aria-hidden="true" />
                  Trimmed
                </span>
              )}
            </span>
          </AccordionTrigger>
          <AccordionContent className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="block text-xs text-neutral-600 dark:text-neutral-400">In Frame</label>
                <Input
                  type="number"
                  min={0}
                  max={maxFrame}
                  value={inFrame}
                  disabled={editDisabled}
                  onChange={(e) => updateInFrame(Number(e.target.value))}
                  className="h-8 border-neutral-200 bg-neutral-50 font-mono text-xs tabular-nums dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={editDisabled}
                  onClick={() => updateInFrame(playbackStore.getLiveFrame())}
                  className="w-full border-neutral-200 bg-white text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
                >
                  <span ref={setInLabelRef}>Set In (#0)</span>
                </Button>
              </div>

              <div className="space-y-1">
                <label className="block text-xs text-neutral-600 dark:text-neutral-400">Out Frame</label>
                <Input
                  type="number"
                  min={0}
                  max={maxFrame}
                  value={outFrame}
                  disabled={editDisabled}
                  onChange={(e) => updateOutFrame(Number(e.target.value))}
                  className="h-8 border-neutral-200 bg-neutral-50 font-mono text-xs tabular-nums dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={editDisabled}
                  onClick={() => updateOutFrame(playbackStore.getLiveFrame())}
                  className="w-full border-neutral-200 bg-white text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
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
                className="h-8 flex-1 rounded bg-[#0a4c95] text-xs text-white hover:bg-[#083c78] dark:bg-blue-600 dark:hover:bg-blue-500"
              >
                Apply Trim ({Math.max(0, outFrame - inFrame + 1)}f)
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={editDisabled || !baseTrimmed}
                onClick={() => onResetTrim(episode.id)}
                title="Reset all clips to full source frame range"
                className="h-8 rounded border-neutral-200 bg-white text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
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
              className="h-8 border-neutral-200 bg-neutral-50 text-xs text-neutral-950 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:focus-visible:bg-neutral-950"
            />
            <Button
              type="button"
              size="sm"
              disabled={!canSaveTask || taskDraft.trim() === baseTask}
              onClick={() => onUpdateTask(episode.id, taskDraft)}
              className="h-8 w-full rounded bg-neutral-900 text-xs text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-white"
            >
              Save Task
            </Button>
          </AccordionContent>
        </AccordionItem>

        <AccordionItem value="split">
          <AccordionTrigger>Split</AccordionTrigger>
          <AccordionContent className="space-y-2.5">
            <div className="space-y-1 rounded border border-neutral-200 bg-neutral-50 p-2.5 font-mono text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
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
                if (target >= 1 && target < baseLength) {
                  onSplitEpisode(episode.id, target);
                }
              }}
              className="h-8 w-full rounded border-neutral-200 bg-white text-xs font-medium text-neutral-800 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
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

      {canEdit && onOpenResetEpisode && (
        <div className="mt-4 border-t border-neutral-200 pt-3 dark:border-neutral-800">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={editDisabled}
            onClick={() => onOpenResetEpisode(episode.id)}
            className="h-8 w-full gap-1.5 rounded border-rose-200 bg-rose-50/50 text-xs font-medium text-rose-700 hover:bg-rose-100 hover:text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/30 dark:text-rose-300 dark:hover:bg-rose-950/60"
          >
            <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
            <span>{messages.studio.reset.episodeTrigger}</span>
          </Button>
        </div>
      )}
    </div>
  );
}
