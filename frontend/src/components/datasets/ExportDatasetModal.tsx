import {
  AlertCircle,
  AlertTriangle,
  Download,
  GitPullRequest,
  Globe,
  Loader2,
  Lock,
  UploadCloud,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  ApiError,
  exportDatasetToHf,
  exportDatasetZip,
  fetchExportEstimate,
  fetchHfTokenStatus,
  isAbortError,
} from "@/lib/api";
import { isValidHfRepoId, normalizeHfRepoId } from "@/lib/huggingface";
import { formatMessage, useLocale } from "@/lib/i18n";
import type {
  ExportEstimateResponse,
  ExportFormat,
  ExportJobStatus,
  Hdf5ImageCompression,
  HfExportRepoMode,
  HuggingFaceTokenStatus,
} from "@/types/rovon";

function formatEstimateBytes(bytes: number): string {
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  if (bytes >= gib) return `${(bytes / gib).toFixed(2)} GiB`;
  if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MiB`;
  return `${bytes} B`;
}

type ExportTab = "zip" | "hf";

interface ExportDatasetModalProps {
  open: boolean;
  datasetId: string;
  datasetName: string;
  activeEpisodeCount: number;
  defaultHfRepoId?: string | null;
  defaultCodebaseVersion?: string | null;
  onOpenChange: (open: boolean) => void;
  onHfExportCompleted?: (
    repoId: string,
    revision: string | null | undefined,
    job: ExportJobStatus,
    isPr: boolean,
  ) => void;
  onExportStateChange?: (isExporting: boolean, progress: number | null) => void;
}

export function ExportDatasetModal({
  open,
  datasetId,
  datasetName,
  activeEpisodeCount,
  defaultHfRepoId,
  defaultCodebaseVersion,
  onOpenChange,
  onHfExportCompleted,
  onExportStateChange,
}: ExportDatasetModalProps) {
  const { messages } = useLocale();
  const h = messages.huggingface;

  const [activeTab, setActiveTab] = useState<ExportTab>("zip");
  const [exportFormat, setExportFormat] = useState<ExportFormat>("lerobot_v3");
  const [hdf5Compression, setHdf5Compression] = useState<Hdf5ImageCompression>("jpeg");
  const [estimate, setEstimate] = useState<ExportEstimateResponse | null>(null);
  const [isLoadingEstimate, setIsLoadingEstimate] = useState<boolean>(false);
  const [episodesPerShard, setEpisodesPerShard] = useState<string>("");
  const [repoMode, setRepoMode] = useState<HfExportRepoMode>("existing");
  const [repoIdInput, setRepoIdInput] = useState<string>("");
  const [isPrivate, setIsPrivate] = useState<boolean>(true);
  const [createPr, setCreatePr] = useState<boolean>(false);
  const [commitMessage, setCommitMessage] = useState<string>("");
  const [tokenOverride, setTokenOverride] = useState<string>("");
  const [tokenStatus, setTokenStatus] = useState<HuggingFaceTokenStatus | null>(null);
  const [isLoadingTokenStatus, setIsLoadingTokenStatus] = useState<boolean>(false);
  const [pendingOverwriteRepo, setPendingOverwriteRepo] = useState<string | null>(null);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [jobStatus, setJobStatus] = useState<ExportJobStatus | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      setPendingOverwriteRepo(null);
      setTokenOverride("");
      setCommitMessage("");
      setEpisodesPerShard("");
      return;
    }
    setRepoMode("existing");
    setPendingOverwriteRepo(null);
    setRepoIdInput(defaultHfRepoId || "");
    setTokenOverride("");
    setCommitMessage("");
    setEpisodesPerShard("");
    setErrorMessage("");
    setJobStatus(null);
    setEstimate(null);
    setExportFormat("lerobot_v3");
    setHdf5Compression("jpeg");
    let cancelled = false;
    setIsLoadingTokenStatus(true);
    void fetchHfTokenStatus()
      .then((status) => {
        if (!cancelled) setTokenStatus(status);
      })
      .catch(() => {
        if (!cancelled) setTokenStatus(null);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingTokenStatus(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, defaultHfRepoId]);

  useEffect(() => {
    if (!open || activeTab !== "zip" || activeEpisodeCount === 0) {
      return;
    }
    const controller = new AbortController();
    setIsLoadingEstimate(true);
    const timer = globalThis.setTimeout(() => {
      void fetchExportEstimate(datasetId, {
        exportFormat,
        hdf5Compression,
        signal: controller.signal,
      })
        .then((res) => {
          if (!controller.signal.aborted) {
            setEstimate(res);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setEstimate(null);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setIsLoadingEstimate(false);
          }
        });
    }, 120);
    return () => {
      globalThis.clearTimeout(timer);
      controller.abort();
    };
  }, [open, activeTab, datasetId, activeEpisodeCount, exportFormat, hdf5Compression]);

  const handleCancelOrClose = useCallback(() => {
    // Why: Closing or cancelling mid-export aborts polling and requests backend job cancellation.
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    onOpenChange(false);
  }, [onOpenChange]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      handleCancelOrClose();
      return;
    }
    onOpenChange(nextOpen);
  };

  const stageLabel = (() => {
    if (!jobStatus) return "";
    const key = jobStatus.stage as keyof typeof h.exportStages;
    const raw = h.exportStages[key] ?? jobStatus.stage;
    return formatMessage(raw, {
      done: jobStatus.processed_episodes,
      total: jobStatus.total_episodes,
    });
  })();

  const isZipBlockedByLimit =
    activeTab === "zip" && Boolean(estimate?.exceeds_limit || estimate?.exceeds_available_disk);

  const handleSubmitZip = async () => {
    if (isZipBlockedByLimit) {
      return;
    }
    const parsedShard = episodesPerShard.trim() ? Number.parseInt(episodesPerShard.trim(), 10) : undefined;
    const validShard = parsedShard && Number.isFinite(parsedShard) && parsedShard > 0 ? parsedShard : undefined;

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsRunning(true);
    setErrorMessage("");
    setJobStatus(null);
    onExportStateChange?.(true, 0);
    try {
      await exportDatasetZip(datasetId, {
        episodesPerShard: exportFormat === "lerobot_v3" ? validShard : undefined,
        exportFormat,
        hdf5Compression: exportFormat === "hdf5" ? hdf5Compression : undefined,
        signal: controller.signal,
        onProgress: (job) => {
          setJobStatus(job);
          onExportStateChange?.(true, job.progress_percent);
        },
      });
      onOpenChange(false);
    } catch (err) {
      if (isAbortError(err)) {
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : "Failed to export ZIP.");
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setIsRunning(false);
        onExportStateChange?.(false, null);
      }
    }
  };

  const handleSubmitHf = async (overwriteExisting = false) => {
    const normalizedRepo = normalizeHfRepoId(repoIdInput);
    if (!isValidHfRepoId(normalizedRepo)) {
      setErrorMessage(h.invalidRepoIdError);
      return;
    }
    const hasToken =
      Boolean(tokenOverride.trim()) ||
      Boolean(tokenStatus?.configured) ||
      Boolean(tokenStatus?.env_fallback_available);
    if (!hasToken) {
      setErrorMessage(h.exportTokenRequiredError);
      return;
    }
    const parsedShard = episodesPerShard.trim() ? Number.parseInt(episodesPerShard.trim(), 10) : undefined;
    const validShard = parsedShard && Number.isFinite(parsedShard) && parsedShard > 0 ? parsedShard : undefined;
    const effectiveCreatePr = repoMode === "existing" ? createPr : false;

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsRunning(true);
    setErrorMessage("");
    setJobStatus(null);
    onExportStateChange?.(true, 0);
    try {
      const done = await exportDatasetToHf(
        datasetId,
        {
          repo_id: normalizedRepo,
          repo_mode: repoMode,
          overwrite_existing: repoMode === "new" ? overwriteExisting : false,
          private: isPrivate,
          create_pr: effectiveCreatePr,
          commit_message: commitMessage.trim() || undefined,
          episodes_per_shard: validShard,
          token: tokenOverride.trim() || undefined,
        },
        {
          signal: controller.signal,
          onProgress: (job) => {
            setJobStatus(job);
            onExportStateChange?.(true, job.progress_percent);
          },
        },
      );
      setRepoIdInput(normalizedRepo);
      setTokenOverride("");
      onHfExportCompleted?.(normalizedRepo, defaultCodebaseVersion || "v3.0", done, effectiveCreatePr);
      // Close immediately on completion (matching ZIP export) to prevent accidental duplicate submissions.
      onOpenChange(false);
    } catch (err) {
      if (isAbortError(err)) {
        return;
      }
      if (
        !overwriteExisting &&
        err instanceof ApiError &&
        err.status === 409 &&
        err.code === "hf_repo_already_exists"
      ) {
        setPendingOverwriteRepo(normalizedRepo);
        return;
      }
      setErrorMessage(err instanceof Error ? err.message : "Failed to push to Hugging Face Hub.");
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setIsRunning(false);
        onExportStateChange?.(false, null);
      }
    }
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isRunning) {
      return;
    }
    if (activeTab === "zip") {
      void handleSubmitZip();
    } else {
      void handleSubmitHf();
    }
  };

  const hasHfToken =
    Boolean(tokenOverride.trim()) ||
    Boolean(tokenStatus?.configured) ||
    Boolean(tokenStatus?.env_fallback_available);
  const showMissingHfTokenError = activeTab === "hf" && !isLoadingTokenStatus && !hasHfToken;

  const tokenHintText = tokenStatus?.configured
    ? formatMessage(h.tokenUsingSavedHint, { hint: tokenStatus.token_hint || "hf_..." })
    : tokenStatus?.env_fallback_available
      ? h.tokenUsingEnvHint
      : h.tokenMissingHint;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="border border-slate-200 bg-white sm:max-w-lg dark:border-neutral-800 dark:bg-neutral-900">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-neutral-50">
            <span>{h.exportModalTitle}</span>
            <span className="max-w-[200px] truncate rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-slate-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
              {datasetName}
            </span>
          </DialogTitle>
          <DialogDescription className="text-xs text-slate-500 dark:text-neutral-400">
            {h.exportModalDescription}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <Tabs
            value={activeTab}
            onValueChange={(nextValue) => {
              if (isRunning) return;
              setErrorMessage("");
              setActiveTab(nextValue as ExportTab);
            }}
          >
            <TabsList className="h-9 gap-4 px-1">
              <TabsTrigger value="zip" disabled={isRunning}>
                {h.exportTabZip}
              </TabsTrigger>
              <TabsTrigger value="hf" disabled={isRunning}>
                {h.exportTabHf}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="zip">
              <div className="space-y-3 pt-3">
                <div className="rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-300">
                  {formatMessage(h.exportZipSummary, { count: activeEpisodeCount })}
                </div>

                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-slate-700 dark:text-neutral-300">
                    {h.exportFormatLabel}
                  </span>
                  <div className="grid grid-cols-2 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setErrorMessage("");
                        setExportFormat("lerobot_v3");
                      }}
                      className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        exportFormat === "lerobot_v3"
                          ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
                          : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
                      }`}
                    >
                      {h.exportFormatLeRobot}
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setErrorMessage("");
                        setExportFormat("hdf5");
                      }}
                      className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        exportFormat === "hdf5"
                          ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
                          : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
                      }`}
                    >
                      {h.exportFormatHdf5}
                    </button>
                  </div>
                </div>

                {exportFormat === "lerobot_v3" ? (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="rovon-export-zip-shard"
                      className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                    >
                      {h.exportZipShardLabel}
                    </label>
                    <Input
                      id="rovon-export-zip-shard"
                      type="number"
                      min={1}
                      max={10000}
                      value={episodesPerShard}
                      disabled={isRunning}
                      onChange={(event) => setEpisodesPerShard(event.target.value)}
                      placeholder={h.exportZipShardPlaceholder}
                      className="h-8 border-slate-200 bg-slate-50 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-slate-700 dark:text-neutral-300">
                      {h.exportHdf5ImageLabel}
                    </span>
                    <div className="grid grid-cols-1 gap-2">
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => setHdf5Compression("jpeg")}
                        className={`flex cursor-pointer flex-col gap-0.5 rounded-md border p-2.5 text-left transition-colors ${
                          hdf5Compression === "jpeg"
                            ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-100"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300"
                        }`}
                      >
                        <span className="flex items-center gap-1.5 text-xs font-semibold">
                          <span>{h.exportHdf5JpegTitle}</span>
                          <Badge
                            variant="secondary"
                            className="bg-blue-100 px-1.5 py-0 text-[10px] font-medium text-blue-800 dark:bg-blue-900/70 dark:text-blue-200"
                          >
                            {h.exportHdf5JpegBadge}
                          </Badge>
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-neutral-400">
                          {h.exportHdf5JpegHint}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => setHdf5Compression("uncompressed")}
                        className={`flex cursor-pointer flex-col gap-0.5 rounded-md border p-2.5 text-left transition-colors ${
                          hdf5Compression === "uncompressed"
                            ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-100"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300"
                        }`}
                      >
                        <span className="text-xs font-semibold">{h.exportHdf5RawTitle}</span>
                        <span className="text-[11px] text-slate-500 dark:text-neutral-400">
                          {h.exportHdf5RawHint}
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-[11px] dark:border-neutral-800 dark:bg-neutral-950/60">
                  <span className="text-slate-600 dark:text-neutral-400">{h.exportEstimateLabel}</span>
                  <span className="font-mono font-medium tabular-nums text-slate-900 dark:text-neutral-100">
                    {isLoadingEstimate
                      ? h.exportEstimateCalculating
                      : estimate
                        ? `~${formatEstimateBytes(estimate.estimated_bytes)}`
                        : "—"}
                  </span>
                </div>

                {estimate && (estimate.exceeds_limit || estimate.exceeds_available_disk) && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 p-2.5 text-[11px] text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
                  >
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{estimate.limit_error_message}</span>
                  </div>
                )}

                {estimate &&
                  estimate.exceeds_warning &&
                  !estimate.exceeds_limit &&
                  !estimate.exceeds_available_disk && (
                    <div
                      role="status"
                      className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-800 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{estimate.warning_message}</span>
                    </div>
                  )}
              </div>
            </TabsContent>

            <TabsContent value="hf">
              <div className="space-y-3.5 pt-3">
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-slate-700 dark:text-neutral-300">
                    {h.exportHfRepoModeLabel}
                  </span>
                  <div className="grid grid-cols-2 rounded-md border border-slate-200 bg-slate-100 p-0.5 dark:border-neutral-700 dark:bg-neutral-950">
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setErrorMessage("");
                        setRepoMode("existing");
                      }}
                      className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        repoMode === "existing"
                          ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
                          : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
                      }`}
                    >
                      {h.exportHfExistingRepo}
                    </button>
                    <button
                      type="button"
                      disabled={isRunning}
                      onClick={() => {
                        setErrorMessage("");
                        setRepoMode("new");
                      }}
                      className={`cursor-pointer rounded px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        repoMode === "new"
                          ? "bg-white text-slate-900 shadow-xs dark:bg-neutral-800 dark:text-neutral-50"
                          : "text-slate-600 hover:text-slate-900 dark:text-neutral-400 dark:hover:text-neutral-200"
                      }`}
                    >
                      {h.exportHfNewRepo}
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="rovon-export-hf-repo"
                    className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                  >
                    {h.exportHfRepoIdLabel}
                  </label>
                  <Input
                    id="rovon-export-hf-repo"
                    type="text"
                    value={repoIdInput}
                    disabled={isRunning}
                    onChange={(event) => setRepoIdInput(event.target.value)}
                    placeholder={h.exportHfRepoIdPlaceholder}
                    className="h-8 border-slate-200 bg-slate-50 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-950"
                  />
                </div>

                {repoMode === "new" ? (
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-slate-700 dark:text-neutral-300">
                      {h.exportHfVisibilityLabel}
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => setIsPrivate(true)}
                        className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
                          isPrivate
                            ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300"
                        }`}
                      >
                        <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="flex flex-col gap-0.5">
                          <span className="text-xs font-semibold">{h.exportHfPrivate}</span>
                          <span className="text-[11px] text-slate-500 dark:text-neutral-400">
                            {h.exportHfPrivateHint}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => setIsPrivate(false)}
                        className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
                          !isPrivate
                            ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300"
                        }`}
                      >
                        <Globe className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="flex flex-col gap-0.5">
                          <span className="text-xs font-semibold">{h.exportHfPublic}</span>
                          <span className="text-[11px] text-slate-500 dark:text-neutral-400">
                            {h.exportHfPublicHint}
                          </span>
                        </span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <span className="block text-xs font-medium text-slate-700 dark:text-neutral-300">
                      {h.exportHfPushModeLabel}
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => setCreatePr(false)}
                        className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
                          !createPr
                            ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300"
                        }`}
                      >
                        <UploadCloud className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="flex flex-col gap-0.5">
                          <span className="text-xs font-semibold">{h.exportHfDirectPush}</span>
                          <span className="text-[11px] text-slate-500 dark:text-neutral-400">
                            {h.exportHfDirectPushHint}
                          </span>
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={isRunning}
                        onClick={() => setCreatePr(true)}
                        className={`flex cursor-pointer items-start gap-2 rounded-md border p-2.5 text-left transition-colors ${
                          createPr
                            ? "border-blue-500 bg-blue-50/70 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-200"
                            : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300"
                        }`}
                      >
                        <GitPullRequest className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span className="flex flex-col gap-0.5">
                          <span className="text-xs font-semibold">{h.exportHfCreatePr}</span>
                          <span className="text-[11px] text-slate-500 dark:text-neutral-400">
                            {h.exportHfCreatePrHint}
                          </span>
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  <label
                    htmlFor="rovon-export-hf-commit"
                    className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                  >
                    {h.exportHfCommitMessageLabel}
                  </label>
                  <Input
                    id="rovon-export-hf-commit"
                    type="text"
                    value={commitMessage}
                    disabled={isRunning}
                    onChange={(event) => setCommitMessage(event.target.value)}
                    placeholder={h.exportHfCommitMessagePlaceholder}
                    className="h-8 border-slate-200 bg-slate-50 text-xs dark:border-neutral-700 dark:bg-neutral-950"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="rovon-export-hf-token"
                      className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
                    >
                      {h.tokenOverrideLabel}
                    </label>
                    <Link
                      to="/settings?section=integrations"
                      onClick={() => onOpenChange(false)}
                      className="text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
                    >
                      {h.openTokenSettingsLink}
                    </Link>
                  </div>
                  <Input
                    id="rovon-export-hf-token"
                    type="password"
                    autoComplete="off"
                    value={tokenOverride}
                    disabled={isRunning}
                    aria-invalid={showMissingHfTokenError}
                    onChange={(event) => setTokenOverride(event.target.value)}
                    placeholder={h.tokenOverridePlaceholder}
                    className={`h-8 bg-slate-50 font-mono text-xs dark:bg-neutral-950 ${
                      showMissingHfTokenError
                        ? "border-rose-400 focus-visible:border-rose-500 dark:border-rose-700"
                        : "border-slate-200 dark:border-neutral-700"
                    }`}
                  />
                  {showMissingHfTokenError ? (
                    <div
                      role="alert"
                      className="flex items-center justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 p-2 text-[11px] text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300"
                    >
                      <div className="flex min-w-0 items-start gap-1.5">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{h.exportTokenRequiredError}</span>
                      </div>
                      <Link
                        to="/settings?section=integrations"
                        onClick={() => onOpenChange(false)}
                        className="shrink-0 rounded border border-rose-300 bg-white px-2 py-0.5 font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-neutral-900 dark:text-rose-300 dark:hover:bg-rose-950"
                      >
                        {h.openTokenSettingsLink}
                      </Link>
                    </div>
                  ) : (
                    <p className="text-[11px] text-slate-500 dark:text-neutral-400">
                      {tokenHintText}
                    </p>
                  )}
                </div>
              </div>
            </TabsContent>
          </Tabs>

          {isRunning && jobStatus && (
            <div className="space-y-1.5 rounded-md border border-blue-200 bg-blue-50/70 p-3 dark:border-blue-900/70 dark:bg-blue-950/40">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-blue-900 dark:text-blue-200">
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span className="truncate">{stageLabel}</span>
                </span>
                <span className="shrink-0 font-mono tabular-nums">{jobStatus.progress_percent}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-blue-100 dark:bg-blue-950">
                <div
                  className="h-full rounded-full bg-blue-600 transition-all duration-200 dark:bg-blue-500"
                  style={{ width: `${Math.min(100, Math.max(0, jobStatus.progress_percent))}%` }}
                />
              </div>
            </div>
          )}

          {errorMessage && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700 dark:border-rose-900/80 dark:bg-rose-950/50 dark:text-rose-300">
              <div className="flex min-w-0 items-start gap-2">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{errorMessage}</span>
              </div>
              {activeTab === "hf" && (
                <Link
                  to="/settings?section=integrations"
                  onClick={() => onOpenChange(false)}
                  className="shrink-0 rounded border border-rose-300 bg-white px-2 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-neutral-900 dark:text-rose-300 dark:hover:bg-rose-950"
                >
                  {h.openTokenSettingsLink}
                </Link>
              )}
            </div>
          )}

          <DialogFooter className="border-t border-slate-100 bg-slate-50 dark:border-neutral-800 dark:bg-neutral-950">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleCancelOrClose}
              className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
            >
              {h.cancelButton}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={
                isRunning ||
                activeEpisodeCount === 0 ||
                isZipBlockedByLimit ||
                (activeTab === "hf" && !hasHfToken)
              }
              className="bg-blue-600 text-xs text-white hover:bg-blue-700 dark:hover:bg-blue-500"
            >
              {isRunning ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>
                    {activeTab === "zip" ? h.exportZipRunningButton : h.exportHfRunningButton}
                  </span>
                </>
              ) : activeTab === "zip" ? (
                <>
                  <Download className="h-3.5 w-3.5" />
                  <span>{h.exportZipSubmitButton}</span>
                </>
              ) : (
                <>
                  <UploadCloud className="h-3.5 w-3.5" />
                  <span>{h.exportHfSubmitButton}</span>
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>

      <AlertDialog
        open={Boolean(pendingOverwriteRepo)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setPendingOverwriteRepo(null);
          }
        }}
      >
        <AlertDialogContent className="border border-slate-200 bg-white sm:max-w-md dark:border-neutral-800 dark:bg-neutral-900">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm font-semibold text-slate-900 dark:text-neutral-50">
              {h.exportHfOverwriteTitle}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs text-slate-600 dark:text-neutral-400">
              {formatMessage(h.exportHfOverwriteDescription, {
                repoId: pendingOverwriteRepo ?? "",
                visibility: isPrivate ? h.exportHfPrivate : h.exportHfPublic,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="text-xs">{h.cancelButton}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setPendingOverwriteRepo(null);
                void handleSubmitHf(true);
              }}
              className="bg-amber-600 text-xs text-white hover:bg-amber-700 dark:bg-amber-600 dark:hover:bg-amber-500"
            >
              {h.exportHfOverwriteConfirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
