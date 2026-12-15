import type { EpisodeDetail, PresenceParticipant } from "@/types/rovon";

export const PRESENCE_DEBOUNCE_MS = 400;
export const PRESENCE_HEARTBEAT_INTERVAL_MS = 15_000;
export const PRESENCE_LEASE_TTL_S = 45;
export const IDLE_LOCK_TIMEOUT_MS = 150_000;
export const IDLE_LOCK_WARNING_MS = 30_000;

export function buildScopedActorId(
  userId: string,
  clientActorId: string | null | undefined,
): string | null {
  if (!userId || !clientActorId) {
    return null;
  }
  return `${userId}:${clientActorId}`;
}

export function isOwnScopedActor(
  participantActorId: string,
  userId: string,
  clientActorId: string | null | undefined,
): boolean {
  const scoped = buildScopedActorId(userId, clientActorId);
  return Boolean(scoped && participantActorId === scoped);
}

export function filterVisibleParticipants(
  participants: readonly PresenceParticipant[],
  showViewers: boolean,
  selfScopedActorId?: string | null,
): PresenceParticipant[] {
  if (showViewers) {
    return [...participants];
  }
  return participants.filter(
    (participant) =>
      participant.can_edit ||
      (selfScopedActorId !== undefined &&
        selfScopedActorId !== null &&
        participant.actor_id === selfScopedActorId),
  );
}

export function sortParticipants(
  participants: readonly PresenceParticipant[],
): PresenceParticipant[] {
  return [...participants].sort((a, b) => {
    const rankA = a.has_lock ? 0 : a.mode === "editing" ? 1 : 2;
    const rankB = b.has_lock ? 0 : b.mode === "editing" ? 1 : 2;
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    const idxA = a.episode_index ?? Number.MAX_SAFE_INTEGER;
    const idxB = b.episode_index ?? Number.MAX_SAFE_INTEGER;
    if (idxA !== idxB) {
      return idxA - idxB;
    }
    const nameCmp = a.display_name.localeCompare(b.display_name);
    if (nameCmp !== 0) {
      return nameCmp;
    }
    return a.actor_id.localeCompare(b.actor_id);
  });
}

export function groupParticipantsByEpisode(
  participants: readonly PresenceParticipant[],
  excludeActorId?: string | null,
): Map<string, PresenceParticipant[]> {
  const grouped = new Map<string, PresenceParticipant[]>();
  for (const participant of participants) {
    if (!participant.episode_id) {
      continue;
    }
    if (excludeActorId && participant.actor_id === excludeActorId) {
      continue;
    }
    const list = grouped.get(participant.episode_id);
    if (list) {
      list.push(participant);
    } else {
      grouped.set(participant.episode_id, [participant]);
    }
  }
  for (const [epId, list] of grouped.entries()) {
    grouped.set(epId, sortParticipants(list));
  }
  return grouped;
}

export function findEpisodeLockHolder(
  participants: readonly PresenceParticipant[],
  episodeId: string,
  excludeActorId?: string | null,
): PresenceParticipant | null {
  if (!episodeId) {
    return null;
  }
  return (
    participants.find(
      (participant) =>
        participant.has_lock &&
        participant.episode_id === episodeId &&
        (!excludeActorId || participant.actor_id !== excludeActorId),
    ) ?? null
  );
}

export type PendingConflictAction =
  | {
      kind: "trim";
      episodeId: string;
      episodeIndex: number | null;
      startFrame: number;
      endFrame: number;
    }
  | {
      kind: "reset_trim";
      episodeId: string;
      episodeIndex: number | null;
    }
  | {
      kind: "task";
      episodeId: string;
      episodeIndex: number | null;
      taskText: string;
    }
  | {
      kind: "split";
      episodeId: string;
      episodeIndex: number | null;
      splitAtFrame: number;
    }
  | {
      kind: "reorder_clips";
      episodeId: string;
      episodeIndex: number | null;
      clipIndices: number[];
    }
  | {
      kind: "unmerge";
      episodeId: string;
      episodeIndex: number | null;
      clipIndex: number;
    }
  | {
      kind: "delete";
      episodeId: string;
      episodeIndex: number | null;
    }
  | {
      kind: "restore";
      episodeId: string;
      episodeIndex: number | null;
    }
  | {
      kind: "merge";
      datasetId: string;
      episodeIds: string[];
    }
  | {
      kind: "bulk_delete";
      datasetId: string;
      episodeIds: string[];
    }
  | {
      kind: "undo";
      datasetId: string;
      actionLabel?: string | null;
    }
  | {
      kind: "redo";
      datasetId: string;
      actionLabel?: string | null;
    };

export interface ConflictDiffRow {
  field: "task" | "frames" | "status" | "clips" | "operation";
  localValue: string;
  serverValue: string;
}

export interface ConflictSummary {
  canOverwrite: boolean;
  isHistoryConflict: boolean;
  isEpisodeMissing: boolean;
  diffRows: ConflictDiffRow[];
}

export function buildConflictSummary(
  action: PendingConflictAction,
  serverEpisode: EpisodeDetail | null,
): ConflictSummary {
  if (action.kind === "undo" || action.kind === "redo") {
    return {
      canOverwrite: false,
      isHistoryConflict: true,
      isEpisodeMissing: false,
      diffRows: [
        {
          field: "operation",
          localValue: action.actionLabel || action.kind.toUpperCase(),
          serverValue: "Modified by another editor",
        },
      ],
    };
  }

  if (action.kind === "merge" || action.kind === "bulk_delete") {
    const isBulkDelete = action.kind === "bulk_delete";
    return {
      canOverwrite: false,
      isHistoryConflict: false,
      isEpisodeMissing: serverEpisode === null,
      diffRows: [
        {
          field: isBulkDelete ? "status" : "clips",
          localValue: isBulkDelete
            ? `Delete ${action.episodeIds.length} episodes`
            : `Merge ${action.episodeIds.length} episodes`,
          serverValue: serverEpisode
            ? isBulkDelete
              ? serverEpisode.is_deleted
                ? "Deleted"
                : "Active"
              : `${serverEpisode.clips.length} clips (${serverEpisode.length}f)`
            : "Target changed or removed",
        },
      ],
    };
  }

  if (serverEpisode === null) {
    return {
      canOverwrite: false,
      isHistoryConflict: false,
      isEpisodeMissing: true,
      diffRows: [
        {
          field: "status",
          localValue: action.kind,
          serverValue: "Removed or merged",
        },
      ],
    };
  }

  const diffRows: ConflictDiffRow[] = [];
  switch (action.kind) {
    case "task":
      diffRows.push({
        field: "task",
        localValue: action.taskText,
        serverValue: serverEpisode.task_summary,
      });
      break;
    case "trim":
      diffRows.push({
        field: "frames",
        localValue: `[${action.startFrame}..${action.endFrame}] (${action.endFrame - action.startFrame + 1}f)`,
        serverValue: `[0..${Math.max(0, serverEpisode.length - 1)}] (${serverEpisode.length}f)`,
      });
      break;
    case "reset_trim":
      diffRows.push({
        field: "frames",
        localValue: "Reset trim to full source",
        serverValue: `${serverEpisode.length}f (${serverEpisode.is_trimmed ? "trimmed" : "full"})`,
      });
      break;
    case "split":
      diffRows.push({
        field: "frames",
        localValue: `Split at #${action.splitAtFrame}`,
        serverValue: `${serverEpisode.length}f`,
      });
      break;
    case "reorder_clips":
      diffRows.push({
        field: "clips",
        localValue: `[${action.clipIndices.join(", ")}]`,
        serverValue: `${serverEpisode.clips.length} clips (${serverEpisode.length}f)`,
      });
      break;
    case "unmerge":
      diffRows.push({
        field: "clips",
        localValue: `Extract clip #${action.clipIndex + 1}`,
        serverValue: `${serverEpisode.clips.length} clips (${serverEpisode.length}f)`,
      });
      break;
    case "delete":
      diffRows.push({
        field: "status",
        localValue: "Deleted",
        serverValue: serverEpisode.is_deleted ? "Deleted" : `Active (${serverEpisode.length}f)`,
      });
      break;
    case "restore":
      diffRows.push({
        field: "status",
        localValue: "Active",
        serverValue: serverEpisode.is_deleted ? "Deleted" : `Active (${serverEpisode.length}f)`,
      });
      break;
  }

  return {
    canOverwrite: true,
    isHistoryConflict: false,
    isEpisodeMissing: false,
    diffRows,
  };
}
