import { Loader2 } from "lucide-react";
import { Link } from "react-router";
import { Input } from "@/components/ui/input";
import { normalizeHfRepoId } from "@/lib/huggingface";
import { formatMessage, useLocale } from "@/lib/i18n";
import type { HfImportJobStatus, HuggingFaceTokenStatus } from "@/types/rovon";

interface ImportHuggingFaceTabProps {
  isImporting: boolean;
  repoId: string;
  revision: string;
  datasetName: string;
  tokenOverride: string;
  tokenStatus: HuggingFaceTokenStatus | null;
  jobStatus: HfImportJobStatus | null;
  onRepoIdChange: (value: string) => void;
  onRevisionChange: (value: string) => void;
  onDatasetNameChange: (value: string) => void;
  onTokenOverrideChange: (value: string) => void;
  onCloseForSettings: () => void;
}

export function ImportHuggingFaceTab({
  isImporting,
  repoId,
  revision,
  datasetName,
  tokenOverride,
  tokenStatus,
  jobStatus,
  onRepoIdChange,
  onRevisionChange,
  onDatasetNameChange,
  onTokenOverrideChange,
  onCloseForSettings,
}: ImportHuggingFaceTabProps) {
  const { messages } = useLocale();
  const h = messages.huggingface;

  const normalizedRepo = normalizeHfRepoId(repoId);
  const derivedName = normalizedRepo.includes("/") ? normalizedRepo.split("/")[1] : "";

  const stageLabel = (() => {
    if (!jobStatus) return "";
    if (jobStatus.stage === "downloading") {
      return formatMessage(h.importStages.downloading, {
        done: jobStatus.downloaded_files,
        total: jobStatus.total_files,
      });
    }
    const key = jobStatus.stage as keyof typeof h.importStages;
    return h.importStages[key] ?? jobStatus.stage;
  })();

  const tokenHintText = tokenStatus?.configured
    ? formatMessage(h.tokenUsingSavedHint, { hint: tokenStatus.token_hint || "hf_..." })
    : tokenStatus?.env_fallback_available
      ? h.tokenUsingEnvHint
      : h.tokenMissingHint;

  return (
    <div className="space-y-3.5 pt-3">
      <div className="space-y-1.5">
        <label
          htmlFor="rovon-import-hf-repo"
          className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
        >
          {h.repoIdLabel}
        </label>
        <Input
          id="rovon-import-hf-repo"
          type="text"
          value={repoId}
          disabled={isImporting}
          onChange={(event) => onRepoIdChange(event.target.value)}
          placeholder={h.repoIdPlaceholder}
          className="h-8 border-slate-200 bg-slate-50 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
        />
        <p className="text-[11px] text-slate-500 dark:text-neutral-400">{h.repoIdHint}</p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label
            htmlFor="rovon-import-hf-revision"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {h.revisionLabel}
          </label>
          <Input
            id="rovon-import-hf-revision"
            type="text"
            value={revision}
            disabled={isImporting}
            onChange={(event) => onRevisionChange(event.target.value)}
            placeholder={h.revisionPlaceholder}
            className="h-8 border-slate-200 bg-slate-50 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
          />
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="rovon-import-hf-name"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {h.datasetNameLabel}
          </label>
          <Input
            id="rovon-import-hf-name"
            type="text"
            value={datasetName}
            disabled={isImporting}
            onChange={(event) => onDatasetNameChange(event.target.value)}
            placeholder={derivedName || h.datasetNamePlaceholder}
            className="h-8 border-slate-200 bg-slate-50 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="rovon-import-hf-token"
            className="block text-xs font-medium text-slate-700 dark:text-neutral-300"
          >
            {h.tokenOverrideLabel}
          </label>
          <Link
            to="/settings?section=integrations"
            onClick={onCloseForSettings}
            className="text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            {h.openTokenSettingsLink}
          </Link>
        </div>
        <Input
          id="rovon-import-hf-token"
          type="password"
          autoComplete="off"
          value={tokenOverride}
          disabled={isImporting}
          onChange={(event) => onTokenOverrideChange(event.target.value)}
          placeholder={h.tokenOverridePlaceholder}
          className="h-8 border-slate-200 bg-slate-50 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus-visible:bg-white dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
        />
        <p className="text-[11px] text-slate-500 dark:text-neutral-400">{tokenHintText}</p>
      </div>

      {isImporting && jobStatus && (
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
    </div>
  );
}
