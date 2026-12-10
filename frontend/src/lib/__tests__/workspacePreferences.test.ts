import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getClientTutorialSnapshot,
  getRecentDatasetIdsForTeam,
  recordRecentDataset,
  setHomeTutorialDismissed,
} from "@/lib/workspacePreferences";
import { installMockWindowStorage, type MockWindowStorageHandle } from "@/test/mockWindowStorage";

describe("workspacePreferences", () => {
  let mockWin: MockWindowStorageHandle;

  beforeEach(() => {
    mockWin = installMockWindowStorage();
    setHomeTutorialDismissed(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockWin.restore();
  });

  it("tracks recent datasets in recency order without duplicates per team and user", () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 100;
      return now;
    });

    recordRecentDataset("user-a", "team-1", "ds-1");
    recordRecentDataset("user-a", "team-1", "ds-2");
    recordRecentDataset("user-a", "team-2", "ds-9");
    recordRecentDataset("user-b", "team-1", "ds-other-user");
    // Re-opening ds-1 moves it to the front without creating a duplicate.
    recordRecentDataset("user-a", "team-1", "ds-1");

    expect(getRecentDatasetIdsForTeam("user-a", "team-1")).toEqual(["ds-1", "ds-2"]);
    expect(getRecentDatasetIdsForTeam("user-a", "team-2")).toEqual(["ds-9"]);
    expect(getRecentDatasetIdsForTeam("user-b", "team-1")).toEqual(["ds-other-user"]);
  });

  it("caps recent dataset history at 12 entries per team while keeping other teams intact", () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => {
      now += 10;
      return now;
    });

    recordRecentDataset("user-a", "team-2", "ds-keep");
    for (let i = 1; i <= 15; i += 1) {
      recordRecentDataset("user-a", "team-1", `ds-${i}`);
    }

    const team1Recent = getRecentDatasetIdsForTeam("user-a", "team-1");
    expect(team1Recent).toHaveLength(12);
    expect(team1Recent[0]).toBe("ds-15");
    expect(team1Recent[11]).toBe("ds-4");
    expect(getRecentDatasetIdsForTeam("user-a", "team-2")).toEqual(["ds-keep"]);
  });

  it("handles malformed storage entries and empty identifiers safely", () => {
    mockWin.storage.setItem("ticklab.recent_datasets.v1.user-a", "{not-json");
    expect(getRecentDatasetIdsForTeam("user-a", "team-1")).toEqual([]);

    mockWin.storage.setItem(
      "ticklab.recent_datasets.v1.user-a",
      JSON.stringify([
        { datasetId: "valid", teamId: "team-1", openedAt: 200 },
        { datasetId: 123, teamId: "team-1", openedAt: 300 },
        null,
      ]),
    );
    expect(getRecentDatasetIdsForTeam("user-a", "team-1")).toEqual(["valid"]);
    expect(getRecentDatasetIdsForTeam("", "team-1")).toEqual([]);
    expect(getRecentDatasetIdsForTeam("user-a", "")).toEqual([]);
  });

  it("persists and toggles home tutorial dismissal state", () => {
    expect(getClientTutorialSnapshot()).toBe(false);

    setHomeTutorialDismissed(true);
    expect(getClientTutorialSnapshot()).toBe(true);
    expect(mockWin.storage.getItem("ticklab.home.tutorial_dismissed.v1")).toBe("1");

    setHomeTutorialDismissed(false);
    expect(getClientTutorialSnapshot()).toBe(false);
    expect(mockWin.storage.getItem("ticklab.home.tutorial_dismissed.v1")).toBe("0");
  });
});
