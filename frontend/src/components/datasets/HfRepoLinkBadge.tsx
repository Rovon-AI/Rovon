import { ExternalLink } from "lucide-react";
import { buildHfDatasetUrl } from "@/lib/huggingface";
import { formatMessage, useLocale } from "@/lib/i18n";

interface HfRepoLinkBadgeProps {
  repoId: string;
  revision?: string | null;
  compact?: boolean;
}

export function HfRepoLinkBadge({ repoId, revision, compact = false }: HfRepoLinkBadgeProps) {
  const { messages } = useLocale();
  const href = buildHfDatasetUrl(repoId, revision);
  const title = formatMessage(messages.huggingface.hfBadgeTooltip, { repoId });

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      onClick={(event) => event.stopPropagation()}
      className="inline-flex shrink-0 items-center gap-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium text-amber-800 transition-colors hover:bg-amber-100 dark:border-amber-800/80 dark:bg-amber-950/60 dark:text-amber-200 dark:hover:bg-amber-900/60"
    >
      <span className={compact ? "max-w-[140px] truncate" : "max-w-[200px] truncate"}>
        {compact ? "HF" : repoId}
      </span>
      <ExternalLink className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
    </a>
  );
}
