import { AlertTriangle, Loader2, RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ApiError,
  previewResetDataset,
  previewResetEpisodes,
  resetDataset,
  resetEpisodes,
} from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import type {
  EditMutationResult,
  ResetDatasetPreviewResponse,
  ResetDatasetResult,
  ResetEpisodesPreviewResponse,
  ResetFieldsSelection,
} from "@/types/rovon";

const DEFAULT_RESET_FIELDS: ResetFieldsSelection = {
  reset_structure: true,
  reset_trim: true,
  reset_task: true,
  reset_subtasks: true,
  reset_deleted: true,
};

type ResetFieldKey = keyof ResetFieldsSelection;

interface ResetStateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "dataset" | "episodes";
  datasetId: string;
  datasetName?: string;
  episodeIds?: string[];
  activeCollaboratorCount?: number;
  onDatasetResetComplete?: (result: ResetDatasetResult) => void;
  onEpisodesResetComplete?: (result: EditMutationResult) => void;
}

export function ResetStateDialog({
  open,
  onOpenChange,
  mode,
  datasetId,
  datasetName = "",
  episodeIds = [],
  activeCollaboratorCount = 0,
  onDatasetResetComplete,
  onEpisodesResetComplete,
}: ResetStateDialogProps) {
  const { messages } = useLocale();
  const r = messages.studio.reset;

  const [fields, setFields] = useState<ResetFieldsSelection>(DEFAULT_RESET_FIELDS);
  const [acknowledged, setAcknowledged] = useState<boolean>(false);
  const [isLoadingPreview, setIsLoadingPreview] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string>("");
  const [submitError, setSubmitError] = useState<string>("");
  const [datasetPreview, setDatasetPreview] = useState<ResetDatasetPreviewResponse | null>(null);
  const [episodesPreview, setEpisodesPreview] = useState<ResetEpisodesPreviewResponse | null>(null);
  const [previewNonce, setPreviewNonce] = useState<number>(0);

  const selectedFieldCount = useMemo(
    () => Object.values(fields).filter(Boolean).length,
    [fields],
  );
  const episodeIdsKey = useMemo(() => episodeIds.join(","), [episodeIds]);

  useEffect(() => {
    if (open) {
      setFields(DEFAULT_RESET_FIELDS);
      setAcknowledged(false);
      setPreviewError("");
      setSubmitError("");
      setDatasetPreview(null);
      setEpisodesPreview(null);
    }
  }, [open, mode, datasetId, episodeIdsKey]);

  const loadPreview = useCallback(
    async (signal: { cancelled: boolean }) => {
      if (!open || !datasetId || selectedFieldCount === 0) {
        setDatasetPreview(null);
        setEpisodesPreview(null);
        setPreviewError("");
        return;
      }
      if (mode === "episodes" && episodeIds.length === 0) {
        setEpisodesPreview(null);
        return;
      }

      setIsLoadingPreview(true);
      setPreviewError("");
      try {
        if (mode === "dataset") {
          const res = await previewResetDataset(datasetId, fields);
          if (!signal.cancelled) {
            setDatasetPreview(res);
          }
        } else {
          const res = await previewResetEpisodes(datasetId, episodeIds, fields);
          if (!signal.cancelled) {
            setEpisodesPreview(res);
          }
        }
      } catch (err) {
        if (!signal.cancelled) {
          setPreviewError(err instanceof Error ? err.message : r.previewFailed);
          setDatasetPreview(null);
          setEpisodesPreview(null);
        }
      } finally {
        if (!signal.cancelled) {
          setIsLoadingPreview(false);
        }
      }
    },
    [datasetId, episodeIds, fields, mode, open, r.previewFailed, selectedFieldCount],
  );

  useEffect(() => {
    const signal = { cancelled: false };
    void loadPreview(signal);
    return () => {
      signal.cancelled = true;
    };
    // previewNonce allows explicit manual refresh after a 409 conflict.
  }, [loadPreview, previewNonce]);

  const fieldDefinitions: ReadonlyArray<{
    key: ResetFieldKey;
    label: string;
    desc: string;
  }> = useMemo(
    () => [
      { key: "reset_structure", label: r.fieldStructureLabel, desc: r.fieldStructureDesc },
      { key: "reset_trim", label: r.fieldTrimLabel, desc: r.fieldTrimDesc },
      { key: "reset_task", label: r.fieldTaskLabel, desc: r.fieldTaskDesc },
      { key: "reset_subtasks", label: r.fieldSubtasksLabel, desc: r.fieldSubtasksDesc },
      { key: "reset_deleted", label: r.fieldDeletedLabel, desc: r.fieldDeletedDesc },
    ],
    [r],
  );

  const toggleField = (key: ResetFieldKey, checked: boolean) => {
    setSubmitError("");
    setFields((prev) => ({ ...prev, [key]: checked }));
  };

  const affectedCount =
    mode === "dataset"
      ? (datasetPreview?.affected_episode_count ?? 0)
      : (episodesPreview?.affected_episode_count ?? 0);

  const canSubmit =
    !isLoadingPreview &&
    !isSubmitting &&
    selectedFieldCount > 0 &&
    !previewError &&
    affectedCount > 0 &&
    (mode === "episodes" || acknowledged);

  const handleConfirm = async () => {
    if (!canSubmit) return;
    setIsSubmitting(true);
    setSubmitError("");
    try {
      if (mode === "dataset") {
        const res = await resetDataset(datasetId, fields);
        onDatasetResetComplete?.(res);
        onOpenChange(false);
      } else if (episodesPreview) {
        const res = await resetEpisodes(
          datasetId,
          episodesPreview.requested_episode_ids,
          fields,
          episodesPreview.affected_versions,
        );
        onEpisodesResetComplete?.(res);
        onOpenChange(false);
      }
    } catch (err) {
      if (mode === "episodes" && err instanceof ApiError && err.status === 409) {
        setSubmitError(r.conflictNotice);
      } else {
        setSubmitError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const title =
    mode === "dataset"
      ? formatMessage(r.datasetTitle, { name: datasetName || datasetId })
      : formatMessage(r.episodesTitle, { count: episodeIds.length });
  const description = mode === "dataset" ? r.datasetDescription : r.episodesDescription;

  return (
    <Dialog open={open} onOpenChange={(next) => (!isSubmitting ? onOpenChange(next) : undefined)}>
      <DialogContent className="max-w-lg border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-semibold text-neutral-950 dark:text-neutral-50">
            <RotateCcw className="h-4 w-4 text-rose-600 dark:text-rose-400" strokeWidth={1.75} />
            <span>{title}</span>
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
            {description}
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
          {/* 5 Selective Checkboxes */}
          <div className="space-y-2">
            <div className="text-xs font-semibold text-neutral-800 dark:text-neutral-200">
              {r.selectFieldsLabel}
            </div>
            <div className="space-y-2 rounded-md border border-neutral-200 bg-neutral-50/70 p-2.5 dark:border-neutral-800 dark:bg-neutral-950/60">
              {fieldDefinitions.map((item) => {
                const checkboxId = `reset-field-${mode}-${item.key}`;
                return (
                  <label
                    key={item.key}
                    htmlFor={checkboxId}
                    className="flex cursor-pointer items-start gap-2.5 rounded px-1.5 py-1 transition-colors hover:bg-neutral-100/80 dark:hover:bg-neutral-900"
                  >
                    <Checkbox
                      id={checkboxId}
                      checked={fields[item.key]}
                      disabled={isSubmitting}
                      onCheckedChange={(checked) => toggleField(item.key, checked === true)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-medium text-neutral-900 dark:text-neutral-100">
                        {item.label}
                      </div>
                      <p className="text-[11px] leading-snug text-neutral-500 dark:text-neutral-400">
                        {item.desc}
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Impact Summary */}
          <div className="space-y-1.5 rounded-md border border-neutral-200 bg-white p-3 text-xs dark:border-neutral-800 dark:bg-neutral-950">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                {r.summaryHeading}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isLoadingPreview || isSubmitting}
                onClick={() => setPreviewNonce((prev) => prev + 1)}
                className="h-6 gap-1 px-1.5 text-[11px] text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
              >
                <RefreshCw className={`h-3 w-3 ${isLoadingPreview ? "animate-spin" : ""}`} />
                <span>{r.refreshPreview}</span>
              </Button>
            </div>

            {isLoadingPreview ? (
              <div className="flex items-center gap-2 py-2 text-neutral-500 dark:text-neutral-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{r.loadingPreview}</span>
              </div>
            ) : previewError ? (
              <p className="text-rose-600 dark:text-rose-400">{previewError}</p>
            ) : mode === "dataset" && datasetPreview ? (
              <ul className="space-y-1 text-[11px] text-neutral-700 tabular-nums dark:text-neutral-300">
                <li>{formatMessage(r.summaryAffected, { count: datasetPreview.affected_episode_count })}</li>
                <li>{formatMessage(r.summaryResulting, { count: datasetPreview.resulting_episode_count })}</li>
                {datasetPreview.split_or_merged_episode_count > 0 && (
                  <li>
                    {formatMessage(r.summarySplitMerged, {
                      count: datasetPreview.split_or_merged_episode_count,
                    })}
                  </li>
                )}
                {datasetPreview.trimmed_episode_count > 0 && (
                  <li>{formatMessage(r.summaryTrimmed, { count: datasetPreview.trimmed_episode_count })}</li>
                )}
                {datasetPreview.modified_task_count > 0 && (
                  <li>
                    {formatMessage(r.summaryModifiedTasks, { count: datasetPreview.modified_task_count })}
                  </li>
                )}
                {datasetPreview.subtask_episode_count > 0 && (
                  <li>
                    {formatMessage(r.summarySubtasks, { count: datasetPreview.subtask_episode_count })}
                  </li>
                )}
                {datasetPreview.deleted_episode_count > 0 && (
                  <li>{formatMessage(r.summaryDeleted, { count: datasetPreview.deleted_episode_count })}</li>
                )}
                <li className="font-medium text-rose-700 dark:text-rose-400">
                  {formatMessage(r.summaryHistoryCleared, {
                    count: datasetPreview.history_operations_count,
                  })}
                </li>
                {datasetPreview.auto_cleared_subtasks_count > 0 && (
                  <li className="text-amber-700 dark:text-amber-300">
                    {formatMessage(r.summaryAutoClearSubtasksWarning, {
                      count: datasetPreview.auto_cleared_subtasks_count,
                    })}
                  </li>
                )}
                {datasetPreview.affected_episode_count === 0 && (
                  <li className="text-neutral-500 dark:text-neutral-400">{r.noChangesWarning}</li>
                )}
              </ul>
            ) : mode === "episodes" && episodesPreview ? (
              <ul className="space-y-1 text-[11px] text-neutral-700 tabular-nums dark:text-neutral-300">
                <li>
                  {formatMessage(r.summaryAffected, { count: episodesPreview.affected_episode_count })}
                </li>
                <li>
                  {formatMessage(r.summaryResulting, { count: episodesPreview.resulting_episode_count })}
                </li>
                {episodesPreview.deleted_affected_count > 0 && (
                  <li>
                    {formatMessage(r.summaryDeleted, { count: episodesPreview.deleted_affected_count })}
                  </li>
                )}
                {episodesPreview.extra_episode_ids.length > 0 && (
                  <li className="font-medium text-amber-700 dark:text-amber-300">
                    {formatMessage(r.summaryExtraGroupWarning, {
                      count: episodesPreview.extra_episode_ids.length,
                    })}
                  </li>
                )}
                {episodesPreview.auto_cleared_subtasks_count > 0 && (
                  <li className="text-amber-700 dark:text-amber-300">
                    {formatMessage(r.summaryAutoClearSubtasksWarning, {
                      count: episodesPreview.auto_cleared_subtasks_count,
                    })}
                  </li>
                )}
              </ul>
            ) : null}
          </div>

          {/* Active Collaborator Warning (Dataset reset) */}
          {mode === "dataset" && activeCollaboratorCount > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-800 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
              <span>
                {formatMessage(r.activeCollaboratorsWarning, { count: activeCollaboratorCount })}
              </span>
            </div>
          )}

          {/* Dataset-wide Acknowledgment Checkbox */}
          {mode === "dataset" && (
            <label
              htmlFor="reset-dataset-acknowledge"
              className="flex cursor-pointer items-start gap-2.5 rounded-md border border-rose-200 bg-rose-50/70 p-2.5 text-xs text-rose-900 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-200"
            >
              <Checkbox
                id="reset-dataset-acknowledge"
                checked={acknowledged}
                disabled={isSubmitting}
                onCheckedChange={(checked) => setAcknowledged(checked === true)}
                className="mt-0.5"
              />
              <span className="leading-snug">{r.acknowledgeDatasetReset}</span>
            </label>
          )}

          {submitError && (
            <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
              {submitError}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={isSubmitting}
            onClick={() => onOpenChange(false)}
            className="h-8 text-xs"
          >
            {r.cancel}
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleConfirm()}
            className="h-8 gap-1.5 bg-rose-600 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50 dark:bg-rose-600 dark:hover:bg-rose-500"
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{r.executing}</span>
              </>
            ) : (
              <>
                <RotateCcw className="h-3.5 w-3.5" />
                <span>
                  {formatMessage(
                    mode === "dataset" ? r.confirmDatasetAction : r.confirmEpisodesAction,
                    { count: affectedCount },
                  )}
                </span>
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
