import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  FileBox,
  FolderOpen,
  Loader2,
  X,
} from "lucide-react";
import { type DragEvent, type KeyboardEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { DatasetImportJobStatus, ImportUploadProgress } from "@/types/rovon";

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const LARGE_UPLOAD_WARNING_BYTES = 500 * BYTES_PER_MB;
const LARGE_UPLOAD_WARNING_FILES = 20;

export type Hdf5SourceMode = "upload" | "local";

function formatByteSize(bytes: number): string {
  if (bytes >= BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }
  if (bytes >= BYTES_PER_MB) {
    return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
  }
  return `${bytes} B`;
}

function deriveNameFromPath(pathValue: string): string {
  const normalized = pathValue.trim().replace(/[\\/]+$/, "");
  if (!normalized) return "";
  const segments = normalized.split(/[\\/]/);
  const last = segments[segments.length - 1] ?? "";
  return last.replace(/\.(hdf5|h5)$/i, "");
}

interface ImportHdf5TabProps {
  isImporting: boolean;
  sourceMode: Hdf5SourceMode;
  selectedFiles: File[];
  localPath: string;
  datasetName: string;
  fpsInput: string;
  robotType: string;
  defaultTask: string;
  swapBgrRgb: boolean;
  uploadProgress: ImportUploadProgress;
  jobStatus: DatasetImportJobStatus | null;
  onSourceModeChange: (mode: Hdf5SourceMode) => void;
  onAddFiles: (files: FileList | File[]) => void;
  onMoveFile: (index: number, direction: -1 | 1) => void;
  onRemoveFile: (index: number) => void;
  onLocalPathChange: (value: string) => void;
  onDatasetNameChange: (value: string) => void;
  onFpsInputChange: (value: string) => void;
  onRobotTypeChange: (value: string) => void;
  onDefaultTaskChange: (value: string) => void;
  onSwapBgrRgbChange: (checked: boolean) => void;
}

export function ImportHdf5Tab({
  isImporting,
  sourceMode,
  selectedFiles,
  localPath,
  datasetName,
  fpsInput,
  robotType,
  defaultTask,
  swapBgrRgb,
  uploadProgress,
  jobStatus,
  onSourceModeChange,
  onAddFiles,
  onMoveFile,
  onRemoveFile,
  onLocalPathChange,
  onDatasetNameChange,
  onFpsInputChange,
  onRobotTypeChange,
  onDefaultTaskChange,
  onSwapBgrRgbChange,
}: ImportHdf5TabProps) {
  const { messages } = useLocale();
  const m = messages.importModal;
  const h = m.hdf5;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const totalBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
  const showLargeGuide =
    sourceMode === "upload" &&
    (selectedFiles.length >= LARGE_UPLOAD_WARNING_FILES || totalBytes >= LARGE_UPLOAD_WARNING_BYTES);

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(false);
    if (!isImporting && event.dataTransfer.files?.length) {
      onAddFiles(event.dataTransfer.files);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isImporting && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      fileInputRef.current?.click();
    }
  };

  const stageLabel = (() => {
    if (!jobStatus) return "";
    const key = jobStatus.stage as keyof typeof h.stages;
    const raw = h.stages[key] ?? jobStatus.stage;
    return formatMessage(raw, {
      done: jobStatus.processed_episodes,
      total: jobStatus.total_episodes,
    });
  })();

  const isUploadingChunks =
    isImporting && sourceMode === "upload" && !jobStatus && uploadProgress.percent < 100;

  return (
    <div className="space-y-3 pt-3">
      <div className="grid grid-cols-2 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
        <button
          type="button"
          disabled={isImporting}
          onClick={() => onSourceModeChange("upload")}
          className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
            sourceMode === "upload"
              ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
              : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
          }`}
        >
          {h.modeUpload}
        </button>
        <button
          type="button"
          disabled={isImporting}
          onClick={() => onSourceModeChange("local")}
          className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
            sourceMode === "local"
              ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
              : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
          }`}
        >
          {h.modeLocal}
        </button>
      </div>

      {sourceMode === "upload" ? (
        <div className="space-y-2.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".hdf5,.h5"
            multiple
            disabled={isImporting}
            onChange={(event) => {
              if (event.target.files?.length) {
                onAddFiles(event.target.files);
                event.target.value = "";
              }
            }}
            className="hidden"
          />
          <div
            role="button"
            tabIndex={isImporting ? -1 : 0}
            aria-disabled={isImporting}
            onClick={() => {
              if (!isImporting) fileInputRef.current?.click();
            }}
            onKeyDown={handleKeyDown}
            onDragEnter={(e) => {
              e.preventDefault();
              if (!isImporting) setIsDragOver(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!isImporting) e.dataTransfer.dropEffect = "copy";
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setIsDragOver(false);
            }}
            onDrop={handleDrop}
            className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed px-4 py-4 text-center transition-colors ${
              isImporting
                ? "cursor-not-allowed border-slate-200 bg-slate-50/70 opacity-60 dark:border-neutral-800 dark:bg-neutral-950/60"
                : isDragOver
                  ? "cursor-copy border-blue-500 bg-blue-50/80 dark:border-blue-500 dark:bg-blue-950/40"
                  : "cursor-pointer border-slate-300 bg-slate-50/70 hover:border-slate-400 hover:bg-slate-100/80 dark:border-neutral-700 dark:bg-neutral-950/60 dark:hover:border-neutral-600 dark:hover:bg-neutral-800/60"
            }`}
          >
            <FileBox className="h-5 w-5 text-slate-500 dark:text-neutral-400" />
            <span className="text-xs font-medium text-slate-700 dark:text-neutral-200">
              {h.dropzoneTitle}
            </span>
            <span className="text-[11px] text-slate-500 dark:text-neutral-400">
              {h.dropzoneHint}
            </span>
          </div>

          {showLargeGuide && (
            <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {formatMessage(h.largeUploadGuide, {
                  count: selectedFiles.length,
                  size: formatByteSize(totalBytes),
                })}
              </span>
            </div>
          )}

          {selectedFiles.length > 0 && (
            <div className="space-y-1.5 rounded-md border border-slate-200 bg-slate-50/60 p-2 dark:border-neutral-800 dark:bg-neutral-950/50">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-semibold text-slate-700 dark:text-neutral-200">
                  {formatMessage(h.orderPreviewTitle, { count: selectedFiles.length })}
                </span>
                <span className="font-mono tabular-nums text-slate-500 dark:text-neutral-400">
                  {formatByteSize(totalBytes)}
                </span>
              </div>
              <p className="text-[10px] text-slate-500 dark:text-neutral-400">{h.orderPreviewHint}</p>
              <ul className="max-h-32 space-y-1 overflow-y-auto pr-1">
                {selectedFiles.map((file, idx) => (
                  <li
                    key={`${file.name}-${file.size}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] dark:border-neutral-800 dark:bg-neutral-900"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="shrink-0 font-mono text-[10px] text-slate-400">#{idx}</span>
                      <span className="truncate font-mono text-slate-800 dark:text-neutral-100">
                        {file.name}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <span className="mr-1 font-mono text-[10px] tabular-nums text-slate-400">
                        {formatByteSize(file.size)}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        disabled={isImporting || idx === 0}
                        aria-label={h.moveUpAria}
                        onClick={() => onMoveFile(idx, -1)}
                        className="h-5 w-5"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        disabled={isImporting || idx === selectedFiles.length - 1}
                        aria-label={h.moveDownAria}
                        onClick={() => onMoveFile(idx, 1)}
                        className="h-5 w-5"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        disabled={isImporting}
                        aria-label={h.removeAria}
                        onClick={() => onRemoveFile(idx)}
                        className="h-5 w-5 text-slate-400 hover:text-rose-600"
                      >
                        <X className="h-3 w-3" />
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="space-y-1.5">
            <label
              htmlFor="rovon-import-hdf5-local-path"
              className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
            >
              {h.localPathLabel}
            </label>
            <Input
              id="rovon-import-hdf5-local-path"
              type="text"
              value={localPath}
              disabled={isImporting}
              onChange={(event) => onLocalPathChange(event.target.value)}
              placeholder={h.localPathPlaceholder}
              className="h-8 border-slate-200 bg-slate-50 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-950"
            />
          </div>
          <div className="flex items-start gap-2 rounded-md border border-slate-200 bg-slate-50/80 p-2 text-[11px] text-slate-600 dark:border-neutral-800 dark:bg-neutral-950/70 dark:text-neutral-400">
            <FolderOpen className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{h.localPathNotice}</span>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <label
            htmlFor="rovon-import-hdf5-name"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {m.datasetIdLabel}
          </label>
          <Input
            id="rovon-import-hdf5-name"
            type="text"
            value={datasetName}
            disabled={isImporting}
            onChange={(event) => onDatasetNameChange(event.target.value)}
            placeholder={
              sourceMode === "local"
                ? deriveNameFromPath(localPath) || h.datasetIdPlaceholder
                : h.datasetIdPlaceholder
            }
            className="h-8 border-slate-200 bg-slate-50 text-xs dark:border-neutral-700 dark:bg-neutral-950"
          />
        </div>
        <div className="space-y-1">
          <label
            htmlFor="rovon-import-hdf5-fps"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {h.fpsLabel}
          </label>
          <Input
            id="rovon-import-hdf5-fps"
            type="number"
            min={1}
            max={1000}
            step="any"
            value={fpsInput}
            disabled={isImporting}
            onChange={(event) => onFpsInputChange(event.target.value)}
            className="h-8 border-slate-200 bg-slate-50 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-950"
          />
          <p className="text-[10px] text-slate-500 dark:text-neutral-400">{h.fpsHint}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <label
            htmlFor="rovon-import-hdf5-robot"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {h.robotTypeLabel}
          </label>
          <Input
            id="rovon-import-hdf5-robot"
            type="text"
            value={robotType}
            disabled={isImporting}
            onChange={(event) => onRobotTypeChange(event.target.value)}
            placeholder={h.robotTypePlaceholder}
            className="h-8 border-slate-200 bg-slate-50 text-xs dark:border-neutral-700 dark:bg-neutral-950"
          />
        </div>
        <div className="space-y-1">
          <label
            htmlFor="rovon-import-hdf5-task"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {h.defaultTaskLabel}
          </label>
          <Input
            id="rovon-import-hdf5-task"
            type="text"
            value={defaultTask}
            disabled={isImporting}
            onChange={(event) => onDefaultTaskChange(event.target.value)}
            placeholder={h.defaultTaskPlaceholder}
            className="h-8 border-slate-200 bg-slate-50 text-xs dark:border-neutral-700 dark:bg-neutral-950"
          />
        </div>
      </div>

      <label className="flex cursor-pointer items-start gap-2 rounded-md border border-slate-200 bg-slate-50/70 px-2.5 py-2 text-xs dark:border-neutral-800 dark:bg-neutral-950/60">
        <input
          type="checkbox"
          checked={swapBgrRgb}
          disabled={isImporting}
          onChange={(event) => onSwapBgrRgbChange(event.target.checked)}
          className="mt-0.5"
        />
        <span className="flex flex-col gap-0.5">
          <span className="font-medium text-slate-700 dark:text-neutral-200">{h.swapBgrLabel}</span>
          <span className="text-[10px] text-slate-500 dark:text-neutral-400">{h.swapBgrHint}</span>
        </span>
      </label>

      {isImporting && (
        <div className="space-y-2 rounded-md border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-900/80 dark:bg-blue-950/40">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-800 dark:text-neutral-200">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-blue-700 dark:text-blue-300">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span className="truncate">
                {isUploadingChunks
                  ? formatMessage(h.uploading, {
                      percent: uploadProgress.percent,
                      loaded: formatByteSize(uploadProgress.loaded),
                      total: formatByteSize(uploadProgress.total || totalBytes),
                    })
                  : stageLabel || h.stages.validating}
              </span>
            </span>
            <span className="shrink-0 font-mono tabular-nums">
              {jobStatus ? jobStatus.progress_percent : uploadProgress.percent}%
            </span>
          </div>
          <Progress value={jobStatus ? jobStatus.progress_percent : uploadProgress.percent} />
        </div>
      )}
    </div>
  );
}
