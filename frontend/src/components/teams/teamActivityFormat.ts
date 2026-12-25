import { formatMessage } from "@/lib/i18n";
import type { AppMessages } from "@/lib/locales/types";
import type {
  DatasetDeletedAuditDetails,
  DatasetMovedAuditDetails,
  TeamAuditLogEntry,
} from "@/types/rovon";

function padTwo(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatAuditTimestamp(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return isoString;
  }
  const year = date.getFullYear();
  const month = padTwo(date.getMonth() + 1);
  const day = padTwo(date.getDate());
  const hours = padTwo(date.getHours());
  const minutes = padTwo(date.getMinutes());
  const seconds = padTwo(date.getSeconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

export function formatAuditActorName(
  entry: TeamAuditLogEntry,
  unknownActorLabel: string,
): string {
  const displayName = entry.actor.display_name?.trim();
  const username = entry.actor.username?.trim();
  if (displayName && username && displayName !== username) {
    return `${displayName} (@${username})`;
  }
  return displayName || username || unknownActorLabel;
}

export function formatAuditActionLabel(
  entry: TeamAuditLogEntry,
  messages: AppMessages["teamsPage"]["activity"],
): string {
  switch (entry.action) {
    case "dataset.moved":
      return messages.actionDatasetMoved;
    case "dataset.deleted":
      return messages.actionDatasetDeleted;
    case "member.added":
      return messages.actionMemberAdded;
    case "member.role_updated":
      return messages.actionMemberRoleUpdated;
    case "member.removed":
      return messages.actionMemberRemoved;
    case "member.banned":
      return messages.actionMemberBanned;
    case "member.unbanned":
      return messages.actionMemberUnbanned;
    case "invite.created":
      return messages.actionInviteCreated;
    case "invite.accepted":
      return messages.actionInviteAccepted;
    case "invite.revoked":
      return messages.actionInviteRevoked;
    case "team.renamed":
      return messages.actionTeamRenamed;
    case "team.settings_updated":
      return messages.actionTeamSettingsUpdated;
    default:
      return entry.action;
  }
}

export function formatAuditDetails(
  entry: TeamAuditLogEntry,
  currentTeamId: string,
  messages: AppMessages["teamsPage"]["activity"],
): string {
  const rec = entry.details as Record<string, unknown>;
  if (entry.action === "dataset.moved") {
    const details = entry.details as Partial<DatasetMovedAuditDetails>;
    const sourceId = details.source_team_id ?? "";
    const sourceName = details.source_team_name ?? sourceId;
    const targetName = details.target_team_name ?? details.target_team_id ?? "";
    if (sourceId === currentTeamId) {
      return formatMessage(messages.detailMovedTo, { targetTeam: targetName });
    }
    return formatMessage(messages.detailMovedFrom, { sourceTeam: sourceName });
  }

  if (entry.action === "dataset.deleted") {
    const details = entry.details as Partial<DatasetDeletedAuditDetails>;
    const count = typeof details.total_episodes === "number" ? details.total_episodes : 0;
    return details.deleted_files
      ? formatMessage(messages.detailDeletedWithFiles, { count })
      : formatMessage(messages.detailDeletedDbOnly, { count });
  }

  if (entry.action === "member.added") {
    return formatMessage(messages.detailMemberAdded, {
      role: String(rec.role ?? ""),
    });
  }

  if (entry.action === "member.role_updated") {
    return formatMessage(messages.detailMemberRoleUpdated, {
      fromRole: String(rec.previous_role ?? ""),
      toRole: String(rec.new_role ?? ""),
    });
  }

  if (entry.action === "member.removed") {
    return rec.self_leave
      ? messages.detailMemberLeft
      : formatMessage(messages.detailMemberRemoved, {
          role: String(rec.role ?? ""),
        });
  }

  if (entry.action === "member.banned") {
    const reason = typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim() : "";
    return reason
      ? formatMessage(messages.detailMemberBannedReason, { reason })
      : messages.detailMemberBanned;
  }

  if (entry.action === "invite.created") {
    const maxUses =
      typeof rec.max_uses === "number" ? String(rec.max_uses) : messages.detailUnlimited;
    return formatMessage(messages.detailInviteCreated, {
      role: String(rec.role ?? ""),
      maxUses,
    });
  }

  if (entry.action === "invite.accepted") {
    return formatMessage(messages.detailInviteAccepted, {
      username: String(rec.joined_username ?? ""),
      role: String(rec.role ?? ""),
    });
  }

  if (entry.action === "invite.revoked") {
    return formatMessage(messages.detailInviteRevoked, {
      role: String(rec.role ?? ""),
      useCount: String(rec.use_count ?? 0),
    });
  }

  if (entry.action === "team.renamed") {
    return formatMessage(messages.detailTeamRenamed, {
      fromName: String(rec.previous_name ?? ""),
      toName: String(rec.new_name ?? ""),
    });
  }

  if (entry.action === "team.settings_updated" && rec.setting === "allow_invite_links") {
    return rec.new_value
      ? messages.detailInviteLinksEnabled
      : messages.detailInviteLinksDisabled;
  }

  return "";
}
