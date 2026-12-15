import type {
  DatasetPresenceResponse,
  PresenceUpdateResponse,
  TeamPresenceResponse,
} from "@/types/rovon";
import {
  ACTOR_ID_HEADER,
  API_BASE_URL,
  getClientActorId,
  jsonRequestInit,
  requestJson,
} from "./client";

export async function fetchDatasetPresence(
  datasetId: string,
  signal?: AbortSignal,
): Promise<DatasetPresenceResponse> {
  return requestJson<DatasetPresenceResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/presence`,
    { signal },
  );
}

export async function upsertDatasetPresence(
  datasetId: string,
  payload: { episode_id: string | null; request_lock?: boolean },
  signal?: AbortSignal,
): Promise<PresenceUpdateResponse> {
  return requestJson<PresenceUpdateResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/presence`,
    {
      ...jsonRequestInit("PUT", {
        episode_id: payload.episode_id,
        request_lock: payload.request_lock ?? true,
      }),
      signal,
    },
  );
}

export async function leaveDatasetPresence(datasetId: string): Promise<{ ok: boolean; removed: boolean }> {
  return requestJson<{ ok: boolean; removed: boolean }>(
    `/api/datasets/${encodeURIComponent(datasetId)}/presence`,
    { method: "DELETE" },
  );
}

export function leaveDatasetPresenceBeacon(datasetId: string): void {
  if (typeof window === "undefined") {
    return;
  }
  const actorId = getClientActorId();
  const query = actorId ? `?actor_id=${encodeURIComponent(actorId)}` : "";
  const url = `${API_BASE_URL}/api/datasets/${encodeURIComponent(datasetId)}/presence/leave${query}`;
  const body = JSON.stringify(actorId ? { actor_id: actorId } : {});
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon(url, blob)) {
        return;
      }
    }
  } catch {
    // Fall back to keepalive fetch below.
  }
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (actorId) {
      headers[ACTOR_ID_HEADER] = actorId;
    }
    void fetch(url, {
      method: "POST",
      headers,
      body,
      credentials: "include",
      keepalive: true,
    });
  } catch {
    // Best-effort unload cleanup.
  }
}

export async function forceReleaseEpisodeLock(
  datasetId: string,
  episodeId: string,
  options?: { acquire?: boolean },
): Promise<DatasetPresenceResponse> {
  const acquire = options?.acquire ? "?acquire=true" : "";
  return requestJson<DatasetPresenceResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/${encodeURIComponent(episodeId)}/lock/force-release${acquire}`,
    { method: "POST" },
  );
}

export async function fetchTeamPresence(
  teamId: string,
  signal?: AbortSignal,
): Promise<TeamPresenceResponse> {
  return requestJson<TeamPresenceResponse>(
    `/api/teams/${encodeURIComponent(teamId)}/presence`,
    { signal },
  );
}
