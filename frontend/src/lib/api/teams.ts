import type {
  AssignableTeamRole,
  DeleteTeamResponse,
  OverridablePermissionKey,
  TeamActivityQueryParams,
  TeamActivityResponse,
  TeamDetailResponse,
  TeamMemberSummary,
  TeamRecentEditsResponse,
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

export async function fetchTeamActivity(
  teamId: string,
  params?: TeamActivityQueryParams,
  signal?: AbortSignal,
): Promise<TeamActivityResponse> {
  const search = new URLSearchParams();
  if (params?.category) {
    search.set("category", params.category);
  }
  const trimmedQuery = params?.q?.trim();
  if (trimmedQuery) {
    search.set("q", trimmedQuery);
  }
  if (params?.offset !== undefined) {
    search.set("offset", String(Math.max(0, params.offset)));
  }
  if (params?.limit !== undefined) {
    search.set("limit", String(Math.max(1, params.limit)));
  }
  if (params?.cursor) {
    search.set("cursor", params.cursor);
  }
  const suffix = search.toString();
  return requestJson<TeamActivityResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/activity${suffix ? `?${suffix}` : ""}`,
    { signal },
  );
}

export async function fetchTeamRecentEdits(
  teamId: string,
  limit = 5,
  signal?: AbortSignal,
): Promise<TeamRecentEditsResponse> {
  const safeLimit = Math.max(1, Math.min(20, Math.round(limit)));
  return requestJson<TeamRecentEditsResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/recent-edits?limit=${safeLimit}`,
    { signal },
  );
}
