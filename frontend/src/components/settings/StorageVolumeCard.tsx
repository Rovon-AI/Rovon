import { HardDrive } from "lucide-react";
import { formatMessage, useLocale } from "@/lib/i18n";
import { computeVolumeUsagePercent, formatByteSize } from "@/lib/storageFormat";
import type { StorageSummaryResponse } from "@/types/rovon";

const VOLUME_WARN_THRESHOLD_PCT = 85;
const VOLUME_CRITICAL_THRESHOLD_PCT = 95;

function getUsageBarColorClass(percent: number): string {
  if (percent >= VOLUME_CRITICAL_THRESHOLD_PCT) {
    return "bg-rose-600 dark:bg-rose-500";
  }
  if (percent >= VOLUME_WARN_THRESHOLD_PCT) {
    return "bg-amber-600 dark:bg-amber-500";
  }
  return "bg-[#0a4c95] dark:bg-blue-500";
}

export function StorageVolumeCard({ summary }: { summary: StorageSummaryResponse }) {
  const { messages } = useLocale();
  const st = messages.settings.storage;

  const datasetsUsedPct = computeVolumeUsagePercent(
    summary.datasets_volume.used_bytes,
    summary.datasets_volume.total_bytes,
  );
  const cacheUsedPct = computeVolumeUsagePercent(
    summary.cache_volume.used_bytes,
    summary.cache_volume.total_bytes,
  );

  return (
    <div className="rounded border border-neutral-200 bg-white p-5 dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <HardDrive
            className="mt-0.5 h-5 w-5 shrink-0 text-[#0a4c95] dark:text-blue-400"
            strokeWidth={1.75}
          />
          <div>
            <h3 className="text-base font-bold text-neutral-950 dark:text-neutral-100">
              {summary.storage_backend === "s3" ? st.volumeTitleS3 : st.volumeTitle}
            </h3>
            <p className="mt-0.5 font-mono text-xs text-neutral-600 dark:text-neutral-400">
              {summary.storage_backend === "s3" ? st.volumeHintS3 : st.volumeLogicalPathHint}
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
            {formatByteSize(summary.cache_volume.free_bytes)} ({cacheUsedPct.toFixed(1)}% used)
          </span>
        </div>
      )}

      <div className="mt-4 grid grid-cols-1 gap-4 border-t border-neutral-200 pt-4 sm:grid-cols-2 lg:grid-cols-4 dark:border-neutral-800">
        <div>
          <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
            {st.freeSpace}
          </div>
          <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
            {formatByteSize(summary.datasets_volume.free_bytes)}
          </div>
        </div>

        <div>
          <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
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
          <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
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
          <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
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

        {summary.storage_backend === "s3" && (
          <>
            <div>
              <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                {st.exportArtifacts}
              </div>
              <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                {formatByteSize(summary.export_artifact_bytes ?? 0)}
              </div>
            </div>

            <div>
              <div className="text-xs font-medium text-neutral-500 dark:text-neutral-400">
                {st.objectCache}
              </div>
              <div className="mt-1 font-mono text-lg font-bold text-neutral-950 tabular-nums dark:text-neutral-100">
                {formatByteSize(summary.object_cache_bytes ?? 0)}
              </div>
              <div className="mt-0.5 font-mono text-xs text-neutral-500 tabular-nums dark:text-neutral-400">
                {formatMessage(st.fileCountMeta, {
                  count: summary.object_cache_files ?? 0,
                })}
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
