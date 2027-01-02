import {
  AlertCircle,
  CloudDownload,
  FileBox,
  FolderOpen,
  Loader2,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Hdf5SourceMode, ImportHdf5Tab } from "@/components/datasets/ImportHdf5Tab";
import { ImportHuggingFaceTab } from "@/components/datasets/ImportHuggingFaceTab";
import { ImportLocalTab } from "@/components/datasets/ImportLocalTab";
import { ImportZipTab } from "@/components/datasets/ImportZipTab";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  fetchHfTokenStatus,
  importDatasetFromHf,
  importDatasetZip,
  importHdf5Files,
  importLocalDataset,
  importLocalHdf5Dataset,
  isAbortError,
  type UploadTaskHandle,
} from "@/lib/api";
import { isValidHfRepoId, normalizeHfRepoId } from "@/lib/huggingface";
import { useLocale } from "@/lib/i18n";
import type {
  DatasetImportJobStatus,
  HfImportJobStatus,
  HuggingFaceTokenStatus,
  ImportDatasetResult,
  ImportUploadProgress,
} from "@/types/rovon";

type ImportTab = "zip" | "local" | "hf" | "hdf5";

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function isHdf5FileCandidate(file: File): boolean {
  const lower = file.name.toLowerCase();
  return lower.endsWith(".hdf5") || lower.endsWith(".h5");
}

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

function isZipFileCandidate(file: File): boolean {
  return file.name.toLowerCase().endsWith(".zip");
}

export function ImportDatasetModal({
  open,
  teamId,
  teamName,
  onOpenChange,
  onImportStart,
  onImported,
}: ImportDatasetModalProps) {
  const { messages } = useLocale();
  const m = messages.importModal;
  const hfLabels = messages.huggingface;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragCounterRef = useRef<number>(0);
  const activeUploadRef = useRef<UploadTaskHandle<ImportDatasetResult> | null>(null);
  const localAbortRef = useRef<AbortController | null>(null);
  const hfAbortRef = useRef<AbortController | null>(null);
  const hdf5AbortRef = useRef<AbortController | null>(null);

  const [activeTab, setActiveTab] = useState<ImportTab>("zip");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [zipDatasetName, setZipDatasetName] = useState<string>("");
  const [localSourcePath, setLocalSourcePath] = useState<string>("");
  const [localDatasetName, setLocalDatasetName] = useState<string>("");
  const [hfRepoId, setHfRepoId] = useState<string>("");
  const [hfRevision, setHfRevision] = useState<string>("");
  const [hfDatasetName, setHfDatasetName] = useState<string>("");
  const [hfTokenOverride, setHfTokenOverride] = useState<string>("");
  const [hfTokenStatus, setHfTokenStatus] = useState<HuggingFaceTokenStatus | null>(null);
  const [hfJobStatus, setHfJobStatus] = useState<HfImportJobStatus | null>(null);

  const [hdf5SourceMode, setHdf5SourceMode] = useState<Hdf5SourceMode>("upload");
  const [hdf5Files, setHdf5Files] = useState<File[]>([]);
  const [hdf5LocalPath, setHdf5LocalPath] = useState<string>("");
  const [hdf5DatasetName, setHdf5DatasetName] = useState<string>("");
  const [hdf5FpsInput, setHdf5FpsInput] = useState<string>("50");
  const [hdf5RobotType, setHdf5RobotType] = useState<string>("");
  const [hdf5DefaultTask, setHdf5DefaultTask] = useState<string>("");
  const [hdf5SwapBgrRgb, setHdf5SwapBgrRgb] = useState<boolean>(false);
  const [hdf5JobStatus, setHdf5JobStatus] = useState<DatasetImportJobStatus | null>(null);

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
    if (hfAbortRef.current) {
      const controller = hfAbortRef.current;
      hfAbortRef.current = null;
      controller.abort();
    }
    if (hdf5AbortRef.current) {
      const controller = hdf5AbortRef.current;
      hdf5AbortRef.current = null;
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
    setHfRepoId("");
    setHfRevision("");
    setHfDatasetName("");
    setHfTokenOverride("");
    setHfJobStatus(null);
    setHdf5SourceMode("upload");
    setHdf5Files([]);
    setHdf5LocalPath("");
    setHdf5DatasetName("");
    setHdf5FpsInput("50");
    setHdf5RobotType("");
    setHdf5DefaultTask("");
    setHdf5SwapBgrRgb(false);
    setHdf5JobStatus(null);
    setUploadProgress(INITIAL_PROGRESS);
    setErrorMessage("");
    setIsImporting(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  }, []);

  useEffect(() => {
    if (!open || activeTab !== "hf") {
      return;
    }
    void fetchHfTokenStatus()
      .then((status) => setHfTokenStatus(status))
      .catch(() => setHfTokenStatus(null));
  }, [open, activeTab]);

  useEffect(() => {
    return () => {
      abortActiveRequests();
    };
  }, [abortActiveRequests]);

  const handleAddHdf5Files = useCallback(
    (incoming: FileList | File[]) => {
      setErrorMessage("");
      const list = Array.from(incoming);
      const valid = list.filter(isHdf5FileCandidate);
      if (valid.length !== list.length) {
        setErrorMessage(m.hdf5InvalidExtError);
      }
      if (valid.length === 0) {
        return;
      }
      setHdf5Files((prev) => {
        const merged = [...prev, ...valid];
        merged.sort((a, b) => NATURAL_COLLATOR.compare(a.name, b.name));
        return merged;
      });
    },
    [m.hdf5InvalidExtError],
  );

  const handleMoveHdf5File = useCallback((index: number, direction: -1 | 1) => {
    setHdf5Files((prev) => {
      const target = index + direction;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return next;
    });
  }, []);

  const handleRemoveHdf5File = useCallback((index: number) => {
    setHdf5Files((prev) => prev.filter((_, i) => i !== index));
  }, []);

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
        setErrorMessage(m.invalidZipError);
        return;
      }
      setSelectedFile(file);
      if (!zipDatasetName.trim()) {
        setZipDatasetName(file.name.replace(/\.zip$/i, ""));
      }
    },
    [m.invalidZipError, zipDatasetName],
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
        setErrorMessage(m.zipRequiredError);
        return;
      }

      onImportStart?.();
      setIsImporting(true);
      setErrorMessage("");
      setUploadProgress({ loaded: 0, total: selectedFile.size, percent: 0 });

      const task = importDatasetZip(selectedFile, {
        datasetName: zipDatasetName,
        teamId,
        asyncHdf5: true,
        onProgress: (nextProgress) => {
          setUploadProgress(nextProgress);
        },
        onAsyncJobProgress: (nextJob) => {
          setHdf5JobStatus(nextJob);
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
          setErrorMessage(err instanceof Error ? err.message : m.zipImportError);
          setIsImporting(false);
          setHdf5JobStatus(null);
          setUploadProgress(INITIAL_PROGRESS);
        }
      }
      return;
    }

    if (activeTab === "hdf5") {
      const parsedFps = Number.parseFloat(hdf5FpsInput);
      const effectiveFps = Number.isFinite(parsedFps) && parsedFps > 0 ? parsedFps : 50;
      if (hdf5SourceMode === "upload" && hdf5Files.length === 0) {
        setErrorMessage(m.hdf5RequiredError);
        return;
      }
      if (hdf5SourceMode === "local" && !hdf5LocalPath.trim()) {
        setErrorMessage(m.hdf5RequiredError);
        return;
      }
      onImportStart?.();
      const controller = new AbortController();
      hdf5AbortRef.current = controller;
      setIsImporting(true);
      setErrorMessage("");
      setHdf5JobStatus(null);
      setUploadProgress(INITIAL_PROGRESS);
      try {
        const result =
          hdf5SourceMode === "upload"
            ? await importHdf5Files(hdf5Files, {
                datasetName: hdf5DatasetName.trim() || undefined,
                teamId,
                fps: effectiveFps,
                robot_type: hdf5RobotType.trim() || undefined,
                default_task: hdf5DefaultTask.trim() || undefined,
                swap_bgr_rgb: hdf5SwapBgrRgb,
                signal: controller.signal,
                onUploadProgress: setUploadProgress,
                onJobProgress: setHdf5JobStatus,
              })
            : await importLocalHdf5Dataset(
                {
                  source_path: hdf5LocalPath.trim(),
                  dataset_name: hdf5DatasetName.trim() || undefined,
                  team_id: teamId,
                  fps: effectiveFps,
                  robot_type: hdf5RobotType.trim() || undefined,
                  default_task: hdf5DefaultTask.trim() || undefined,
                  swap_bgr_rgb: hdf5SwapBgrRgb,
                },
                {
                  signal: controller.signal,
                  onJobProgress: setHdf5JobStatus,
                },
              );
        hdf5AbortRef.current = null;
        resetForm();
        onOpenChange(false);
        onImported(result);
      } catch (err) {
        hdf5AbortRef.current = null;
        if (!isAbortError(err)) {
          setErrorMessage(err instanceof Error ? err.message : m.hdf5ImportError);
          setIsImporting(false);
          setHdf5JobStatus(null);
          setUploadProgress(INITIAL_PROGRESS);
        }
      }
      return;
    }

    if (activeTab === "hf") {
      const normalizedRepo = normalizeHfRepoId(hfRepoId);
      if (!isValidHfRepoId(normalizedRepo)) {
        setErrorMessage(hfLabels.invalidRepoIdError);
        return;
      }
      onImportStart?.();
      const controller = new AbortController();
      hfAbortRef.current = controller;
      setIsImporting(true);
      setErrorMessage("");
      setHfJobStatus(null);
      try {
        const result = await importDatasetFromHf(
          {
            repo_id: normalizedRepo,
            revision: hfRevision.trim() || undefined,
            dataset_name: hfDatasetName.trim() || undefined,
            team_id: teamId,
            token: hfTokenOverride.trim() || undefined,
          },
          {
            signal: controller.signal,
            onProgress: (nextJob) => setHfJobStatus(nextJob),
          },
        );
        hfAbortRef.current = null;
        resetForm();
        onOpenChange(false);
        onImported(result);
      } catch (err) {
        hfAbortRef.current = null;
        if (!isAbortError(err)) {
          setErrorMessage(
            err instanceof Error ? err.message : m.hfImportError,
          );
          setIsImporting(false);
        }
      }
      return;
    }

    const trimmedSource = localSourcePath.trim();
    if (!trimmedSource) {
      setErrorMessage(m.localPathRequiredError);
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
          mode: "copy",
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
          err instanceof Error ? err.message : m.localImportError,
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
            <span>{m.title}</span>
            {teamName && (
              <span className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] font-medium text-slate-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                {teamName}
              </span>
            )}
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-500 dark:text-neutral-400">
            {m.description}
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
            <TabsList className="h-9 gap-2 px-1">
              <TabsTrigger value="zip" disabled={isImporting}>
                {m.tabZip}
              </TabsTrigger>
              <TabsTrigger value="local" disabled={isImporting}>
                {m.tabLocal}
              </TabsTrigger>
              <TabsTrigger value="hf" disabled={isImporting}>
                {hfLabels.importTabLabel}
              </TabsTrigger>
              <TabsTrigger value="hdf5" disabled={isImporting}>
                {m.tabHdf5}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="zip">
              <ImportZipTab
                isImporting={isImporting}
                isDragOver={isDragOver}
                selectedFile={selectedFile}
                zipDatasetName={zipDatasetName}
                uploadProgress={uploadProgress}
                isPhaseTwoProcessing={isPhaseTwoProcessing}
                asyncJobStatus={hdf5JobStatus}
                fileInputRef={fileInputRef}
                onAcceptZipFile={acceptZipFile}
                onZipDatasetNameChange={setZipDatasetName}
                onDropZoneKeyDown={handleDropZoneKeyDown}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              />
            </TabsContent>

            <TabsContent value="local">
              <ImportLocalTab
                isImporting={isImporting}
                localSourcePath={localSourcePath}
                localDatasetName={localDatasetName}
                onLocalSourcePathChange={setLocalSourcePath}
                onLocalDatasetNameChange={setLocalDatasetName}
              />
            </TabsContent>

            <TabsContent value="hf">
              <ImportHuggingFaceTab
                isImporting={isImporting}
                repoId={hfRepoId}
                revision={hfRevision}
                datasetName={hfDatasetName}
                tokenOverride={hfTokenOverride}
                tokenStatus={hfTokenStatus}
                jobStatus={hfJobStatus}
                onRepoIdChange={setHfRepoId}
                onRevisionChange={setHfRevision}
                onDatasetNameChange={setHfDatasetName}
                onTokenOverrideChange={setHfTokenOverride}
                onCloseForSettings={handleCancelOrClose}
              />
            </TabsContent>

            <TabsContent value="hdf5">
              <ImportHdf5Tab
                isImporting={isImporting}
                sourceMode={hdf5SourceMode}
                selectedFiles={hdf5Files}
                localPath={hdf5LocalPath}
                datasetName={hdf5DatasetName}
                fpsInput={hdf5FpsInput}
                robotType={hdf5RobotType}
                defaultTask={hdf5DefaultTask}
                swapBgrRgb={hdf5SwapBgrRgb}
                uploadProgress={uploadProgress}
                jobStatus={hdf5JobStatus}
                onSourceModeChange={setHdf5SourceMode}
                onAddFiles={handleAddHdf5Files}
                onMoveFile={handleMoveHdf5File}
                onRemoveFile={handleRemoveHdf5File}
                onLocalPathChange={setHdf5LocalPath}
                onDatasetNameChange={setHdf5DatasetName}
                onFpsInputChange={setHdf5FpsInput}
                onRobotTypeChange={setHdf5RobotType}
                onDefaultTaskChange={setHdf5DefaultTask}
                onSwapBgrRgbChange={setHdf5SwapBgrRgb}
              />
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
              {m.cancelButton}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={
                isImporting ||
                (activeTab === "zip"
                  ? !selectedFile
                  : activeTab === "local"
                    ? !localSourcePath.trim()
                    : activeTab === "hdf5"
                      ? hdf5SourceMode === "upload"
                        ? hdf5Files.length === 0
                        : !hdf5LocalPath.trim()
                      : !hfRepoId.trim())
              }
              className="bg-blue-600 text-xs text-white hover:bg-blue-700 dark:hover:bg-blue-500"
            >
              {isImporting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{m.importingButton}</span>
                </>
              ) : activeTab === "zip" ? (
                <>
                  <Upload className="h-3.5 w-3.5" />
                  <span>{m.submitZipButton}</span>
                </>
              ) : activeTab === "local" ? (
                <>
                  <FolderOpen className="h-3.5 w-3.5" />
                  <span>{m.submitLocalButton}</span>
                </>
              ) : activeTab === "hdf5" ? (
                <>
                  <FileBox className="h-3.5 w-3.5" />
                  <span>{m.submitHdf5Button}</span>
                </>
              ) : (
                <>
                  <CloudDownload className="h-3.5 w-3.5" />
                  <span>{hfLabels.importSubmitButton}</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
