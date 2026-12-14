import {
  AlertTriangle,
  HardDrive,
  Loader2,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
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
  clearPreviewCache,
  fetchStorageSummary,
  isAbortError,
} from "@/lib/api";
import { formatMessage, useLocale } from "@/lib/i18n";
import {
  computeVolumeUsagePercent,
  formatByteSize,
  getClearTargetPreview,
} from "@/lib/storageFormat";
import type { CacheClearTarget, StorageSummaryResponse } from "@/types/rovon";

const VOLUME_WARN_THRESHOLD_PCT = 85;
const VOLUME_CRITICAL_THRESHOLD_PCT = 95;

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

function getUsageBarColorClass(percent: number): string {
  if (percent >= VOLUME_CRITICAL_THRESHOLD_PCT) {
    return "bg-rose-600 dark:bg-rose-500";
  }
  if (percent >= VOLUME_WARN_THRESHOLD_PCT) {
    return "bg-amber-600 dark:bg-amber-500";
  }
  return "bg-[#0a4c95] dark:bg-blue-500";
}

interface PendingClearAction {
  target: CacheClearTarget;
  teamId: string | null;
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
        error instanceof ApiError && error.message
          ? error.message
          : st.clearDialogError,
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
      ]
    : [];

  const getTargetLabel = (target: CacheClearTarget): string => {
    if (target === "sprites") {
      return st.targetSpritesLabel;
    }
    if (target === "telemetry") {
      return st.targetTelemetryLabel;
    }
    return st.targetAllLabel;
  };

  const datasetsUsedPct = summary
    ? computeVolumeUsagePercent(
        summary.datasets_volume.used_bytes,
        summary.datasets_volume.total_bytes,
      )
    : 0;
  const cacheUsedPct = summary
    ? computeVolumeUsagePercent(
        summary.cache_volume.used_bytes,
        summary.cache_volume.total_bytes,
      )
    : 0;

  const bulkPreview = summary
    ? getClearTargetPreview(summary, selectedTarget, null)
    : { bytes: 0, files: 0, teamCount: 0, teamName: null };

  const dialogPreview =
    summary && pendingClear
      ? getClearTargetPreview(summary, pendingClear.target, pendingClear.teamId)
      : null;

  return (
    <div className="space-y-6">
      {/* Header */}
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

      {/* Loading skeleton / error */}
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
          {/* Dataset & cache volume summary */}
          <div className="rounded border border-neutral-200 bg-white p-5 dark:border-neutral-800 dark:bg-neutral-900">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <HardDrive
                  className="mt-0.5 h-5 w-5 shrink-0 text-[#0a4c95] dark:text-blue-400"
                  strokeWidth={1.75}
                />
                <div>
                  <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-100">
                    {st.volumeTitle}
                  </h3>
                  <p className="mt-0.5 font-mono text-xs text-neutral-600 dark:text-neutral-400">
                    {st.volumeLogicalPathHint}
                  </p>
                </div>
              </div>
              <div className="font-mono text-xs font-medium text-neutral-700 tabular-nums dark:text-neutral-300">
                {formatMessage(st.volumeUsedOfTotal, {
                  used: formatByteSize(summary.datasets_volume.used_bytes),
                  total: formatByteSize(summary.datasets_volume.total_bytes),
                  percent: datasetsUsedPct.toFixed(1),
                })}
              </div>
            </div>

            <div className="mt-3 h-2 w-full overflow-hidden rounded bg-neutral-100 dark:bg-neutral-800">
              <div
                className={`h-full transition-all duration-150 ${getUsageBarColorClass(datasetsUsedPct)}`}
                style={{ width: `${datasetsUsedPct}%` }}
              />
            </div>

            {!summary.cache_on_same_volume && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded border border-neutral-200 bg-neutral-50 px-3 py-2 text-xs dark:border-neutral-800 dark:bg-neutral-950">
                <span className="font-medium text-neutral-700 dark:text-neutral-300">
                  {st.cacheVolumeTitle}
                </span>
                <span className="font-mono text-neutral-800 tabular-nums dark:text-neutral-200">
                  {formatByteSize(summary.cache_volume.free_bytes)} ({cacheUsedPct.toFixed(1)}%{" "}
                  used)
                </span>
              </div>
            )}

            <div className="mt-4 grid grid-cols-1 gap-4 border-t border-neutral-200 pt-4 sm:grid-cols-2 lg:grid-cols-4 dark:border-neutral-800">
              <div>
                <div className="text-xs font-semibold text-neutral-500 uppercase dark:text-neutral-400">
                  {st.freeSpace}
                </div>
                <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                  {formatByteSize(summary.datasets_volume.free_bytes)}
                </div>
              </div>

              <div>
                <div className="text-xs font-semibold text-neutral-500 uppercase dark:text-neutral-400">
                  {st.managedDatasets}
                </div>
                <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                  {formatByteSize(summary.managed_dataset_bytes)}
                </div>
                <div className="mt-0.5 font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                  {formatMessage(st.managedDatasetMeta, {
                    count: summary.managed_dataset_count,
                  })}
                  {summary.linked_dataset_count > 0 && (
                    <>
                      {" · "}
                      {formatMessage(st.linkedDatasetMeta, {
                        count: summary.linked_dataset_count,
                      })}
                    </>
                  )}
                </div>
              </div>

              <div>
                <div className="text-xs font-semibold text-neutral-500 uppercase dark:text-neutral-400">
                  {st.spriteCache}
                </div>
                <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                  {formatByteSize(summary.sprite_cache_bytes)}
                </div>
                <div className="mt-0.5 font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                  {formatMessage(st.fileCountMeta, {
                    count: summary.sprite_cache_files,
                  })}
                </div>
              </div>

              <div>
                <div className="text-xs font-semibold text-neutral-500 uppercase dark:text-neutral-400">
                  {st.telemetryCache}
                </div>
                <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                  {formatByteSize(summary.telemetry_cache_bytes)}
                </div>
                <div className="mt-0.5 font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                  {formatMessage(st.fileCountMeta, {
                    count: summary.telemetry_cache_files,
                  })}
                </div>
              </div>
            </div>
          </div>

          {/* Team-level breakdown table */}
          <section className="space-y-3">
            <div>
              <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-100">
                {st.teamsTitle}
              </h3>
              <p className="mt-0.5 text-sm text-neutral-600 dark:text-neutral-400">
                {st.teamsDescription}
              </p>
            </div>

            <div className="overflow-x-auto rounded border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
              <table className="w-full border-collapse text-left text-sm">
                <thead className="border-b border-neutral-200 bg-neutral-50 text-xs font-semibold tracking-wider text-neutral-600 uppercase dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
                  <tr>
                    <th className="px-4 py-3">{st.colTeam}</th>
                    <th className="px-4 py-3 text-right">{st.colDatasets}</th>
                    <th className="px-4 py-3 text-right">{st.colManagedSize}</th>
                    <th className="px-4 py-3 text-right">{st.colSpriteCache}</th>
                    <th className="px-4 py-3 text-right">{st.colTelemetryCache}</th>
                    <th className="px-4 py-3 text-right">{st.colAction}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-neutral-200 dark:divide-neutral-800">
                  {summary.teams.length === 0 ? (
                    <tr>
                      <td
                        colSpan={6}
                        className="px-4 py-6 text-center text-sm text-neutral-500 dark:text-neutral-400"
                      >
                        {st.teamsEmpty}
                      </td>
                    </tr>
                  ) : (
                    summary.teams.map((team) => (
                      <tr
                        key={team.team_id}
                        className="transition-colors duration-100 hover:bg-neutral-50/70 dark:hover:bg-neutral-800/40"
                      >
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-neutral-950 dark:text-neutral-100">
                              {team.team_name}
                            </span>
                            {team.is_personal && (
                              <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] font-semibold text-neutral-700 ring-1 ring-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:ring-neutral-700">
                                {st.personalBadge}
                              </span>
                            )}
                            <span className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-neutral-600 uppercase dark:bg-neutral-800 dark:text-neutral-400">
                              {team.my_role}
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-neutral-800 tabular-nums dark:text-neutral-200">
                          <div>{team.dataset_count}</div>
                          {team.linked_dataset_count > 0 && (
                            <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                              {formatMessage(st.linkedShortMeta, {
                                count: team.linked_dataset_count,
                              })}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs font-medium text-neutral-900 tabular-nums dark:text-neutral-100">
                          {formatByteSize(team.managed_dataset_bytes)}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-neutral-800 tabular-nums dark:text-neutral-200">
                          <div>{formatByteSize(team.sprite_cache_bytes)}</div>
                          <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                            {formatMessage(st.fileCountMeta, {
                              count: team.sprite_cache_files,
                            })}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-xs text-neutral-800 tabular-nums dark:text-neutral-200">
                          <div>{formatByteSize(team.telemetry_cache_bytes)}</div>
                          <div className="text-[11px] text-neutral-500 dark:text-neutral-400">
                            {formatMessage(st.fileCountMeta, {
                              count: team.telemetry_cache_files,
                            })}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right">
                          {team.can_clear_cache ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={
                                isClearing ||
                                team.sprite_cache_files + team.telemetry_cache_files === 0
                              }
                              onClick={() => openClearDialog("all", team.team_id)}
                              className="h-7 gap-1 rounded border-neutral-300 bg-white px-2.5 text-xs font-semibold text-neutral-800 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-200 dark:hover:bg-neutral-800"
                            >
                              <Trash2 className="h-3 w-3" strokeWidth={1.75} />
                              <span>{st.clearTeamButton}</span>
                            </Button>
                          ) : (
                            <span className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                              {st.viewOnlyLabel}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {/* Bulk selective cache clear */}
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
                  summary.clearable_team_count === 0 ||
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

            {summary.clearable_team_count === 0 ? (
              <div className="rounded border border-neutral-200 bg-neutral-50 px-3.5 py-2.5 text-xs text-neutral-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-400">
                {st.noEditableTeamsNotice}
              </div>
            ) : (
              <div
                role="radiogroup"
                aria-label={st.clearCacheTitle}
                className="grid grid-cols-1 gap-3 sm:grid-cols-3"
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

      {/* Confirmation Dialog */}
      <Dialog open={pendingClear !== null} onOpenChange={handleDialogOpenChange}>
        <DialogContent showCloseButton={!isClearing} className="sm:max-w-md">
          <DialogHeader>
            <div className="flex items-center gap-2 text-amber-700 dark:text-amber-400">
              <AlertTriangle className="h-5 w-5 shrink-0" strokeWidth={1.75} />
              <DialogTitle className="text-base font-bold text-neutral-950 dark:text-neutral-50">
                {st.clearDialogTitle}
              </DialogTitle>
            </div>
            <DialogDescription className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
              {pendingClear?.teamId !== null && dialogPreview?.teamName
                ? formatMessage(st.clearDialogScopeTeam, {
                    teamName: dialogPreview.teamName,
                  })
                : formatMessage(st.clearDialogScopeAll, {
                    count: dialogPreview?.teamCount ?? 0,
                  })}
            </DialogDescription>
          </DialogHeader>

          {pendingClear && dialogPreview && (
            <div className="space-y-3">
              <div className="divide-y divide-neutral-200 rounded border border-neutral-200 bg-neutral-50 text-xs dark:divide-neutral-800 dark:border-neutral-800 dark:bg-neutral-950">
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <span className="font-medium text-neutral-600 dark:text-neutral-400">
                    {st.clearDialogTargetLabel}
                  </span>
                  <span className="font-semibold text-neutral-950 dark:text-neutral-100">
                    {getTargetLabel(pendingClear.target)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-4 px-3.5 py-2.5">
                  <span className="font-medium text-neutral-600 dark:text-neutral-400">
                    {st.clearDialogEstimateLabel}
                  </span>
                  <span className="font-mono font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                    {formatMessage(st.clearDialogEstimateValue, {
                      bytes: formatByteSize(dialogPreview.bytes),
                      files: dialogPreview.files,
                    })}
                  </span>
                </div>
              </div>

              <p className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                {st.clearDialogSafeNote}
              </p>

              {clearDialogError && (
                <div
                  role="alert"
                  className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
                >
                  {clearDialogError}
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isClearing}
              onClick={() => handleDialogOpenChange(false)}
              className="h-9 rounded"
            >
              {st.clearDialogCancel}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isClearing}
              onClick={() => void handleConfirmClear()}
              className="h-9 gap-1.5 rounded bg-neutral-900 text-white hover:bg-neutral-800 dark:bg-neutral-100 dark:text-neutral-950 dark:hover:bg-neutral-200"
            >
              {isClearing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.75} />
              ) : (
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
              )}
              <span>{isClearing ? st.clearingButton : st.clearDialogConfirm}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
