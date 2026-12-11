"use client";

import {
  AlertCircle,
  Copy,
  FileArchive,
  FolderOpen,
  Link2,
  Loader2,
  Upload,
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
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  importDatasetZip,
  importLocalDataset,
  isAbortError,
  type UploadTaskHandle,
} from "@/lib/api";
import type {
  ImportDatasetResult,
  ImportUploadProgress,
  LocalImportMode,
} from "@/types/ticklab";

type ImportTab = "zip" | "local";

const BYTES_PER_MB = 1024 * 1024;
const BYTES_PER_GB = 1024 * 1024 * 1024;
const PROGRESS_MAX_PERCENT = 100;

const INITIAL_PROGRESS: ImportUploadProgress = {
  loaded: 0,
  total: 0,
  percent: 0,
};

interface ImportDatasetModalProps {
  open: boolean;
  teamId?: string;
  teamName?: string;
  onOpenChange: (open: boolean) => void;
  onImportStart?: () => void;
  onImported: (result: ImportDatasetResult) => void;
}

function formatByteSize(bytes: number): string {
  if (bytes >= BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

function isZipFileCandidate(file: File): boolean {
  return file.name.toLowerCase().endsWith(".zip");
}

function deriveDatasetIdFromPath(pathValue: string): string {
  const normalized = pathValue.trim().replace(/[\\/]+$/, "");
  if (!normalized) {
    return "";
  }
  const segments = normalized.split(/[\\/]/);
  return segments[segments.length - 1] ?? "";
}

export function ImportDatasetModal({
  open,
  teamId,
  teamName,
  onOpenChange,
  onImportStart,
  onImported,
}: ImportDatasetModalProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef<number>(0);
  const activeUploadRef = useRef<UploadTaskHandle<ImportDatasetResult> | null>(null);
  const localAbortRef = useRef<AbortController | null>(null);

  const [activeTab, setActiveTab] = useState<ImportTab>("zip");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [zipDatasetName, setZipDatasetName] = useState<string>("");
  const [localSourcePath, setLocalSourcePath] = useState<string>("");
  const [localDatasetName, setLocalDatasetName] = useState<string>("");
  const [localMode, setLocalMode] = useState<LocalImportMode>("link");

  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [uploadProgress, setUploadProgress] = useState<ImportUploadProgress>(INITIAL_PROGRESS);
  const [errorMessage, setErrorMessage] = useState<string>("");

  const abortActiveRequests = useCallback(() => {
    if (activeUploadRef.current) {
      const handle = activeUploadRef.current;
      activeUploadRef.current = null;
      handle.abort();
    }
    if (localAbortRef.current) {
      const controller = localAbortRef.current;
      localAbortRef.current = null;
      controller.abort();
    }
  }, []);

  const resetForm = useCallback(() => {
    dragCounterRef.current = 0;
    setIsDragOver(false);
    setSelectedFile(null);
    setZipDatasetName("");
    setLocalSourcePath("");
    setLocalDatasetName("");
    setLocalMode("link");
    setUploadProgress(INITIAL_PROGRESS);
    setErrorMessage("");
    setIsImporting(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }, []);

  useEffect(() => {
    return () => {
      abortActiveRequests();
    };
  }, [abortActiveRequests]);

  const handleCancelOrClose = useCallback(() => {
    // Why: Closing or cancelling mid-transfer aborts the active XHR/fetch cleanly and resets state.
    abortActiveRequests();
    resetForm();
    onOpenChange(false);
  }, [abortActiveRequests, onOpenChange, resetForm]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        handleCancelOrClose();
        return;
      }
      onOpenChange(true);
    },
    [handleCancelOrClose, onOpenChange],
  );

  const acceptZipFile = useCallback(
    (file: File | null) => {
      setErrorMessage("");
      if (!file) {
        setSelectedFile(null);
        return;
      }
      if (!isZipFileCandidate(file)) {
        setErrorMessage("無効なファイル形式です。.zip 拡張子のファイルを選択してください。");
        return;
      }
      setSelectedFile(file);
      if (!zipDatasetName.trim()) {
        setZipDatasetName(file.name.replace(/\.zip$/i, ""));
      }
    },
    [zipDatasetName],
  );

  const handleDragEnter = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (isImporting) {
      return;
    }
    dragCounterRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!isImporting) {
      event.dataTransfer.dropEffect = "copy";
    }
  };

  const handleDragLeave = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (isImporting) {
      return;
    }
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current = 0;
    setIsDragOver(false);
    if (isImporting) {
      return;
    }
    const droppedFile = event.dataTransfer.files?.[0] ?? null;
    acceptZipFile(droppedFile);
  };

  const handleDropZoneKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImporting) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      fileInputRef.current?.click();
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isImporting) {
      return;
    }

    if (activeTab === "zip") {
      if (!selectedFile) {
        setErrorMessage("LeRobot v3.0+ の .zip ファイルを選択またはドロップしてください。");
        return;
      }

      onImportStart?.();
      setIsImporting(true);
      setErrorMessage("");
      setUploadProgress({ loaded: 0, total: selectedFile.size, percent: 0 });

      const task = importDatasetZip(selectedFile, {
        datasetName: zipDatasetName,
        teamId,
        onProgress: (nextProgress) => {
          setUploadProgress(nextProgress);
        },
      });
      activeUploadRef.current = task;

      try {
        const result = await task.promise;
        activeUploadRef.current = null;
        resetForm();
        onOpenChange(false);
        onImported(result);
      } catch (err) {
        activeUploadRef.current = null;
        if (!isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : "ZIP のインポートに失敗しました。");
          setIsImporting(false);
          setUploadProgress(INITIAL_PROGRESS);
        }
      }
      return;
    }

    const trimmedSource = localSourcePath.trim();
    if (!trimmedSource) {
      setErrorMessage("取り込むローカルデータセットのフォルダパスを入力してください。");
      return;
    }

    onImportStart?.();
    const controller = new AbortController();
    localAbortRef.current = controller;
    setIsImporting(true);
    setErrorMessage("");

    try {
      const result = await importLocalDataset(
        {
          source_path: trimmedSource,
          mode: localMode,
          dataset_name: localDatasetName.trim() || undefined,
          team_id: teamId,
        },
        controller.signal,
      );
      localAbortRef.current = null;
      resetForm();
      onOpenChange(false);
      onImported(result);
    } catch (err) {
      localAbortRef.current = null;
      if (!isAbortError(err)) {
        setErrorMessage(
          err instanceof Error ? err.message : "ローカルディレクトリのインポートに失敗しました。",
        );
        setIsImporting(false);
      }
    }
  };

  const isPhaseTwoProcessing =
    isImporting && activeTab === "zip" && uploadProgress.percent >= PROGRESS_MAX_PERCENT;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="border border-slate-200 bg-white sm:max-w-lg dark:border-neutral-800 dark:bg-neutral-900">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-neutral-50">
            <span>データセットのインポート</span>
            {teamName && (
              <span className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                {teamName}
              </span>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-500 dark:text-neutral-400">
            <span className="font-mono text-slate-700 dark:text-neutral-200">meta/info.json</span>・
            <span className="font-mono text-slate-700 dark:text-neutral-200">meta/episodes/</span>・
            <span className="font-mono text-slate-700 dark:text-neutral-200">data/</span>・
            <span className="font-mono text-slate-700 dark:text-neutral-200">videos/</span> を含む LeRobot v3.0+
            データセットを取り込みます。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <Tabs
            value={activeTab}
            onValueChange={(nextValue) => {
              if (isImporting) {
                return;
              }
              setErrorMessage("");
              setActiveTab(nextValue as ImportTab);
            }}
          >
            <TabsList className="h-9 gap-4 px-1">
              <TabsTrigger value="zip" disabled={isImporting}>
                ZIPファイルをアップロード
              </TabsTrigger>
              <TabsTrigger value="local" disabled={isImporting}>
                ローカルフォルダパス指定
              </TabsTrigger>
            </TabsList>

            <TabsContent value="zip" className="space-y-3.5 pt-3">
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip,application/zip"
                disabled={isImporting}
                onChange={(event) => acceptZipFile(event.target.files?.[0] ?? null)}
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
                onKeyDown={handleDropZoneKeyDown}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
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
                      .zip ファイルをドラッグ＆ドロップ、またはクリックして選択
                    </span>
                    <span className="text-[11px] text-slate-400 dark:text-neutral-500">
                      同一ボリューム上で高速ストリーミング展開します
                    </span>
                  </span>
                )}
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="ticklab-import-zip-name"
                  className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                >
                  データセット ID（任意）
                </label>
                <Input
                  id="ticklab-import-zip-name"
                  type="text"
                  value={zipDatasetName}
                  disabled={isImporting}
                  onChange={(event) => setZipDatasetName(event.target.value)}
                  placeholder="例: so101_run_01"
                  className="h-8 border-slate-200 bg-slate-50 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                />
              </div>

              {isImporting && (
                <div className="space-y-2 rounded-md border border-blue-200 bg-blue-50/60 p-3 dark:border-blue-900/80 dark:bg-blue-950/40">
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-800 dark:text-neutral-200">
                    {isPhaseTwoProcessing ? (
                      <span className="flex items-center gap-1.5 font-medium text-blue-700 dark:text-blue-300">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>サーバーで展開・メタデータ検証中...</span>
                      </span>
                    ) : (
                      <span className="font-medium tabular-nums">
                        アップロード中... {uploadProgress.percent}% (
                        {formatByteSize(uploadProgress.loaded)} /{" "}
                        {formatByteSize(uploadProgress.total || selectedFile?.size || 0)})
                      </span>
                    )}
                  </div>
                  <Progress
                    value={isPhaseTwoProcessing ? PROGRESS_MAX_PERCENT : uploadProgress.percent}
                  />
                </div>
              )}
            </TabsContent>

            <TabsContent value="local" className="space-y-3.5 pt-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="ticklab-import-local-path"
                  className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                >
                  ローカルフォルダパス
                </label>
                <Input
                  id="ticklab-import-local-path"
                  type="text"
                  value={localSourcePath}
                  disabled={isImporting}
                  onChange={(event) => setLocalSourcePath(event.target.value)}
                  placeholder="/home/user/datasets/my_lerobot_dataset"
                  className="h-8 border-slate-200 bg-slate-50 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                />
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-700 dark:text-neutral-300">取り込み方式</span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={isImporting}
                    onClick={() => setLocalMode("link")}
                    className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
                      localMode === "link"
                        ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                        : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    }`}
                  >
                    <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-xs font-semibold">リンク (symlink)</span>
                      <span className="text-[11px] text-slate-500 dark:text-neutral-400">複製ゼロで即座に登録</span>
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={isImporting}
                    onClick={() => setLocalMode("copy")}
                    className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
                      localMode === "copy"
                        ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                        : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    }`}
                  >
                    <Copy className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-xs font-semibold">コピー (copy)</span>
                      <span className="text-[11px] text-slate-500 dark:text-neutral-400">管理ディレクトリへ複製</span>
                    </span>
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="ticklab-import-local-name"
                  className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                >
                  データセット ID（任意）
                </label>
                <Input
                  id="ticklab-import-local-name"
                  type="text"
                  value={localDatasetName}
                  disabled={isImporting}
                  onChange={(event) => setLocalDatasetName(event.target.value)}
                  placeholder={deriveDatasetIdFromPath(localSourcePath) || "省略時はフォルダ名を使用"}
                  className="h-8 border-slate-200 bg-slate-50 text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100 dark:placeholder:text-neutral-500 dark:focus-visible:bg-neutral-950"
                />
              </div>

              {isImporting && (
                <div className="flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50/60 p-3 text-xs font-medium text-blue-700 dark:border-blue-900/80 dark:bg-blue-950/40 dark:text-blue-300">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>ローカルフォルダを検証・登録しています...</span>
                </div>
              )}
            </TabsContent>
          </Tabs>

          {errorMessage && (
            <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          <DialogFooter className="border-t border-slate-100 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleCancelOrClose}
              className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              キャンセル
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={
                isImporting ||
                (activeTab === "zip" ? !selectedFile : !localSourcePath.trim())
              }
              className="bg-blue-600 text-xs text-white hover:bg-blue-700 dark:hover:bg-blue-500"
            >
              {isImporting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>インポート中...</span>
                </>
              ) : activeTab === "zip" ? (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  <span>ZIP をインポート</span>
                </>
              ) : (
                <>
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>フォルダを取り込む</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
