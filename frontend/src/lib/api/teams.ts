import type {
  AcceptInviteResponse,
  AssignableTeamRole,
  CreateTeamBanPayload,
  CreateTeamInvitePayload,
  CreateTeamInviteResponse,
  DeleteTeamResponse,
  InviteLinkResponse,
  InvitePreviewResponse,
  OverridablePermissionKey,
  RemoveTeamBanResponse,
  RevokeTeamInviteResponse,
  TeamActivityQueryParams,
  TeamActivityResponse,
  TeamBanSummary,
  TeamDetailResponse,
  TeamInviteSummary,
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

export async function updateTeam(
  teamId: string,
  payload: string | { name?: string; allow_invite_links?: boolean },
): Promise<TeamSummary> {
  const body = typeof payload === "string" ? { name: payload } : payload;
  return requestJson<TeamSummary>(
    `/api/teams/${encodeURIComponent(teamId)}`,
    jsonRequestInit("PATCH", body),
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

export async function fetchTeamInvites(
  teamId: string,
  includeInactive = true,
  signal?: AbortSignal,
): Promise<TeamInviteSummary[]> {
  const suffix = includeInactive ? "?include_inactive=true" : "?include_inactive=false";
  return requestJson<TeamInviteSummary[]>(
    `/api/teams/${encodeURIComponent(teamId)}/invites${suffix}`,
    { signal },
  );
}

export async function createTeamInvite(
  teamId: string,
  payload: CreateTeamInvitePayload,
): Promise<CreateTeamInviteResponse> {
  return requestJson<CreateTeamInviteResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/invites`,
    jsonRequestInit("POST", payload),
  );
}

export async function revealTeamInviteLink(
  teamId: string,
  inviteId: string,
): Promise<InviteLinkResponse> {
  return requestJson<InviteLinkResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/invites/${encodeURIComponent(inviteId)}/link`,
    { method: "POST" },
  );
}

export async function revokeTeamInvite(
  teamId: string,
  inviteId: string,
): Promise<RevokeTeamInviteResponse> {
  return requestJson<RevokeTeamInviteResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/invites/${encodeURIComponent(inviteId)}`,
    { method: "DELETE" },
  );
}

export async function previewInvite(
  token: string,
  signal?: AbortSignal,
): Promise<InvitePreviewResponse> {
  return requestJson<InvitePreviewResponse>(
    "/api/invites/preview",
    {
      ...jsonRequestInit("POST", { token }),
      signal,
    },
  );
}

export async function acceptInvite(token: string): Promise<AcceptInviteResponse> {
  return requestJson<AcceptInviteResponse>(
    "/api/invites/accept",
    jsonRequestInit("POST", { token }),
  );
}

export async function fetchTeamBans(
  teamId: string,
  signal?: AbortSignal,
): Promise<TeamBanSummary[]> {
  return requestJson<TeamBanSummary[]>(
    `/api/teams/${encodeURIComponent(teamId)}/bans`,
    { signal },
  );
}

export async function banTeamUser(
  teamId: string,
  payload: CreateTeamBanPayload,
): Promise<TeamBanSummary> {
  return requestJson<TeamBanSummary>(
    `/api/teams/${encodeURIComponent(teamId)}/bans`,
    jsonRequestInit("POST", payload),
  );
}

export async function unbanTeamUser(
  teamId: string,
  userId: string,
): Promise<RemoveTeamBanResponse> {
  return requestJson<RemoveTeamBanResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/bans/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}
