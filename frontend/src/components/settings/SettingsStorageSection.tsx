import { Loader2, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type PendingClearAction,
  StorageClearDialog,
} from "@/components/settings/StorageClearDialog";
import { StorageTeamsTable } from "@/components/settings/StorageTeamsTable";
import { StorageVolumeCard } from "@/components/settings/StorageVolumeCard";
import { Button } from "@/components/ui/button";
import {
  ApiError,
  clearPreviewCache,
  fetchStorageSummary,
  isAbortError,
} from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import { formatByteSize, getClearTargetPreview } from "@/lib/storageFormat";
import type { CacheClearTarget, StorageSummaryResponse } from "@/types/rovon";

function formatComputedTimestamp(iso: string): string {
  if (!iso) {
    return "—";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
}

export function SettingsStorageSection() {
  const { messages } = useLocale();
  const st = messages.settings.storage;

  const [summary, setSummary] = useState<StorageSummaryResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [selectedTarget, setSelectedTarget] = useState<CacheClearTarget>("all");
  const [pendingClear, setPendingClear] = useState<PendingClearAction | null>(null);
  const [isClearing, setIsClearing] = useState(false);
  const [clearDialogError, setClearDialogError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");

  const activeRequestAbortRef = useRef<AbortController | null>(null);

  const loadSummary = useCallback(
    async (background: boolean) => {
      activeRequestAbortRef.current?.abort();
      const controller = new AbortController();
      activeRequestAbortRef.current = controller;

      if (background) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      setLoadError("");

      try {
        const next = await fetchStorageSummary(controller.signal);
        if (controller.signal.aborted) {
          return;
        }
        setSummary(next);
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted) {
          return;
        }
        setLoadError(
          error instanceof ApiError && error.message ? error.message : st.loadError,
        );
      } finally {
        if (!controller.signal.aborted) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [st.loadError],
  );

  useEffect(() => {
    void loadSummary(false);
    return () => {
      activeRequestAbortRef.current?.abort();
    };
  }, [loadSummary]);

  const openClearDialog = (target: CacheClearTarget, teamId: string | null) => {
    setClearDialogError("");
    setPendingClear({ target, teamId });
  };

  const handleDialogOpenChange = (open: boolean) => {
    if (isClearing) {
      return;
    }
    if (!open) {
      setPendingClear(null);
      setClearDialogError("");
    }
  };

  const handleConfirmClear = async () => {
    if (!pendingClear || isClearing) {
      return;
    }
    setIsClearing(true);
    setClearDialogError("");
    setStatusMessage("");

    try {
      const result = await clearPreviewCache({
        target: pendingClear.target,
        team_id: pendingClear.teamId,
      });
      setSummary(result.summary);
      setPendingClear(null);
      if (result.deleted_files === 0) {
        setStatusMessage(st.clearSuccessZero);
      } else if (result.target === "objects") {
        setStatusMessage(
          formatMessage(st.clearSuccessObjects, {
            bytes: formatByteSize(result.deleted_bytes),
            files: result.deleted_files,
          }),
        );
      } else {
        setStatusMessage(
          formatMessage(st.clearSuccess, {
            bytes: formatByteSize(result.deleted_bytes),
            files: result.deleted_files,
            teams: result.cleared_team_count,
          }),
        );
      }
    } catch (error) {
      setClearDialogError(
        error instanceof ApiError && error.message ? error.message : st.clearDialogError,
      );
    } finally {
      setIsClearing(false);
    }
  };

  const targetOptions: ReadonlyArray<{
    id: CacheClearTarget;
    label: string;
    desc: string;
    bytes: number;
    files: number;
  }> = summary
    ? [
        {
          id: "all",
          label: st.targetAllLabel,
          desc: st.targetAllDesc,
          bytes: summary.clearable_total_cache_bytes,
          files:
            summary.clearable_sprite_cache_files +
            summary.clearable_telemetry_cache_files,
        },
        {
          id: "sprites",
          label: st.targetSpritesLabel,
          desc: st.targetSpritesDesc,
          bytes: summary.clearable_sprite_cache_bytes,
          files: summary.clearable_sprite_cache_files,
        },
        {
          id: "telemetry",
          label: st.targetTelemetryLabel,
          desc: st.targetTelemetryDesc,
          bytes: summary.clearable_telemetry_cache_bytes,
          files: summary.clearable_telemetry_cache_files,
        },
        ...(summary.storage_backend === "s3" && summary.can_clear_object_cache
          ? [
              {
                id: "objects" as const,
                label: st.targetObjectsLabel,
                desc: st.targetObjectsDesc,
                bytes: summary.object_cache_bytes ?? 0,
                files: summary.object_cache_files ?? 0,
              },
            ]
          : []),
      ]
    : [];

  const bulkPreview = summary
    ? getClearTargetPreview(summary, selectedTarget, null)
    : { bytes: 0, files: 0, teamCount: 0, teamName: null };
  const canExecuteSelectedTarget =
    selectedTarget === "objects"
      ? Boolean(summary?.can_clear_object_cache)
      : (summary?.clearable_team_count ?? 0) > 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-neutral-950 dark:text-neutral-50">
            {st.title}
          </h2>
          <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
            {st.description}
          </p>
        </div>

        <div className="flex items-center gap-3">
          {summary && (
            <span className="font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
              {formatMessage(st.computedAtLabel, {
                time: formatComputedTimestamp(summary.computed_at),
              })}
            </span>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isLoading || isRefreshing}
            onClick={() => void loadSummary(Boolean(summary))}
            className="h-8 gap-1.5 rounded border-neutral-300 bg-white px-3 text-xs font-semibold text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isRefreshing ? "animate-spin" : ""}`}
              strokeWidth={1.75}
            />
            <span>{isRefreshing ? st.refreshingButton : st.refreshButton}</span>
          </Button>
        </div>
      </div>

      {isLoading && !summary && (
        <div className="flex items-center gap-2.5 rounded border border-neutral-200 bg-white px-5 py-8 text-sm text-neutral-600 dark:border-neutral-800 dark:bg-neutral-900 dark:text-neutral-400">
          <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.75} />
          <span>{st.refreshingButton}</span>
        </div>
      )}

      {loadError && !summary && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
        >
          <span>{loadError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadSummary(false)}
            className="h-8 rounded border-rose-300 bg-white px-3 text-xs font-semibold text-rose-800 hover:bg-rose-50 dark:border-rose-700 dark:bg-neutral-900 dark:text-rose-200"
          >
            {st.retryButton}
          </Button>
        </div>
      )}

      {loadError && summary && (
        <div
          role="alert"
          className="rounded border border-rose-300 bg-rose-50 px-4 py-2.5 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {loadError}
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="rounded border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-900 dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-emerald-200"
        >
          {statusMessage}
        </div>
      )}

      {summary && (
        <>
          <StorageVolumeCard summary={summary} />

          <StorageTeamsTable
            teams={summary.teams}
            isClearing={isClearing}
            onRequestClearTeam={(teamId) => openClearDialog("all", teamId)}
          />

          <div className="space-y-4 rounded border border-neutral-200 bg-white p-5 dark:border-neutral-800 dark:bg-neutral-900">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-100">
                  {st.clearCacheTitle}
                </h3>
                <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
                  {st.clearCacheDesc}
                </p>
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={
                  isClearing ||
                  !canExecuteSelectedTarget ||
                  bulkPreview.files === 0
                }
                onClick={() => openClearDialog(selectedTarget, null)}
                className="h-9 gap-1.5 rounded border-neutral-300 bg-white px-4 text-sm font-semibold text-neutral-900 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:hover:bg-neutral-800"
              >
                <Trash2
                  className="h-4 w-4 text-neutral-600 dark:text-neutral-400"
                  strokeWidth={1.75}
                />
                <span>{isClearing ? st.clearingButton : st.clearCacheButton}</span>
              </Button>
            </div>

            {summary.clearable_team_count === 0 && !summary.can_clear_object_cache ? (
              <div className="rounded border border-neutral-200 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
                {st.noEditableTeamsNotice}
              </div>
            ) : (
              <div
                role="radiogroup"
                aria-label={st.clearCacheTitle}
                className={`grid grid-cols-1 gap-3 ${
                  targetOptions.length >= 4 ? "sm:grid-cols-2 lg:grid-cols-4" : "sm:grid-cols-3"
                }`}
              >
                {targetOptions.map((opt) => {
                  const isSelected = selectedTarget === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      onClick={() => setSelectedTarget(opt.id)}
                      className={`flex flex-col justify-between rounded border p-3.5 text-left transition-colors duration-100 ${
                        isSelected
                          ? "border-[#0a4c95] bg-blue-50/40 dark:border-blue-500 dark:bg-blue-950/30"
                          : "border-neutral-200 bg-neutral-50/60 hover:bg-neutral-100/70 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:bg-neutral-800/70"
                      }`}
                    >
                      <div>
                        <div className="text-sm font-semibold text-neutral-950 dark:text-neutral-100">
                          {opt.label}
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                          {opt.desc}
                        </p>
                      </div>
                      <div className="mt-3 flex items-baseline justify-between border-t border-neutral-200/80 pt-2 font-mono text-xs tabular-nums dark:border-neutral-800">
                        <span className="font-bold text-neutral-950 dark:text-neutral-100">
                          {formatByteSize(opt.bytes)}
                        </span>
                        <span className="text-neutral-500 dark:text-neutral-400">
                          {formatMessage(st.fileCountMeta, { count: opt.files })}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      <StorageClearDialog
        summary={summary}
        pendingClear={pendingClear}
        isClearing={isClearing}
        clearDialogError={clearDialogError}
        onOpenChange={handleDialogOpenChange}
        onConfirmClear={() => void handleConfirmClear()}
      />
    </div>
  );
}
