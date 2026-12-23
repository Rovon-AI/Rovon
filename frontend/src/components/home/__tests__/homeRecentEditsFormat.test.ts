import { describe, expect, it } from "vitest";
import {
  formatRelativeEditTime,
  resolveRecentEditStatus,
} from "@/components/home/homeRecentEditsFormat";
import type { RecentEpisodeEditItem } from "@/types/rovon";

const BASE_ITEM: RecentEpisodeEditItem = {
  episode_id: "ep-1",
  dataset_id: "ds-1",
  dataset_name: "so101_pick",
  episode_index: 2,
  is_trimmed: false,
  is_merged: false,
  is_deleted: false,
  updated_at: "2026-12-23T12:00:00.000Z",
  updated_by_user: {
    user_id: "u-1",
    username: "alice01",
    display_name: "Alice",
    avatar_url: null,
  },
};

const LABELS = {
  recentEditJustNow: "just now",
  recentEditMinutesAgo: "{count}m ago",
  recentEditHoursAgo: "{count}h ago",
  recentEditDaysAgo: "{count}d ago",
};

describe("homeRecentEditsFormat", () => {
  it("prioritizes status as deleted > merged > trimmed > edited", () => {
    expect(resolveRecentEditStatus(BASE_ITEM)).toBe("edited");
    expect(resolveRecentEditStatus({ ...BASE_ITEM, is_trimmed: true })).toBe("trimmed");
    expect(resolveRecentEditStatus({ ...BASE_ITEM, is_trimmed: true, is_merged: true })).toBe(
      "merged",
    );
    expect(
      resolveRecentEditStatus({ ...BASE_ITEM, is_trimmed: true, is_merged: true, is_deleted: true }),
    ).toBe("deleted");
  });

  it("formats relative timestamps cleanly across ranges", () => {
    const base = Date.parse("2026-12-23T12:00:00.000Z");
    expect(formatRelativeEditTime("2026-12-23T11:59:30.000Z", LABELS, base)).toBe("just now");
    expect(formatRelativeEditTime("2026-12-23T11:55:00.000Z", LABELS, base)).toBe("5m ago");
    expect(formatRelativeEditTime("2026-12-23T09:00:00.000Z", LABELS, base)).toBe("3h ago");
    expect(formatRelativeEditTime("2026-12-20T12:00:00.000Z", LABELS, base)).toBe("3d ago");
    expect(formatRelativeEditTime("2026-10-05T12:00:00.000Z", LABELS, base)).toBe("10/05");
    expect(formatRelativeEditTime("invalid-date", LABELS, base)).toBe("");
  });
});
