import { Link } from "react-router";
import { UserAvatar } from "@/components/UserAvatar";
import { useLocale } from "@/lib/i18n";
import type { RecentEpisodeEditItem } from "@/types/rovon";
import {
  formatRelativeEditTime,
  resolveRecentEditStatus,
  type RecentEditStatusKind,
} from "./homeRecentEditsFormat";

interface HomeRecentEditsListProps {
  items: RecentEpisodeEditItem[];
  isLoading: boolean;
  errorMessage: string;
}

const STATUS_DOT_CLASSES: Record<RecentEditStatusKind, string> = {
  deleted: "bg-neutral-400 dark:bg-neutral-500",
  merged: "bg-amber-500 dark:bg-amber-400",
  trimmed: "bg-[#0a4c95] dark:bg-blue-400",
  edited: "bg-neutral-300 dark:bg-neutral-600",
};

const STATUS_TEXT_CLASSES: Record<RecentEditStatusKind, string> = {
  deleted: "text-neutral-500 dark:text-neutral-400",
  merged: "text-amber-700 dark:text-amber-400",
  trimmed: "text-[#0a4c95] dark:text-blue-400",
  edited: "text-neutral-500 dark:text-neutral-400",
};

export function HomeRecentEditsList({
  items,
  isLoading,
  errorMessage,
}: HomeRecentEditsListProps) {
  const { messages } = useLocale();
  const hp = messages.homePage;

  const statusLabel = (kind: RecentEditStatusKind): string => {
    switch (kind) {
      case "deleted":
        return hp.recentEditStatusDeleted;
      case "merged":
        return hp.recentEditStatusMerged;
      case "trimmed":
        return hp.recentEditStatusTrimmed;
      default:
        return hp.recentEditStatusEdited;
    }
  };

  return (
    <section className="space-y-1.5">
      <h2 className="text-xs font-semibold text-neutral-500 dark:text-neutral-400">
        {hp.recentEditsHeading}
      </h2>

      {errorMessage ? (
        <p className="py-2 text-xs text-rose-600 dark:text-rose-400">{errorMessage}</p>
      ) : isLoading ? (
        <p className="py-2 text-xs text-neutral-500 dark:text-neutral-400">Loading...</p>
      ) : items.length === 0 ? (
        <p className="border-t border-neutral-200 py-2.5 text-xs text-neutral-500 dark:border-neutral-800 dark:text-neutral-400">
          {hp.recentEditsEmpty}
        </p>
      ) : (
        <ul className="divide-y divide-neutral-200/80 border-y border-neutral-200 dark:divide-neutral-800/80 dark:border-neutral-800">
          {items.map((item) => {
            const status = resolveRecentEditStatus(item);
            const timeText = formatRelativeEditTime(item.updated_at, hp);
            const href = `/datasets/${encodeURIComponent(item.dataset_id)}?episode=${encodeURIComponent(item.episode_id)}`;
            const episodeLabel = `#${String(item.episode_index).padStart(2, "0")}`;

            return (
              <li key={item.episode_id}>
                <Link
                  to={href}
                  className="group flex h-9 items-center justify-between gap-3 px-1.5 text-xs transition-colors hover:bg-neutral-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#0a4c95]/30 dark:hover:bg-neutral-900/70 dark:focus-visible:ring-blue-500/30"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <UserAvatar
                      displayName={item.updated_by_user.display_name}
                      username={item.updated_by_user.username}
                      avatarUrl={item.updated_by_user.avatar_url}
                      size="xs"
                      className="h-4 w-4 shrink-0 text-[9px]"
                    />
                    <span className="max-w-[120px] shrink-0 truncate font-medium text-neutral-800 dark:text-neutral-200">
                      {item.updated_by_user.display_name}
                    </span>
                    <span className="truncate text-neutral-600 group-hover:text-[#0a4c95] dark:text-neutral-400 dark:group-hover:text-blue-400">
                      {item.dataset_name}
                    </span>
                    <span className="shrink-0 font-medium tabular-nums text-neutral-700 dark:text-neutral-300">
                      {episodeLabel}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-3">
                    <span
                      className={`hidden items-center gap-1 font-medium sm:inline-flex ${STATUS_TEXT_CLASSES[status]}`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${STATUS_DOT_CLASSES[status]}`}
                        aria-hidden="true"
                      />
                      <span>{statusLabel(status)}</span>
                    </span>
                    <span className="w-16 text-right tabular-nums text-neutral-500 dark:text-neutral-400">
                      {timeText}
                    </span>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
