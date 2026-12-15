import { describe, expect, it } from "vitest";
import {
  getEpisodeIdAfterBulkDeletion,
  getEpisodeIdAfterDeletion,
} from "../episodeDeleteNavigation";

const episodes = [
  { id: "one", is_deleted: false },
  { id: "two", is_deleted: true },
  { id: "three", is_deleted: false },
  { id: "four", is_deleted: false },
];

describe("getEpisodeIdAfterDeletion", () => {
  it("chooses the next active episode", () => {
    expect(getEpisodeIdAfterDeletion(episodes, "one")).toBe("three");
  });

  it("falls back to the nearest previous active episode at the end", () => {
    expect(getEpisodeIdAfterDeletion(episodes, "four")).toBe("three");
  });

  it("returns null when no active neighbor or target exists", () => {
    expect(getEpisodeIdAfterDeletion([{ id: "one", is_deleted: false }], "one")).toBeNull();
    expect(getEpisodeIdAfterDeletion(episodes, "missing")).toBeNull();
  });
});

describe("getEpisodeIdAfterBulkDeletion", () => {
  it("skips all bulk-deleted episodes and chooses the next active one", () => {
    expect(
      getEpisodeIdAfterBulkDeletion(episodes, "one", new Set(["one", "three"])),
    ).toBe("four");
  });

  it("falls back to the nearest previous non-deleted episode when trailing ones are deleted", () => {
    expect(
      getEpisodeIdAfterBulkDeletion(episodes, "three", new Set(["three", "four"])),
    ).toBe("one");
  });

  it("returns null when selected episode is not in deleted set or no active episodes remain", () => {
    expect(
      getEpisodeIdAfterBulkDeletion(episodes, "one", new Set(["three", "four"])),
    ).toBeNull();
    expect(
      getEpisodeIdAfterBulkDeletion(episodes, "one", new Set(["one", "three", "four"])),
    ).toBeNull();
  });
});
