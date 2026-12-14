import type {
  AssignableTeamRole,
  DeleteTeamResponse,
  OverridablePermissionKey,
  TeamDetailResponse,
  TeamMemberSummary,
  TeamSummary,
} from "@/types/rovon";
import { jsonRequestInit, requestJson } from "./client";

export async function fetchTeams(signal?: AbortSignal): Promise<TeamSummary[]> {
  return requestJson<TeamSummary[]>("/api/teams", { signal });
}

export async function createTeam(name: string): Promise<TeamSummary> {
  return requestJson<TeamSummary>("/api/teams", jsonRequestInit("POST", { name }));
}

export async function fetchTeamDetail(
  teamId: string,
  signal?: AbortSignal,
): Promise<TeamDetailResponse> {
  return requestJson<TeamDetailResponse>(
    `/api/teams/${encodeURIComponent(teamId)}`,
    { signal },
  );
}

export async function updateTeam(teamId: string, name: string): Promise<TeamSummary> {
  return requestJson<TeamSummary>(
    `/api/teams/${encodeURIComponent(teamId)}`,
    jsonRequestInit("PATCH", { name }),
  );
}

export async function updateTeamSettings(
  teamId: string,
  payload: { episode_auto_lock: boolean },
): Promise<TeamSummary> {
  return requestJson<TeamSummary>(
    `/api/teams/${encodeURIComponent(teamId)}/settings`,
    jsonRequestInit("PATCH", payload),
  );
}

export async function deleteTeam(teamId: string): Promise<DeleteTeamResponse> {
  return requestJson<DeleteTeamResponse>(
    `/api/teams/${encodeURIComponent(teamId)}`,
    { method: "DELETE" },
  );
}

export async function addTeamMember(
  teamId: string,
  payload: {
    username: string;
    role: AssignableTeamRole;
    custom_permissions?: Partial<Record<OverridablePermissionKey, boolean>> | null;
  },
): Promise<TeamMemberSummary> {
  return requestJson<TeamMemberSummary>(
    `/api/teams/${encodeURIComponent(teamId)}/members`,
    jsonRequestInit("POST", payload),
  );
}

export async function updateTeamMember(
  teamId: string,
  userId: string,
  payload: {
    role: AssignableTeamRole;
    custom_permissions?: Partial<Record<OverridablePermissionKey, boolean>> | null;
  },
): Promise<TeamMemberSummary> {
  return requestJson<TeamMemberSummary>(
    `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
    jsonRequestInit("PATCH", payload),
  );
}

export async function removeTeamMember(
  teamId: string,
  userId: string,
): Promise<{ ok: boolean; team_id: string; user_id: string }> {
  return requestJson<{ ok: boolean; team_id: string; user_id: string }>(
    `/api/teams/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

export async function transferTeamOwnership(
  teamId: string,
  targetUserId: string,
): Promise<TeamDetailResponse> {
  return requestJson<TeamDetailResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/transfer-ownership`,
    jsonRequestInit("POST", { target_user_id: targetUserId }),
  );
}
