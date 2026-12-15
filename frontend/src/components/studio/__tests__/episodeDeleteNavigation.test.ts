import { describe, expect, it } from "vitest";
import { getEpisodeIdAfterDeletion } from "../episodeDeleteNavigation";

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
