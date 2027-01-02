import { describe, expect, it } from "vitest";
import {
  computeVolumeUsagePercent,
  formatByteSize,
  getClearTargetPreview,
} from "@/lib/storageFormat";
import type { StorageSummaryResponse } from "@/types/rovon";

const SAMPLE_SUMMARY: StorageSummaryResponse = {
  datasets_volume: { total_bytes: 1000, used_bytes: 250, free_bytes: 750 },
  cache_volume: { total_bytes: 1000, used_bytes: 250, free_bytes: 750 },
  cache_on_same_volume: true,
  total_dataset_count: 4,
  managed_dataset_count: 3,
  linked_dataset_count: 1,
  managed_dataset_bytes: 1024 * 1024 * 120,
  sprite_cache_bytes: 5120,
  sprite_cache_files: 6,
  telemetry_cache_bytes: 3072,
  telemetry_cache_files: 4,
  total_cache_bytes: 8192,
  clearable_sprite_cache_bytes: 4096,
  clearable_sprite_cache_files: 4,
  clearable_telemetry_cache_bytes: 2048,
  clearable_telemetry_cache_files: 2,
  clearable_total_cache_bytes: 6144,
  clearable_team_count: 1,
  teams: [
    {
      team_id: "team-personal",
      team_name: "Personal",
      is_personal: true,
      my_role: "owner",
      can_clear_cache: true,
      dataset_count: 2,
      managed_dataset_count: 2,
      linked_dataset_count: 0,
      managed_dataset_bytes: 1024 * 1024 * 100,
      sprite_cache_bytes: 4096,
      sprite_cache_files: 4,
      telemetry_cache_bytes: 2048,
      telemetry_cache_files: 2,
      total_cache_bytes: 6144,
    },
    {
      team_id: "team-viewer",
      team_name: "Lab Viewer",
      is_personal: false,
      my_role: "viewer",
      can_clear_cache: false,
      dataset_count: 2,
      managed_dataset_count: 1,
      linked_dataset_count: 1,
      managed_dataset_bytes: 1024 * 1024 * 20,
      sprite_cache_bytes: 1024,
      sprite_cache_files: 2,
      telemetry_cache_bytes: 1024,
      telemetry_cache_files: 2,
      total_cache_bytes: 2048,
    },
  ],
  computed_at: "2026-12-14T00:00:00Z",
};

describe("storageFormat", () => {
  it("formats byte sizes across units and handles invalid inputs safely", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(-10)).toBe("0 B");
    expect(formatByteSize(Number.NaN)).toBe("0 B");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatByteSize(15 * 1024 * 1024)).toBe("15.0 MB");
    expect(formatByteSize(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
    expect(formatByteSize(1.25 * 1024 * 1024 * 1024 * 1024)).toBe("1.25 TB");
  });

  it("computes clamped volume usage percentage", () => {
    expect(computeVolumeUsagePercent(0, 0)).toBe(0);
    expect(computeVolumeUsagePercent(-5, 100)).toBe(0);
    expect(computeVolumeUsagePercent(255, 1000)).toBe(25.5);
    expect(computeVolumeUsagePercent(1500, 1000)).toBe(100);
  });

  it("computes clear target preview for bulk and per-team scopes", () => {
    expect(getClearTargetPreview(SAMPLE_SUMMARY, "all", null)).toEqual({
      bytes: 6144,
      files: 6,
      teamCount: 1,
      teamName: null,
    });
    expect(getClearTargetPreview(SAMPLE_SUMMARY, "sprites", null)).toEqual({
      bytes: 4096,
      files: 4,
      teamCount: 1,
      teamName: null,
    });
    expect(getClearTargetPreview(SAMPLE_SUMMARY, "telemetry", null)).toEqual({
      bytes: 2048,
      files: 2,
      teamCount: 1,
      teamName: null,
    });

    expect(getClearTargetPreview(SAMPLE_SUMMARY, "all", "team-personal")).toEqual({
      bytes: 6144,
      files: 6,
      teamCount: 1,
      teamName: "Personal",
    });
    expect(getClearTargetPreview(SAMPLE_SUMMARY, "sprites", "team-personal")).toEqual({
      bytes: 4096,
      files: 4,
      teamCount: 1,
      teamName: "Personal",
    });
    expect(getClearTargetPreview(SAMPLE_SUMMARY, "all", "team-viewer")).toEqual({
      bytes: 0,
      files: 0,
      teamCount: 0,
      teamName: "Lab Viewer",
    });
    expect(getClearTargetPreview(SAMPLE_SUMMARY, "all", "missing-team")).toEqual({
      bytes: 0,
      files: 0,
      teamCount: 0,
      teamName: null,
    });

    const s3Summary: StorageSummaryResponse = {
      ...SAMPLE_SUMMARY,
      storage_backend: "s3",
      object_cache_bytes: 99999,
      object_cache_files: 7,
      can_clear_object_cache: true,
    };
    expect(getClearTargetPreview(s3Summary, "objects", null)).toEqual({
      bytes: 99999,
      files: 7,
      teamCount: 0,
      teamName: null,
    });
    expect(getClearTargetPreview(s3Summary, "objects", "team-personal")).toEqual({
      bytes: 0,
      files: 0,
      teamCount: 0,
      teamName: "Personal",
    });
  });
});
