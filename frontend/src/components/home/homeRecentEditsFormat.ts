import type { AppMessages } from "@/lib/locales/types";
import type { RecentEpisodeEditItem } from "@/types/rovon";

export type RecentEditStatusKind = "deleted" | "merged" | "trimmed" | "edited";

export function resolveRecentEditStatus(item: RecentEpisodeEditItem): RecentEditStatusKind {
  if (item.is_deleted) return "deleted";
  if (item.is_merged) return "merged";
  if (item.is_trimmed) return "trimmed";
  return "edited";
}

export function formatRelativeEditTime(
  iso: string,
  labels: Pick<
    AppMessages["homePage"],
    "recentEditJustNow" | "recentEditMinutesAgo" | "recentEditHoursAgo" | "recentEditDaysAgo"
  >,
  nowMs: number = Date.now(),
): string {
  const targetMs = Date.parse(iso);
  if (Number.isNaN(targetMs)) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - targetMs) / 1000));
  if (diffSec < 60) {
    return labels.recentEditJustNow;
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return labels.recentEditMinutesAgo.replace("{count}", String(diffMin));
  }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) {
    return labels.recentEditHoursAgo.replace("{count}", String(diffHours));
  }
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) {
    return labels.recentEditDaysAgo.replace("{count}", String(diffDays));
  }
  const date = new Date(targetMs);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}/${day}`;
}
