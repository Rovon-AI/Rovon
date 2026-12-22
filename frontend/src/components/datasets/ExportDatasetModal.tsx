import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  GitPullRequest,
  Globe,
  Loader2,
  Lock,
  UploadCloud,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router";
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
import { exportDatasetToHf, exportDatasetZip, fetchHfTokenStatus } from "@/lib/api";
import { isValidHfRepoId, normalizeHfRepoId } from "@/lib/huggingface";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { ExportJobStatus, HuggingFaceTokenStatus } from "@/types/rovon";

type ExportTab = "zip" | "hf";

interface ExportDatasetModalProps {
  open: boolean;
  datasetId: string;
  datasetName: string;
  activeEpisodeCount: number;
  defaultHfRepoId?: string | null;
  defaultCodebaseVersion?: string | null;
  onOpenChange: (open: boolean) => void;
  onHfExportCompleted?: (repoId: string, revision?: string | null) => void;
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
  const [episodesPerShard, setEpisodesPerShard] = useState<string>("");
  const [repoIdInput, setRepoIdInput] = useState<string>("");
  const [isPrivate, setIsPrivate] = useState<boolean>(true);
  const [createPr, setCreatePr] = useState<boolean>(false);
  const [commitMessage, setCommitMessage] = useState<string>("");
  const [tokenOverride, setTokenOverride] = useState<string>("");
  const [tokenStatus, setTokenStatus] = useState<HuggingFaceTokenStatus | null>(null);

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [jobStatus, setJobStatus] = useState<ExportJobStatus | null>(null);
  const [completedHfJob, setCompletedHfJob] = useState<ExportJobStatus | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>("");

  useEffect(() => {
    if (!open) {
      setTokenOverride("");
      setCommitMessage("");
      setEpisodesPerShard("");
      return;
    }
    setRepoIdInput(defaultHfRepoId || "");
    setTokenOverride("");
    setCommitMessage("");
    setEpisodesPerShard("");
    setErrorMessage("");
    setCompletedHfJob(null);
    setJobStatus(null);
    void fetchHfTokenStatus()
      .then((status) => setTokenStatus(status))
      .catch(() => setTokenStatus(null));
  }, [open, defaultHfRepoId]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isRunning) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const stageLabel = (() => {
    if (!jobStatus) return "";
    const key = jobStatus.stage as keyof typeof h.exportStages;
    return h.exportStages[key] ?? jobStatus.stage;
  })();

  const handleSubmitZip = async () => {
    const parsedShard = episodesPerShard.trim() ? Number.parseInt(episodesPerShard.trim(), 10) : undefined;
    const validShard = parsedShard && Number.isFinite(parsedShard) && parsedShard > 0 ? parsedShard : undefined;

    setIsRunning(true);
    setErrorMessage("");
    setJobStatus(null);
    onExportStateChange?.(true, 0);
    try {
      await exportDatasetZip(datasetId, {
        episodesPerShard: validShard,
        onProgress: (job) => {
          setJobStatus(job);
          onExportStateChange?.(true, job.progress_percent);
        },
      });
      onOpenChange(false);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to export ZIP.");
    } finally {
      setIsRunning(false);
      onExportStateChange?.(false, null);
    }
  };

  const handleSubmitHf = async () => {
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

    setIsRunning(true);
    setErrorMessage("");
    setCompletedHfJob(null);
    setJobStatus(null);
    onExportStateChange?.(true, 0);
    try {
      const done = await exportDatasetToHf(
        datasetId,
        {
          repo_id: normalizedRepo,
          private: isPrivate,
          create_pr: createPr,
          commit_message: commitMessage.trim() || undefined,
          episodes_per_shard: validShard,
          token: tokenOverride.trim() || undefined,
        },
        {
          onProgress: (job) => {
            setJobStatus(job);
            onExportStateChange?.(true, job.progress_percent);
          },
        },
      );
      setCompletedHfJob(done);
      setRepoIdInput(normalizedRepo);
      setTokenOverride("");
      if (!createPr) {
        onHfExportCompleted?.(normalizedRepo, defaultCodebaseVersion || "v3.0");
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to push to Hugging Face Hub.");
    } finally {
      setIsRunning(false);
      onExportStateChange?.(false, null);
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
              </div>
            </TabsContent>

            <TabsContent value="hf">
              <div className="space-y-3.5 pt-3">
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
                    onChange={(event) => setTokenOverride(event.target.value)}
                    placeholder={h.tokenOverridePlaceholder}
                    className="h-8 border-slate-200 bg-slate-50 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-950"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-neutral-400">
                    {tokenHintText}
                  </p>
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

          {completedHfJob && (
            <div className="space-y-2 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-200">
              <div className="flex items-center gap-1.5 font-semibold">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  {completedHfJob.hf_pr_url ? h.exportHfSuccessPrTitle : h.exportHfSuccessTitle}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {completedHfJob.hf_repo_url && (
                  <a
                    href={completedHfJob.hf_repo_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium underline hover:opacity-80"
                  >
                    <span>{h.exportHfOpenRepo}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
                {completedHfJob.hf_pr_url && (
                  <a
                    href={completedHfJob.hf_pr_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium underline hover:opacity-80"
                  >
                    <span>{h.exportHfOpenPr}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
                {completedHfJob.hf_commit_url && !completedHfJob.hf_pr_url && (
                  <a
                    href={completedHfJob.hf_commit_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium underline hover:opacity-80"
                  >
                    <span>{h.exportHfOpenCommit}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>
          )}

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
              disabled={isRunning}
              onClick={() => onOpenChange(false)}
              className="border-slate-200 bg-white text-xs text-slate-700 hover:bg-slate-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
            >
              {completedHfJob ? h.closeButton : h.cancelButton}
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={isRunning || activeEpisodeCount === 0}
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
    </Dialog>
  );
}
