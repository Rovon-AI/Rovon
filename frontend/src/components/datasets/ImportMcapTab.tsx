import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  FolderOpen,
  Loader2,
  Radio,
  Search,
  X,
} from "lucide-react";
import { type DragEvent, type KeyboardEvent, useRef, useState } from "react";
import {
  McapTopicMappingPanel,
  type McapTopicMappingState,
} from "@/components/datasets/McapTopicMappingPanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { formatMessage, useLocale } from "@/lib/i18n";
import type {
  DatasetImportJobStatus,
  ImportUploadProgress,
  McapInspectResponse,
} from "@/types/rovon";

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const LARGE_UPLOAD_WARNING_BYTES = 500 * BYTES_PER_MB;
const LARGE_UPLOAD_WARNING_FILES = 20;

export type McapSourceMode = "upload" | "local";

function formatByteSize(bytes: number): string {
  if (bytes >= BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }
  if (bytes >= BYTES_PER_MB) {
    return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
  }
  return `${bytes} B`;
}

interface ImportMcapTabProps {
  isImporting: boolean;
  isInspecting: boolean;
  sourceMode: McapSourceMode;
  selectedFiles: File[];
  localPath: string;
  datasetName: string;
  inspectInfo: McapInspectResponse | null;
  mapping: McapTopicMappingState;
  hasStagedSession: boolean;
  uploadProgress: ImportUploadProgress;
  jobStatus: DatasetImportJobStatus | null;
  onSourceModeChange: (mode: McapSourceMode) => void;
  onAddFiles: (files: FileList | File[]) => void;
  onMoveFile: (index: number, direction: -1 | 1) => void;
  onRemoveFile: (index: number) => void;
  onLocalPathChange: (value: string) => void;
  onDatasetNameChange: (value: string) => void;
  onInspectLocal: () => void;
  onUploadAndInspect: () => void;
  onMappingChange: (patch: Partial<McapTopicMappingState>) => void;
}

export function ImportMcapTab({
  isImporting,
  isInspecting,
  sourceMode,
  selectedFiles,
  localPath,
  datasetName,
  inspectInfo,
  mapping,
  hasStagedSession,
  uploadProgress,
  jobStatus,
  onSourceModeChange,
  onAddFiles,
  onMoveFile,
  onRemoveFile,
  onLocalPathChange,
  onDatasetNameChange,
  onInspectLocal,
  onUploadAndInspect,
  onMappingChange,
}: ImportMcapTabProps) {
  const { messages } = useLocale();
  const c = messages.importModal.mcap;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const busy = isImporting || isInspecting;
  const totalBytes = selectedFiles.reduce((sum, file) => sum + file.size, 0);
  const showLargeGuide =
    sourceMode === "upload" &&
    (selectedFiles.length >= LARGE_UPLOAD_WARNING_FILES || totalBytes >= LARGE_UPLOAD_WARNING_BYTES);

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setIsDragOver(false);
    if (!busy && event.dataTransfer.files?.length) {
      onAddFiles(event.dataTransfer.files);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!busy && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      fileInputRef.current?.click();
    }
  };

  const stageLabel = (() => {
    if (!jobStatus) return "";
    const key = jobStatus.stage as keyof typeof c.stages;
    const raw = c.stages[key] ?? jobStatus.stage;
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
          disabled={busy}
          onClick={() => onSourceModeChange("upload")}
          className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
            sourceMode === "upload"
              ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
              : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
          }`}
        >
          {c.modeUpload}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onSourceModeChange("local")}
          className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
            sourceMode === "local"
              ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
              : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
          }`}
        >
          {c.modeLocal}
        </button>
      </div>

      {sourceMode === "upload" ? (
        <div className="space-y-2.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".mcap"
            multiple
            disabled={busy}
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
            tabIndex={busy ? -1 : 0}
            aria-disabled={busy}
            onClick={() => {
              if (!busy) fileInputRef.current?.click();
            }}
            onKeyDown={handleKeyDown}
            onDragEnter={(e) => {
              e.preventDefault();
              if (!busy) setIsDragOver(true);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (!busy) e.dataTransfer.dropEffect = "copy";
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setIsDragOver(false);
            }}
            onDrop={handleDrop}
            className={`flex flex-col items-center justify-center gap-1.5 rounded-lg border-2 border-dashed px-4 py-3.5 text-center transition-colors ${
              busy
                ? "cursor-not-allowed border-slate-200 bg-slate-50/70 opacity-60 dark:border-neutral-800 dark:bg-neutral-950/60"
                : isDragOver
                  ? "cursor-copy border-blue-500 bg-blue-50/80 dark:border-blue-500 dark:bg-blue-950/40"
                  : "cursor-pointer border-slate-300 bg-slate-50/70 hover:border-slate-400 hover:bg-slate-100/80 dark:border-neutral-700 dark:bg-neutral-950/60 dark:hover:border-neutral-600 dark:hover:bg-neutral-800/60"
            }`}
          >
            <Radio className="h-5 w-5 text-slate-500 dark:text-neutral-400" />
            <span className="text-xs font-medium text-slate-700 dark:text-neutral-200">
              {c.dropzoneTitle}
            </span>
            <span className="text-[11px] text-slate-500 dark:text-neutral-400">
              {c.dropzoneHint}
            </span>
          </div>

          {showLargeGuide && (
            <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-[11px] text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {formatMessage(c.largeUploadGuide, {
                  count: selectedFiles.length,
                  size: formatByteSize(totalBytes),
                })}
              </span>
            </div>
          )}

          {selectedFiles.length > 0 && (
            <div className="space-y-1.5 rounded-md border border-slate-200 bg-slate-50/60 p-2 dark:border-neutral-800 dark:bg-neutral-950/60">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium text-slate-700 dark:text-neutral-200">
                  {formatMessage(c.orderPreviewTitle, { count: selectedFiles.length })}
                </span>
                <span className="text-slate-500 dark:text-neutral-400">
                  {formatByteSize(totalBytes)}
                </span>
              </div>
              <p className="text-[10px] text-slate-500 dark:text-neutral-400">
                {c.orderPreviewHint}
              </p>
              <ul className="max-h-28 space-y-1 overflow-y-auto pr-1">
                {selectedFiles.map((file, idx) => (
                  <li
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] dark:border-neutral-800 dark:bg-neutral-900"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="w-5 shrink-0 font-mono text-[10px] text-slate-400">
                        #{idx}
                      </span>
                      <span className="truncate font-mono text-slate-800 dark:text-neutral-100">
                        {file.name}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-0.5">
                      <span className="mr-1 text-[10px] text-slate-400">
                        {formatByteSize(file.size)}
                      </span>
                      <button
                        type="button"
                        aria-label={c.moveUpAria}
                        disabled={busy || idx === 0}
                        onClick={() => onMoveFile(idx, -1)}
                        className="cursor-pointer rounded p-0.5 text-slate-500 hover:bg-slate-100 disabled:opacity-30 dark:hover:bg-neutral-800"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={c.moveDownAria}
                        disabled={busy || idx === selectedFiles.length - 1}
                        onClick={() => onMoveFile(idx, 1)}
                        className="cursor-pointer rounded p-0.5 text-slate-500 hover:bg-slate-100 disabled:opacity-30 dark:hover:bg-neutral-800"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={c.removeAria}
                        disabled={busy}
                        onClick={() => onRemoveFile(idx)}
                        className="cursor-pointer rounded p-0.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30 dark:hover:bg-rose-950/60"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-1.5">
          <label
            htmlFor="rovon-import-mcap-local-path"
            className="flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-neutral-200"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span>{c.localPathLabel}</span>
          </label>
          <div className="flex gap-2">
            <Input
              id="rovon-import-mcap-local-path"
              value={localPath}
              disabled={busy}
              placeholder={c.localPathPlaceholder}
              onChange={(e) => onLocalPathChange(e.target.value)}
              className="h-8 flex-1 bg-white font-mono text-xs dark:bg-neutral-900"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || !localPath.trim()}
              onClick={onInspectLocal}
              className="h-8 shrink-0 text-xs"
            >
              {isInspecting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Search className="h-3.5 w-3.5" />
              )}
              <span>{c.inspectButton}</span>
            </Button>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-neutral-400">{c.localPathNotice}</p>
        </div>
      )}

      {isInspecting && (
        <div className="flex items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-2 text-[11px] text-slate-600 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-300">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>{c.inspectingLabel}</span>
        </div>
      )}

      {inspectInfo && !inspectInfo.has_summary && inspectInfo.topics.length === 0 && !hasStagedSession && (
        <div className="space-y-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{c.unindexedNotice}</span>
          </div>
          {sourceMode === "upload" && selectedFiles.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={onUploadAndInspect}
              className="h-7 border-amber-300 bg-white text-[11px] text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-neutral-900 dark:text-amber-200"
            >
              <Search className="h-3 w-3" />
              <span>{c.uploadAndInspectButton}</span>
            </Button>
          )}
        </div>
      )}

      {inspectInfo && inspectInfo.topics.length > 0 && (
        <McapTopicMappingPanel
          inspectInfo={inspectInfo}
          state={mapping}
          disabled={busy}
          onChange={onMappingChange}
        />
      )}

      <div className="space-y-1">
        <label
          htmlFor="rovon-import-mcap-name"
          className="text-xs font-medium text-slate-700 dark:text-neutral-200"
        >
          {messages.importModal.datasetIdLabel}
        </label>
        <Input
          id="rovon-import-mcap-name"
          value={datasetName}
          disabled={busy}
          placeholder={c.datasetIdPlaceholder}
          onChange={(e) => onDatasetNameChange(e.target.value)}
          className="h-8 bg-white text-xs dark:bg-neutral-900"
        />
      </div>

      {(isUploadingChunks || (isImporting && jobStatus)) && (
        <div className="space-y-1.5 rounded-md border border-blue-200 bg-blue-50/70 p-2.5 dark:border-blue-900/60 dark:bg-blue-950/30">
          <div className="flex items-center justify-between text-[11px] font-medium text-blue-800 dark:text-blue-200">
            <span>
              {jobStatus
                ? stageLabel
                : formatMessage(c.uploading, {
                    percent: uploadProgress.percent,
                    loaded: formatByteSize(uploadProgress.loaded),
                    total: formatByteSize(uploadProgress.total),
                  })}
            </span>
            <span>{jobStatus ? `${jobStatus.progress_percent}%` : `${uploadProgress.percent}%`}</span>
          </div>
          <Progress value={jobStatus ? jobStatus.progress_percent : uploadProgress.percent} />
        </div>
      )}
    </div>
  );
}
