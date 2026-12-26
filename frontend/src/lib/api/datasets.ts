import type {
  DatasetSummary,
  DeleteDatasetResponse,
  EditHistoryState,
  EpisodeDetail,
  EpisodeSummary,
  EpisodeTelemetryResponse,
  PaginatedDatasetEpisodesResponse,
  ParquetPreviewResponse,
  ResolvedDatasetEpisodesResponse,
  ScanResult,
  WorkspaceBootstrapResponse,
} from "@/types/rovon";
import { API_BASE_URL, getClientActorId, jsonRequestInit, requestJson } from "./client";

export async function fetchDatasets(
  teamId?: string,
  signal?: AbortSignal,
): Promise<DatasetSummary[]> {
  const query = teamId ? `?team_id=${encodeURIComponent(teamId)}` : "";
  return requestJson<DatasetSummary[]>(`/api/datasets${query}`, { signal });
}

export async function triggerScan(teamId?: string): Promise<ScanResult> {
  const query = teamId ? `?team_id=${encodeURIComponent(teamId)}` : "";
  return requestJson<ScanResult>(`/api/scan${query}`, { method: "POST" });
}

export async function moveDatasetToTeam(
  datasetId: string,
  targetTeamId: string,
): Promise<DatasetSummary> {
  return requestJson<DatasetSummary>(
    `/api/datasets/${encodeURIComponent(datasetId)}/move`,
    jsonRequestInit("POST", { target_team_id: targetTeamId }),
  );
}

export async function deleteDataset(
  datasetId: string,
  deleteFiles: boolean = true,
): Promise<DeleteDatasetResponse> {
  return requestJson<DeleteDatasetResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}?delete_files=${String(deleteFiles)}`,
    { method: "DELETE" },
  );
}

export async function fetchEpisodes(
  datasetId: string,
  query?: string,
  signal?: AbortSignal,
): Promise<EpisodeSummary[]> {
  const params = new URLSearchParams();
  if (query && query.trim().length > 0) {
    params.set("q", query.trim());
  }
  const suffix = params.toString();
  const path = `/api/datasets/${encodeURIComponent(datasetId)}/episodes${suffix ? `?${suffix}` : ""}`;
  return requestJson<EpisodeSummary[]>(path, { signal });
}

export async function fetchEpisodeDetail(
  episodeId: string,
  signal?: AbortSignal,
  options?: { includePreview?: boolean },
): Promise<EpisodeDetail> {
  const query = options?.includePreview === false ? "?include_preview=false" : "";
  return requestJson<EpisodeDetail>(
    `/api/episodes/${encodeURIComponent(episodeId)}${query}`,
    { signal },
  );
}

export async function fetchPaginatedDatasetEpisodes(
  datasetId: string,
  options?: {
    offset?: number;
    limit?: number;
    query?: string;
    includeDeleted?: boolean;
    includeFirstPlayback?: boolean;
    afterSortKey?: string;
    signal?: AbortSignal;
  },
): Promise<PaginatedDatasetEpisodesResponse> {
  const params = new URLSearchParams();
  if (options?.offset !== undefined) {
    params.set("offset", String(Math.max(0, options.offset)));
  }
  if (options?.limit !== undefined) {
    params.set("limit", String(Math.max(1, options.limit)));
  }
  if (options?.query && options.query.trim().length > 0) {
    params.set("q", options.query.trim());
  }
  if (options?.includeDeleted !== undefined) {
    params.set("include_deleted", String(options.includeDeleted));
  }
  if (options?.includeFirstPlayback !== undefined) {
    params.set("include_first_playback", String(options.includeFirstPlayback));
  }
  if (options?.afterSortKey) {
    params.set("after_sort_key", options.afterSortKey);
  }
  const suffix = params.toString();
  return requestJson<PaginatedDatasetEpisodesResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/page${suffix ? `?${suffix}` : ""}`,
    { signal: options?.signal },
  );
}

export async function fetchWorkspaceBootstrap(options?: {
  datasetId?: string;
  teamId?: string;
  limit?: number;
  includeDeleted?: boolean;
  signal?: AbortSignal;
}): Promise<WorkspaceBootstrapResponse> {
  const params = new URLSearchParams();
  if (options?.datasetId) {
    params.set("dataset_id", options.datasetId);
  }
  if (options?.teamId) {
    params.set("team_id", options.teamId);
  }
  if (options?.limit !== undefined) {
    params.set("limit", String(Math.max(1, options.limit)));
  }
  if (options?.includeDeleted !== undefined) {
    params.set("include_deleted", String(options.includeDeleted));
  }
  const suffix = params.toString();
  return requestJson<WorkspaceBootstrapResponse>(
    `/api/workspace/bootstrap${suffix ? `?${suffix}` : ""}`,
    { signal: options?.signal },
  );
}

export async function fetchResolvedDatasetEpisodes(
  datasetId: string,
  signal?: AbortSignal,
): Promise<ResolvedDatasetEpisodesResponse> {
  return requestJson<ResolvedDatasetEpisodesResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/resolved`,
    { signal },
  );
}

export async function fetchEpisodePreview(
  episodeId: string,
  signal?: AbortSignal,
): Promise<ParquetPreviewResponse> {
  return requestJson<ParquetPreviewResponse>(
    `/api/episodes/${encodeURIComponent(episodeId)}/preview`,
    { signal },
  );
}

export async function fetchEpisodeTelemetry(
  episodeId: string,
  signal?: AbortSignal,
): Promise<EpisodeTelemetryResponse> {
  return requestJson<EpisodeTelemetryResponse>(
    `/api/episodes/${encodeURIComponent(episodeId)}/telemetry`,
    { signal },
  );
}

export async function fetchHistoryState(datasetId: string): Promise<EditHistoryState> {
  return requestJson<EditHistoryState>(
    `/api/datasets/${encodeURIComponent(datasetId)}/history`,
  );
}

export function getDatasetEventsUrl(datasetId: string): string {
  const actorId = getClientActorId();
  const suffix = actorId ? `?actor_id=${encodeURIComponent(actorId)}` : "";
  return `${API_BASE_URL}/api/datasets/${encodeURIComponent(datasetId)}/events${suffix}`;
}

export function getVideoStreamUrl(streamPath: string): string {
  if (streamPath.startsWith("http://") || streamPath.startsWith("https://")) {
    return streamPath;
  }
  const normalized = streamPath.startsWith("/") ? streamPath : `/${streamPath}`;
  return `${API_BASE_URL}${normalized}`;
}
