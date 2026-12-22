import { describe, expect, it } from "vitest";
import { buildHfDatasetUrl, isValidHfRepoId, normalizeHfRepoId } from "../huggingface";

describe("huggingface helpers", () => {
  it("normalizes owner/repo and full Hugging Face dataset URLs", () => {
    expect(normalizeHfRepoId("lerobot/aloha_sim")).toBe("lerobot/aloha_sim");
    expect(
      normalizeHfRepoId("https://huggingface.co/datasets/lerobot/aloha_sim/tree/v3.0"),
    ).toBe("lerobot/aloha_sim");
    expect(
      normalizeHfRepoId("https://huggingface.co/datasets/org/my-ds.git?download=true"),
    ).toBe("org/my-ds");
    expect(normalizeHfRepoId("  /org/my-ds/  ")).toBe("org/my-ds");
  });

  it("validates safe owner/dataset repository IDs", () => {
    expect(isValidHfRepoId("org/dataset_v3")).toBe(true);
    expect(isValidHfRepoId("org.1/my-ds")).toBe(true);
    expect(isValidHfRepoId("")).toBe(false);
    expect(isValidHfRepoId("only-one")).toBe(false);
    expect(isValidHfRepoId("../org/ds")).toBe(false);
    expect(isValidHfRepoId("org/a/b")).toBe(false);
    expect(isValidHfRepoId("https://huggingface.co/datasets/org/ds")).toBe(false);
  });

  it("builds safe Hugging Face dataset URLs with optional revision", () => {
    expect(buildHfDatasetUrl("lerobot/pusht")).toBe(
      "https://huggingface.co/datasets/lerobot/pusht",
    );
    expect(buildHfDatasetUrl("lerobot/pusht", "v3.0")).toBe(
      "https://huggingface.co/datasets/lerobot/pusht/tree/v3.0",
    );
    expect(buildHfDatasetUrl("bad")).toBe("https://huggingface.co/datasets");
  });
});
