import type {
  AssignableTeamRole,
  AuthUser,
  CacheClearTarget,
  ClearPreviewCacheResponse,
  OverridablePermissionKey,
  PresenceParticipant,
  TeamDetailResponse,
  TeamMemberSummary,
  TeamPresenceResponse,
  TeamSummary,
} from "@/types/rovon";
import { fulfillJson, resolvePermissions, type RouteContext, type TeamRecord } from "./types";

export async function handleTeamAndStorageRoutes(
  ctx: RouteContext,
  user: AuthUser,
): Promise<boolean> {
  const { route, request, pathname, method, state } = ctx;

  if (pathname === "/api/teams" && method === "GET") {
    const list = state.teams
      .map((team) => state.toTeamSummary(team, user.id))
      .filter((item): item is TeamSummary => item !== null);
    await fulfillJson(route, list);
    return true;
  }

  const teamSettingsMatch = /^\/api\/teams\/([^/]+)\/settings$/.exec(pathname);
  if (teamSettingsMatch && method === "PATCH") {
    const teamId = decodeURIComponent(teamSettingsMatch[1]);
    const record = state.teams.find((t) => t.id === teamId);
    const summary = record ? state.toTeamSummary(record, user.id) : null;
    if (!record || !summary) {
      await fulfillJson(route, { detail: "Team not found." }, 404);
      return true;
    }
    if (!summary.my_permissions.can_manage_members) {
      await fulfillJson(route, { detail: "Insufficient permissions." }, 403);
      return true;
    }
    if (record.is_personal) {
      await fulfillJson(
        route,
        { detail: "Auto episode lock is not available for Personal teams." },
        400,
      );
      return true;
    }
    const body = request.postDataJSON() as { episode_auto_lock: boolean };
    record.episode_auto_lock = Boolean(body.episode_auto_lock);
    if (!record.episode_auto_lock) {
      const teamDsIds = new Set(state.datasets.filter((d) => d.team_id === teamId).map((d) => d.id));
      state.presenceRoster = state.presenceRoster.map((p) =>
        teamDsIds.has(p.dataset_id)
          ? { ...p, has_lock: false, mode: p.can_edit && p.episode_id ? "editing" : "viewing" }
          : p,
      );
    }
    await fulfillJson(route, state.toTeamSummary(record, user.id));
    return true;
  }

  const teamPresenceMatch = /^\/api\/teams\/([^/]+)\/presence$/.exec(pathname);
  if (teamPresenceMatch && method === "GET") {
    const teamId = decodeURIComponent(teamPresenceMatch[1]);
    const record = state.teams.find((t) => t.id === teamId);
    if (!record) {
      await fulfillJson(route, { detail: "Team not found." }, 404);
      return true;
    }
    const teamDsIds = new Set(state.datasets.filter((d) => d.team_id === teamId).map((d) => d.id));
    const byDs = new Map<string, PresenceParticipant[]>();
    for (const p of state.presenceRoster) {
      if (!teamDsIds.has(p.dataset_id)) continue;
      const arr = byDs.get(p.dataset_id);
      if (arr) arr.push(p);
      else byDs.set(p.dataset_id, [p]);
    }
    const payload: TeamPresenceResponse = {
      team_id: teamId,
      datasets: Array.from(byDs.entries()).map(([dataset_id, participants]) => ({
        dataset_id,
        participants,
      })),
    };
    await fulfillJson(route, payload);
    return true;
  }

  const teamDetailMatch = /^\/api\/teams\/([^/]+)$/.exec(pathname);
  if (teamDetailMatch && method === "GET") {
    const teamId = decodeURIComponent(teamDetailMatch[1]);
    const record = state.teams.find((t) => t.id === teamId);
    const summary = record ? state.toTeamSummary(record, user.id) : null;
    if (!record || !summary) {
      await fulfillJson(route, { detail: "Team not found." }, 404);
      return true;
    }
    const payload: TeamDetailResponse = {
      team: summary,
      members: record.members.map(state.syncMemberProfile),
    };
    await fulfillJson(route, payload);
    return true;
  }
  if (teamDetailMatch && method === "DELETE") {
    const teamId = decodeURIComponent(teamDetailMatch[1]);
    const idx = state.teams.findIndex((t) => t.id === teamId);
    if (idx < 0) {
      await fulfillJson(route, { detail: "Team not found." }, 404);
      return true;
    }
    const record = state.teams[idx];
    if (record.is_personal || record.is_default) {
      await fulfillJson(route, { detail: "System teams cannot be deleted." }, 400);
      return true;
    }
    state.teams.splice(idx, 1);
    await fulfillJson(route, { ok: true, deleted_team_id: teamId, team_name: record.name });
    return true;
  }

  const addMemberMatch = /^\/api\/teams\/([^/]+)\/members$/.exec(pathname);
  if (addMemberMatch && method === "POST") {
    const teamId = decodeURIComponent(addMemberMatch[1]);
    const record = state.teams.find((t) => t.id === teamId);
    if (!record) {
      await fulfillJson(route, { detail: "Team not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as {
      username: string;
      role: AssignableTeamRole;
      custom_permissions?: Partial<Record<OverridablePermissionKey, boolean>> | null;
    };
    const targetUser = state.users.find((u) => u.username === body.username);
    if (!targetUser) {
      await fulfillJson(route, { detail: "User not found." }, 404);
      return true;
    }
    const member = state.makeMember(targetUser, body.role, body.custom_permissions ?? {});
    record.members = [...record.members.filter((m) => m.user_id !== targetUser.id), member];
    await fulfillJson(route, member, 201);
    return true;
  }

  const memberItemMatch = /^\/api\/teams\/([^/]+)\/members\/([^/]+)$/.exec(pathname);
  if (memberItemMatch && method === "PATCH") {
    const teamId = decodeURIComponent(memberItemMatch[1]);
    const targetUserId = decodeURIComponent(memberItemMatch[2]);
    const record = state.teams.find((t) => t.id === teamId);
    const existing = record?.members.find((m) => m.user_id === targetUserId);
    if (!record || !existing) {
      await fulfillJson(route, { detail: "Member not found." }, 404);
      return true;
    }
    const body = request.postDataJSON() as {
      role: AssignableTeamRole;
      custom_permissions?: Partial<Record<OverridablePermissionKey, boolean>> | null;
    };
    const updated: TeamMemberSummary = {
      ...existing,
      role: body.role,
      custom_permissions: { ...(body.custom_permissions ?? {}) },
      effective_permissions: resolvePermissions(body.role, body.custom_permissions),
    };
    record.members = record.members.map((m) => (m.user_id === targetUserId ? updated : m));
    await fulfillJson(route, updated);
    return true;
  }

  if (pathname === "/api/storage/summary" && method === "GET") {
    await fulfillJson(route, state.buildStorageSummary(user));
    return true;
  }

  if (pathname === "/api/storage/cache/clear" && method === "POST") {
    const body = (request.postDataJSON() ?? {}) as {
      target?: CacheClearTarget;
      team_id?: string | null;
    };
    const target: CacheClearTarget = body.target ?? "all";
    const requestedTeamId = body.team_id?.trim() || null;

    const userTeams = state.teams.filter((t) => t.members.some((m) => m.user_id === user.id));
    let targetTeams: TeamRecord[];
    if (requestedTeamId) {
      const found = userTeams.find((t) => t.id === requestedTeamId);
      if (!found) {
        await fulfillJson(route, { detail: `Team '${requestedTeamId}' not found` }, 404);
        return true;
      }
      const member = found.members.find((m) => m.user_id === user.id)!;
      if (!member.effective_permissions.can_edit) {
        await fulfillJson(
          route,
          { detail: "Edit permission is required to clear preview cache for this team." },
          403,
        );
        return true;
      }
      targetTeams = [found];
    } else {
      targetTeams = userTeams.filter(
        (t) => t.members.find((m) => m.user_id === user.id)!.effective_permissions.can_edit,
      );
      if (targetTeams.length === 0) {
        await fulfillJson(
          route,
          { detail: "Edit permission on at least one team is required to clear preview cache." },
          403,
        );
        return true;
      }
    }

    let spriteDeletedBytes = 0;
    let spriteDeletedFiles = 0;
    let telemetryDeletedBytes = 0;
    let telemetryDeletedFiles = 0;

    for (const t of targetTeams) {
      const stats = state.teamStorageCounters.get(t.id);
      if (!stats) continue;
      if (target === "all" || target === "sprites") {
        spriteDeletedBytes += stats.spriteBytes;
        spriteDeletedFiles += stats.spriteFiles;
        stats.spriteBytes = 0;
        stats.spriteFiles = 0;
      }
      if (target === "all" || target === "telemetry") {
        telemetryDeletedBytes += stats.telemetryBytes;
        telemetryDeletedFiles += stats.telemetryFiles;
        stats.telemetryBytes = 0;
        stats.telemetryFiles = 0;
      }
    }

    const resp: ClearPreviewCacheResponse = {
      target,
      team_id: requestedTeamId,
      cleared_team_count: targetTeams.length,
      deleted_bytes: spriteDeletedBytes + telemetryDeletedBytes,
      deleted_files: spriteDeletedFiles + telemetryDeletedFiles,
      sprite_deleted_bytes: spriteDeletedBytes,
      sprite_deleted_files: spriteDeletedFiles,
      telemetry_deleted_bytes: telemetryDeletedBytes,
      telemetry_deleted_files: telemetryDeletedFiles,
      summary: state.buildStorageSummary(user),
    };
    await fulfillJson(route, resp);
    return true;
  }

  return false;
}
