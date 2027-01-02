import { AlertCircle, CheckCircle2, ExternalLink, RefreshCw, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/lib/i18n";
import type { ExportJobStatus } from "@/types/rovon";

// Auto-dismiss the HF export banner after 10s so it doesn't permanently occupy vertical space,
// while pausing the timer whenever the user hovers over it to read or click links.
export const HF_EXPORT_BANNER_AUTO_DISMISS_MS = 10_000;

interface StudioNotificationBannerProps {
  errorMessage: string;
  remoteUpdatedNotice: boolean;
  autoMergedNotice: boolean;
  hfExportCompleted?: ExportJobStatus | null;
  isApplyingRemote?: boolean;
  onApplyRemoteUpdate: () => void;
  onDismissError: () => void;
  onDismissAutoMerged: () => void;
  onDismissHfExport?: () => void;
}

function isSafeHttpsUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function StudioNotificationBanner({
  errorMessage,
  remoteUpdatedNotice,
  autoMergedNotice,
  hfExportCompleted = null,
  isApplyingRemote = false,
  onApplyRemoteUpdate,
  onDismissError,
  onDismissAutoMerged,
  onDismissHfExport,
}: StudioNotificationBannerProps) {
  const { messages } = useLocale();
  const c = messages.studio.collaboration;
  const h = messages.huggingface;
  const [isHfBannerHovered, setIsHfBannerHovered] = useState(false);

  useEffect(() => {
    setIsHfBannerHovered(false);
  }, [hfExportCompleted]);

  useEffect(() => {
    if (!hfExportCompleted || isHfBannerHovered || !onDismissHfExport) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      onDismissHfExport();
    }, HF_EXPORT_BANNER_AUTO_DISMISS_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [hfExportCompleted, isHfBannerHovered, onDismissHfExport]);

  if (!errorMessage && !remoteUpdatedNotice && !autoMergedNotice && !hfExportCompleted) {
    return null;
  }

  return (
    <div className="shrink-0 divide-y divide-neutral-200 border-b border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
      {errorMessage && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 bg-rose-50 px-3 py-1.5 text-xs text-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
        >
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" strokeWidth={1.75} />
            <span className="truncate font-medium">{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={onDismissError}
            aria-label="Dismiss"
            className="shrink-0 rounded p-0.5 text-rose-600 hover:bg-rose-100 dark:text-rose-300 dark:hover:bg-rose-900/50"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>
      )}

      {remoteUpdatedNotice && (
        <div className="flex items-center justify-between gap-2 bg-blue-50 px-3 py-1.5 text-xs text-blue-900 dark:bg-blue-950/50 dark:text-blue-200">
          <div className="flex min-w-0 items-center gap-2">
            <RefreshCw className="h-3.5 w-3.5 shrink-0 text-[#0a4c95] dark:text-blue-400" strokeWidth={1.75} />
            <span className="truncate font-medium">{c.remoteUpdatedNotice}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={isApplyingRemote}
            onClick={onApplyRemoteUpdate}
            className="h-6 shrink-0 rounded border-blue-300 bg-white px-2.5 text-[11px] font-medium text-[#0a4c95] hover:bg-blue-100 dark:border-blue-700 dark:bg-neutral-900 dark:text-blue-300 dark:hover:bg-blue-950"
          >
            {c.applyLatestButton}
          </Button>
        </div>
      )}

      {autoMergedNotice && (
        <div className="flex items-center justify-between gap-2 bg-emerald-50 px-3 py-1.5 text-xs text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          <div className="flex min-w-0 items-center gap-2">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />
            <span className="truncate font-medium">{c.autoMergedNotice}</span>
          </div>
          <button
            type="button"
            onClick={onDismissAutoMerged}
            aria-label="Dismiss"
            className="shrink-0 rounded p-0.5 text-emerald-700 hover:bg-emerald-100 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.75} />
          </button>
        </div>
      )}

      {hfExportCompleted && (
        <div
          role="status"
          onMouseEnter={() => setIsHfBannerHovered(true)}
          onMouseLeave={() => setIsHfBannerHovered(false)}
          className="flex items-center justify-between gap-2 bg-emerald-50 px-3 py-1.5 text-xs text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200"
        >
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" strokeWidth={1.75} />
              <span className="truncate font-medium">
                {hfExportCompleted.hf_pr_url ? h.exportHfSuccessPrTitle : h.exportHfSuccessTitle}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {isSafeHttpsUrl(hfExportCompleted.hf_repo_url) && (
                <a
                  href={hfExportCompleted.hf_repo_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium underline hover:opacity-80"
                >
                  <span>{h.exportHfOpenRepo}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
              {isSafeHttpsUrl(hfExportCompleted.hf_pr_url) && (
                <a
                  href={hfExportCompleted.hf_pr_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium underline hover:opacity-80"
                >
                  <span>{h.exportHfOpenPr}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
              {isSafeHttpsUrl(hfExportCompleted.hf_commit_url) && !isSafeHttpsUrl(hfExportCompleted.hf_pr_url) && (
                <a
                  href={hfExportCompleted.hf_commit_url}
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
          {onDismissHfExport && (
            <button
              type="button"
              onClick={onDismissHfExport}
              aria-label="Dismiss"
              className="shrink-0 rounded p-0.5 text-emerald-700 hover:bg-emerald-100 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
            >
              <X className="h-3.5 w-3.5" strokeWidth={1.75} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
