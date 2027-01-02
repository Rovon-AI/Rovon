import { FileArchive, Loader2 } from "lucide-react";
import type { DragEvent, KeyboardEvent, RefObject } from "react";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { DatasetImportJobStatus, ImportUploadProgress } from "@/types/rovon";

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const PROGRESS_MAX_PERCENT = 100;

function formatByteSize(bytes: number): string {
  if (bytes >= BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

interface ImportZipTabProps {
  isImporting: boolean;
  isDragOver: boolean;
  selectedFile: File | null;
  zipDatasetName: string;
  uploadProgress: ImportUploadProgress;
  isPhaseTwoProcessing: boolean;
  asyncJobStatus?: DatasetImportJobStatus | null;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onAcceptZipFile: (file: File | null) => void;
  onZipDatasetNameChange: (value: string) => void;
  onDropZoneKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onDragEnter: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  onDrop: (event: DragEvent<HTMLDivElement>) => void;
}

export function ImportZipTab({
  isImporting,
  isDragOver,
  selectedFile,
  zipDatasetName,
  uploadProgress,
  isPhaseTwoProcessing,
  asyncJobStatus = null,
  fileInputRef,
  onAcceptZipFile,
  onZipDatasetNameChange,
  onDropZoneKeyDown,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
}: ImportZipTabProps) {
  const { messages } = useLocale();
  const m = messages.importModal;

  return (
    <div className="space-y-3.5 pt-3">
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,application/zip"
        disabled={isImporting}
        onChange={(event) => onAcceptZipFile(event.target.files?.[0] ?? null)}
        className="hidden"
      />

      <div
        role="button"
        tabIndex={isImporting ? -1 : 0}
        aria-disabled={isImporting}
        onClick={() => {
          if (!isImporting) {
            fileInputRef.current?.click();
          }
        }}
        onKeyDown={onDropZoneKeyDown}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={`flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed px-4 py-6 text-center transition-colors ${
          isImporting
            ? "cursor-not-allowed border-slate-200 bg-slate-50/70 opacity-60 dark:border-neutral-800 dark:bg-neutral-950/60"
            : isDragOver
              ? "cursor-copy border-blue-500 bg-blue-50/80 dark:border-blue-500 dark:bg-blue-950/40"
              : "cursor-pointer border-slate-300 bg-slate-50/70 hover:border-slate-400 hover:bg-slate-100/80 dark:border-neutral-700 dark:bg-neutral-950/60 dark:hover:border-neutral-600 dark:hover:bg-neutral-800/60"
        }`}
      >
        <span
          className={`flex h-10 w-10 items-center justify-center rounded-full border ${
            isDragOver
              ? "border-blue-300 bg-blue-100 text-blue-600 dark:border-blue-700 dark:bg-blue-950 dark:text-blue-400"
              : "border-slate-200 bg-white text-slate-500 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-400"
          }`}
        >
          <FileArchive className="h-5 w-5" />
        </span>

        {selectedFile ? (
          <span className="flex max-w-full flex-col items-center gap-0.5">
            <span className="max-w-full truncate text-xs font-medium text-slate-900 dark:text-neutral-100">
              {selectedFile.name}
            </span>
            <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-neutral-400">
              {formatByteSize(selectedFile.size)}
            </span>
          </span>
        ) : (
          <span className="flex flex-col items-center gap-0.5">
            <span className="text-xs font-medium text-slate-700 dark:text-neutral-200">
              {m.zip.dropzoneTitle}
            </span>
            <span className="text-[11px] text-slate-400 dark:text-neutral-500">
              {m.zip.dropzoneHint}
            </span>
          </span>
        )}
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="rovon-import-zip-name"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          {m.datasetIdLabel}
        </label>
        <Input
          id="rovon-import-zip-name"
          type="text"
          value={zipDatasetName}
          disabled={isImporting}
          onChange={(event) => onZipDatasetNameChange(event.target.value)}
          placeholder={m.zip.datasetIdPlaceholder}
          className="h-8 border-slate-200 bg-slate-50 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
        />
      </div>

      {isImporting && (
        <div className="space-y-2 rounded-md border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-900/80 dark:bg-blue-950/40">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-800 dark:text-neutral-200">
            {asyncJobStatus ? (
              <span className="flex min-w-0 items-center gap-1.5 font-medium text-blue-700 dark:text-blue-300">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span className="truncate">
                  {formatMessage(
                    m.hdf5.stages[asyncJobStatus.stage as keyof typeof m.hdf5.stages] ??
                      asyncJobStatus.stage,
                    {
                      done: asyncJobStatus.processed_episodes,
                      total: asyncJobStatus.total_episodes,
                    },
                  )}
                </span>
              </span>
            ) : isPhaseTwoProcessing ? (
              <span className="flex items-center gap-1.5 font-medium text-blue-700 dark:text-blue-300">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{m.zip.processing}</span>
              </span>
            ) : (
              <span className="font-medium tabular-nums">
                {formatMessage(m.zip.uploading, {
                  percent: uploadProgress.percent,
                  loaded: formatByteSize(uploadProgress.loaded),
                  total: formatByteSize(uploadProgress.total || selectedFile?.size || 0),
                })}
              </span>
            )}
          </div>
          <Progress
            value={
              asyncJobStatus
                ? asyncJobStatus.progress_percent
                : isPhaseTwoProcessing
                  ? PROGRESS_MAX_PERCENT
                  : uploadProgress.percent
            }
          />
        </div>
      )}
    </div>
  );
}
