import type { CacheClearTarget, StorageSummaryResponse } from "@/types/rovon";

const BYTES_PER_KB = 1024;
const BYTES_PER_MB = BYTES_PER_KB * 1024;
const BYTES_PER_GB = BYTES_PER_MB * 1024;
const BYTES_PER_TB = BYTES_PER_GB * 1024;

export interface ClearTargetPreview {
  bytes: number;
  files: number;
  teamCount: number;
  teamName: string | null;
}

/** Format a non-negative byte count using binary (1024) SI-style unit labels. */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < BYTES_PER_KB) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < BYTES_PER_MB) {
    return `${(bytes / BYTES_PER_KB).toFixed(1)} KB`;
  }
  if (bytes < BYTES_PER_GB) {
    return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
  }
  if (bytes < BYTES_PER_TB) {
    return `${(bytes / BYTES_PER_GB).toFixed(2)} GB`;
  }
  return `${(bytes / BYTES_PER_TB).toFixed(2)} TB`;
}

/** Compute volume utilization percentage clamped to [0, 100] with 1-decimal precision. */
export function computeVolumeUsagePercent(usedBytes: number, totalBytes: number): number {
  if (!Number.isFinite(usedBytes) || !Number.isFinite(totalBytes) || totalBytes <= 0 || usedBytes <= 0) {
    return 0;
  }
  const pct = Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100));
  return Math.round(pct * 10) / 10;
}

/** Resolve the byte size, file count, and team scope affected by a cache-clear action. */
export function getClearTargetPreview(
  summary: StorageSummaryResponse,
  target: CacheClearTarget,
  teamId: string | null,
): ClearTargetPreview {
  if (teamId !== null) {
    const team = summary.teams.find((item) => item.team_id === teamId) ?? null;
    if (!team || !team.can_clear_cache) {
      return {
        bytes: 0,
        files: 0,
        teamCount: 0,
        teamName: team?.team_name ?? null,
      };
    }
    if (target === "objects") {
      return {
        bytes: 0,
        files: 0,
        teamCount: 0,
        teamName: team.team_name,
      };
    }
    if (target === "sprites") {
      return {
        bytes: team.sprite_cache_bytes,
        files: team.sprite_cache_files,
        teamCount: 1,
        teamName: team.team_name,
      };
    }
    if (target === "telemetry") {
      return {
        bytes: team.telemetry_cache_bytes,
        files: team.telemetry_cache_files,
        teamCount: 1,
        teamName: team.team_name,
      };
    }
    return {
      bytes: team.total_cache_bytes,
      files: team.sprite_cache_files + team.telemetry_cache_files,
      teamCount: 1,
      teamName: team.team_name,
    };
  }

  if (target === "objects") {
    return {
      bytes: summary.object_cache_bytes ?? 0,
      files: summary.object_cache_files ?? 0,
      teamCount: 0,
      teamName: null,
    };
  }
  if (target === "sprites") {
    return {
      bytes: summary.clearable_sprite_cache_bytes,
      files: summary.clearable_sprite_cache_files,
      teamCount: summary.clearable_team_count,
      teamName: null,
    };
  }
  if (target === "telemetry") {
    return {
      bytes: summary.clearable_telemetry_cache_bytes,
      files: summary.clearable_telemetry_cache_files,
      teamCount: summary.clearable_team_count,
      teamName: null,
    };
  }
  return {
    bytes: summary.clearable_total_cache_bytes,
    files: summary.clearable_sprite_cache_files + summary.clearable_telemetry_cache_files,
    teamCount: summary.clearable_team_count,
    teamName: null,
  };
}
