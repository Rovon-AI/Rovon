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
      className="inline-flex shrink-0 items-center gap-1 rounded-sm px-1 py-0.5 text-[11px] font-medium text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-[#0a4c95] dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-blue-400"
    >
      <span className={compact ? "max-w-[140px] truncate" : "max-w-[200px] truncate"}>
        {compact ? "HF" : repoId}
      </span>
      <ExternalLink className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
    </a>
  );
}
