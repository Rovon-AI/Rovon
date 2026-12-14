import type {
  AssignableTeamRole,
  AuthConfig,
  AuthSession,
  ChangePasswordRequest,
  ChangePasswordResponse,
  ChangeUsernameRequest,
  ClearPreviewCacheRequest,
  ClearPreviewCacheResponse,
  DatasetPresenceResponse,
  DatasetSummary,
  DeleteAccountResponse,
  DeleteDatasetResponse,
  DeleteTeamResponse,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeStatusResult,
  EpisodeSummary,
  EpisodeTelemetryResponse,
  ExportJobStatus,
  ImportDatasetResult,
  ImportUploadProgress,
  LocalImportRequest,
  LogoutResponse,
  OverridablePermissionKey,
  PaginatedDatasetEpisodesResponse,
  ParquetPreviewResponse,
  PresenceUpdateResponse,
  ResolvedDatasetEpisodesResponse,
  ScanResult,
  StorageSummaryResponse,
  TeamDetailResponse,
  TeamMemberSummary,
  TeamPresenceResponse,
  TeamSummary,
  UpdateProfileRequest,
  WorkspaceBootstrapResponse,
} from "@/types/rovon";

// Default to same-origin relative paths so FastAPI serves both UI and /api/* on one port
// (or Vite dev server proxies /api/* during local HMR). Setting VITE_API_URL overrides for split deployments.
export const API_BASE_URL: string = (import.meta.env?.VITE_API_URL ?? "")
  .trim()
  .replace(/\/+$/, "");

export function resolveApiUrl(path: string | null | undefined): string | null {
  if (!path) {
    return null;
  }
  if (path.startsWith("/")) {
    return `${API_BASE_URL}${path}`;
  }
  return path;
}

// Why delay object URL revocation: browsers initiate Blob downloads asynchronously after link.click();
// revoking immediately on the same tick can cancel downloads before the stream starts.
const OBJECT_URL_REVOKE_DELAY_MS = 60_000;
const EXPORT_JOB_POLL_INTERVAL_MS = 500;
const ACTOR_ID_STORAGE_KEY = "rovon.actor_id";
const ACTOR_ID_HEADER = "X-Rovon-Actor-Id";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly detailPayload?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    options?: { code?: string; detailPayload?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = options?.code;
    this.detailPayload = options?.detailPayload;
  }
}

let fallbackMemoryActorId: string | null = null;

function generateActorUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const rand = () => Math.floor((1 + Math.random()) * 0x10000).toString(16).slice(1);
  return `${rand()}${rand()}-${rand()}-${rand()}-${rand()}-${rand()}${rand()}${rand()}`;
}

/**
 * Return a stable per-browser-tab actor identifier for isolated Undo/Redo history.
 *
 * Why sessionStorage: each tab gets an independent Undo/Redo stack even when multiple
 * curators or browser tabs edit the same dataset concurrently, while staying SSR-safe.
 */
export function getClientActorId(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const existing = window.sessionStorage.getItem(ACTOR_ID_STORAGE_KEY);
    if (existing && existing.trim().length > 0) {
      return existing;
    }
    const created = generateActorUuid();
    window.sessionStorage.setItem(ACTOR_ID_STORAGE_KEY, created);
    return created;
  } catch {
    if (!fallbackMemoryActorId) {
      fallbackMemoryActorId = generateActorUuid();
    }
    return fallbackMemoryActorId;
  }
}

export class RequestTimeoutError extends Error {
  constructor(message: string = "Request timed out.") {
    super(message);
    this.name = "RequestTimeoutError";
  }
}

export const AUTH_REQUEST_TIMEOUT_MS = 8_000;

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

interface ParsedApiErrorBody {
  message: string;
  code?: string;
  detailPayload?: Record<string, unknown>;
}

async function parseErrorResponseBody(response: Response): Promise<ParsedApiErrorBody> {
  const raw = await response.text().catch(() => "");
  if (!raw) {
    return { message: `API request failed: ${response.status} ${response.statusText}` };
  }
  try {
    const parsed = JSON.parse(raw) as {
      detail?:
        | string
        | Record<string, unknown>
        | Array<{ msg?: string; loc?: Array<string | number> }>;
    };
    if (typeof parsed.detail === "string" && parsed.detail.length > 0) {
      return { message: parsed.detail };
    }
    if (Array.isArray(parsed.detail) && parsed.detail.length > 0) {
      const messages = parsed.detail
        .map((item) => item?.msg?.replace(/^Value error,\s*/i, "").trim())
        .filter((msg): msg is string => Boolean(msg));
      if (messages.length > 0) {
        return { message: messages[0] };
      }
    }
    if (parsed.detail && typeof parsed.detail === "object" && !Array.isArray(parsed.detail)) {
      const obj = parsed.detail;
      const msg =
        typeof obj.message === "string" && obj.message.length > 0
          ? obj.message
          : `API request failed: ${response.status} ${response.statusText}`;
      const code = typeof obj.code === "string" ? obj.code : undefined;
      return { message: msg, code, detailPayload: obj };
    }
  } catch {
    // Non-JSON error body; fall back to raw text.
  }
  return { message: raw };
}

async function parseErrorMessage(response: Response): Promise<string> {
  const parsed = await parseErrorResponseBody(response);
  return parsed.message;
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

async function requestJson<T>(
  path: string,
  init?: RequestInit,
  timeoutMs?: number,
): Promise<T> {
  const controller = new AbortController();
  const externalSignal = init?.signal;
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timerId =
    timeoutMs !== undefined && timeoutMs > 0
      ? globalThis.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  const headers = new Headers(init?.headers);
  if (!headers.has(ACTOR_ID_HEADER)) {
    const actorId = getClientActorId();
    if (actorId) {
      headers.set(ACTOR_ID_HEADER, actorId);
    }
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
      credentials: "include",
      cache: "no-store",
    });
  } catch (error) {
    if (timedOut) {
      throw new RequestTimeoutError();
    }
    throw error;
  } finally {
    if (timerId !== null) {
      globalThis.clearTimeout(timerId);
    }
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  if (!response.ok) {
    if (response.status === 401 && !path.startsWith("/api/auth/") && unauthorizedHandler) {
      unauthorizedHandler();
    }
    const parsedError = await parseErrorResponseBody(response);
    throw new ApiError(parsedError.message, response.status, {
      code: parsedError.code,
      detailPayload: parsedError.detailPayload,
    });
  }

  return (await response.json()) as T;
}

function jsonRequestInit(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  };
}

export async function fetchAuthConfig(signal?: AbortSignal): Promise<AuthConfig> {
  return requestJson<AuthConfig>(
    "/api/auth/config",
    { signal },
    AUTH_REQUEST_TIMEOUT_MS,
  );
}

export async function fetchCurrentSession(
  signal?: AbortSignal,
): Promise<AuthSession | null> {
  try {
    return await requestJson<AuthSession>(
      "/api/auth/me",
      { signal },
      AUTH_REQUEST_TIMEOUT_MS,
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return null;
    }
    throw error;
  }
}

const AUTH_MUTATION_TIMEOUT_MS = 15_000;

export async function loginAccount(
  username: string,
  password: string,
): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/login",
    jsonRequestInit("POST", { username, password }),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function registerAccount(
  username: string,
  password: string,
  displayName?: string,
): Promise<AuthSession> {
  const trimmedDisplay = displayName?.trim();
  return requestJson<AuthSession>(
    "/api/auth/register",
    jsonRequestInit("POST", {
      username,
      password,
      ...(trimmedDisplay ? { display_name: trimmedDisplay } : {}),
    }),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function loginDevMode(): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/dev-login",
    { method: "POST" },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function logoutAccount(): Promise<LogoutResponse> {
  return requestJson<LogoutResponse>(
    "/api/auth/logout",
    { method: "POST" },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function deleteAccount(password: string): Promise<DeleteAccountResponse> {
  return requestJson<DeleteAccountResponse>(
    "/api/auth/delete-account",
    jsonRequestInit("POST", { password }),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function changeUsername(payload: ChangeUsernameRequest): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/username",
    jsonRequestInit("PATCH", payload),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function changePassword(
  payload: ChangePasswordRequest,
): Promise<ChangePasswordResponse> {
  return requestJson<ChangePasswordResponse>(
    "/api/auth/password",
    jsonRequestInit("PUT", payload),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function updateProfile(
  payload: UpdateProfileRequest,
): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/profile",
    jsonRequestInit("PATCH", payload),
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function uploadProfileAvatar(
  blob: Blob,
  filename: string = "avatar.webp",
): Promise<AuthSession> {
  const formData = new FormData();
  formData.append("file", blob, filename);
  return requestJson<AuthSession>(
    "/api/auth/profile/avatar",
    {
      method: "PUT",
      body: formData,
    },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function deleteProfileAvatar(): Promise<AuthSession> {
  return requestJson<AuthSession>(
    "/api/auth/profile/avatar",
    { method: "DELETE" },
    AUTH_MUTATION_TIMEOUT_MS,
  );
}

export async function fetchDatasets(teamId?: string): Promise<DatasetSummary[]> {
  const query = teamId ? `?team_id=${encodeURIComponent(teamId)}` : "";
  return requestJson<DatasetSummary[]>(`/api/datasets${query}`);
}

export async function triggerScan(teamId?: string): Promise<ScanResult> {
  const query = teamId ? `?team_id=${encodeURIComponent(teamId)}` : "";
  return requestJson<ScanResult>(`/api/scan${query}`, { method: "POST" });
}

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

export interface UploadTaskHandle<T> {
  promise: Promise<T>;
  abort: () => void;
}

const PROGRESS_PERCENT_MAX = 100;
const UPLOAD_PROGRESS_THROTTLE_MS = 100;

function parseXhrErrorMessage(xhr: XMLHttpRequest): string {
  const raw = typeof xhr.responseText === "string" ? xhr.responseText : "";
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { detail?: string };
      if (typeof parsed.detail === "string" && parsed.detail.length > 0) {
        return parsed.detail;
      }
    } catch {
      // Non-JSON response body; fall back to raw status text.
    }
    return raw;
  }
  return `Import request failed: ${xhr.status} ${xhr.statusText || "Error"}`.trim();
}

export function importDatasetZip(
  file: File,
  options?: {
    datasetName?: string;
    teamId?: string;
    onProgress?: (progress: ImportUploadProgress) => void;
  },
): UploadTaskHandle<ImportDatasetResult> {
  const xhr = new XMLHttpRequest();
  const formData = new FormData();
  formData.append("file", file);
  const trimmedName = options?.datasetName?.trim();
  if (trimmedName) {
    formData.append("dataset_name", trimmedName);
  }
  const trimmedTeamId = options?.teamId?.trim();
  if (trimmedTeamId) {
    formData.append("team_id", trimmedTeamId);
  }

  const promise = new Promise<ImportDatasetResult>((resolve, reject) => {
    let lastProgressAt = 0;
    let lastReportedPercent = -1;

    const teamQuery = trimmedTeamId ? `?team_id=${encodeURIComponent(trimmedTeamId)}` : "";
    xhr.open("POST", `${API_BASE_URL}/api/datasets/import${teamQuery}`, true);
    xhr.withCredentials = true;

    xhr.upload.onprogress = (event: ProgressEvent<EventTarget>) => {
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
      const loaded = Math.min(event.loaded, total > 0 ? total : event.loaded);
      const percent =
        total > 0
          ? Math.min(PROGRESS_PERCENT_MAX, Math.round((loaded / total) * PROGRESS_PERCENT_MAX))
          : 0;
      const now = performance.now();
      const isComplete = total > 0 && loaded >= total;
      if (!isComplete && lastProgressAt !== 0 && now - lastProgressAt < UPLOAD_PROGRESS_THROTTLE_MS) {
        return;
      }
      lastProgressAt = now;
      lastReportedPercent = percent;
      options?.onProgress?.({ loaded, total, percent });
    };

    xhr.upload.onload = () => {
      if (lastReportedPercent === PROGRESS_PERCENT_MAX) {
        return;
      }
      lastReportedPercent = PROGRESS_PERCENT_MAX;
      options?.onProgress?.({
        loaded: file.size,
        total: file.size,
        percent: PROGRESS_PERCENT_MAX,
      });
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as ImportDatasetResult);
        } catch {
          reject(new Error("Invalid JSON response from import endpoint."));
        }
        return;
      }
      if (xhr.status === 401 && unauthorizedHandler) {
        unauthorizedHandler();
      }
      reject(new Error(parseXhrErrorMessage(xhr)));
    };

    xhr.onerror = () => {
      reject(new Error("Network error occurred during ZIP upload."));
    };

    xhr.onabort = () => {
      reject(new DOMException("Upload cancelled by user.", "AbortError"));
    };

    xhr.send(formData);
  });

  return {
    promise,
    abort: () => {
      xhr.abort();
    },
  };
}

export async function importDataset(
  file: File,
  datasetName?: string,
): Promise<ImportDatasetResult> {
  return importDatasetZip(file, { datasetName }).promise;
}

export async function importLocalDataset(
  payload: LocalImportRequest,
  signal?: AbortSignal,
): Promise<ImportDatasetResult> {
  return requestJson<ImportDatasetResult>("/api/datasets/import-local", {
    ...jsonRequestInit("POST", {
      source_path: payload.source_path.trim(),
      mode: payload.mode,
      dataset_name: payload.dataset_name?.trim() || undefined,
      team_id: payload.team_id?.trim() || undefined,
    }),
    signal,
  });
}

export async function deleteEpisode(
  episodeId: string,
  expectedVersion?: number,
): Promise<EpisodeStatusResult> {
  const query =
    expectedVersion !== undefined
      ? `?expected_version=${encodeURIComponent(String(expectedVersion))}`
      : "";
  return requestJson<EpisodeStatusResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}${query}`,
    { method: "DELETE" },
  );
}

export async function restoreEpisode(
  episodeId: string,
  expectedVersion?: number,
): Promise<EpisodeStatusResult> {
  const query =
    expectedVersion !== undefined
      ? `?expected_version=${encodeURIComponent(String(expectedVersion))}`
      : "";
  return requestJson<EpisodeStatusResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/restore${query}`,
    { method: "POST" },
  );
}

export async function trimEpisode(
  episodeId: string,
  startFrame: number,
  endFrame: number,
  expectedVersion?: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/trim`,
    jsonRequestInit("PATCH", {
      start_frame: startFrame,
      end_frame: endFrame,
      expected_version: expectedVersion,
    }),
  );
}

export async function resetEpisodeTrim(
  episodeId: string,
  expectedVersion?: number,
): Promise<EditMutationResult> {
  const query =
    expectedVersion !== undefined
      ? `?expected_version=${encodeURIComponent(String(expectedVersion))}`
      : "";
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/trim/reset${query}`,
    { method: "POST" },
  );
}

export async function updateEpisodeTask(
  episodeId: string,
  taskText: string,
  expectedVersion?: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/task`,
    jsonRequestInit("PATCH", { task_text: taskText, expected_version: expectedVersion }),
  );
}

export async function splitEpisode(
  episodeId: string,
  splitAtFrame: number,
  expectedVersion?: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/split`,
    jsonRequestInit("POST", { split_at_frame: splitAtFrame, expected_version: expectedVersion }),
  );
}

export async function mergeEpisodes(
  datasetId: string,
  episodeIds: string[],
  expectedVersions?: Record<string, number>,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/merge`,
    jsonRequestInit("POST", { episode_ids: episodeIds, expected_versions: expectedVersions }),
  );
}

export async function reorderEpisodeClips(
  episodeId: string,
  clipIndices: number[],
  expectedVersion?: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/clips/reorder`,
    jsonRequestInit("PATCH", { clip_indices: clipIndices, expected_version: expectedVersion }),
  );
}

export async function unmergeClip(
  episodeId: string,
  clipIndex: number,
  expectedVersion?: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/clips/unmerge`,
    jsonRequestInit("POST", { clip_index: clipIndex, expected_version: expectedVersion }),
  );
}

export async function undoEdit(
  datasetId: string,
  preferredEpisodeId?: string,
): Promise<EditMutationResult> {
  const query = preferredEpisodeId
    ? `?episode_id=${encodeURIComponent(preferredEpisodeId)}`
    : "";
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/undo${query}`,
    { method: "POST" },
  );
}

export async function redoEdit(
  datasetId: string,
  preferredEpisodeId?: string,
): Promise<EditMutationResult> {
  const query = preferredEpisodeId
    ? `?episode_id=${encodeURIComponent(preferredEpisodeId)}`
    : "";
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/redo${query}`,
    { method: "POST" },
  );
}

export async function skipHistoryConflict(
  datasetId: string,
  direction: "undo" | "redo",
): Promise<EditHistoryState> {
  return requestJson<EditHistoryState>(
    `/api/datasets/${encodeURIComponent(datasetId)}/history/skip`,
    jsonRequestInit("POST", { direction }),
  );
}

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

function parseDownloadFilename(headerValue: string | null, fallback: string): string {
  if (!headerValue) {
    return fallback;
  }
  const utf8Match = headerValue.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim());
      if (decoded.length > 0) {
        return decoded;
      }
    } catch {
      // Fall through to standard filename parsing when percent-encoding is malformed.
    }
  }
  const quotedMatch = headerValue.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch?.[1]) {
    return quotedMatch[1].trim() || fallback;
  }
  const plainMatch = headerValue.match(/filename\s*=\s*([^;]+)/i);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim() || fallback;
  }
  return fallback;
}

export async function startExportJob(
  datasetId: string,
  episodesPerShard?: number,
): Promise<ExportJobStatus> {
  return requestJson<ExportJobStatus>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export/jobs`,
    jsonRequestInit(
      "POST",
      episodesPerShard !== undefined ? { episodes_per_shard: episodesPerShard } : {},
    ),
  );
}

export async function fetchExportJobStatus(
  datasetId: string,
  jobId: string,
): Promise<ExportJobStatus> {
  return requestJson<ExportJobStatus>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export/jobs/${encodeURIComponent(jobId)}`,
  );
}

export async function downloadExportJobZip(
  datasetId: string,
  downloadUrl: string,
): Promise<void> {
  const normalizedPath = downloadUrl.startsWith("/") ? downloadUrl : `/${downloadUrl}`;
  const targetUrl =
    downloadUrl.startsWith("http://") || downloadUrl.startsWith("https://")
      ? downloadUrl
      : `${API_BASE_URL}${normalizedPath}`;
  const response = await fetch(targetUrl, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) {
    if (response.status === 401 && unauthorizedHandler) {
      unauthorizedHandler();
    }
    throw new ApiError(await parseErrorMessage(response), response.status);
  }

  const fallbackFilename = `${datasetId}_exported.zip`;
  const filename = parseDownloadFilename(
    response.headers.get("content-disposition"),
    fallbackFilename,
  );
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_REVOKE_DELAY_MS);
}

export async function exportDatasetZip(
  datasetId: string,
  options?: { onProgress?: (job: ExportJobStatus) => void },
): Promise<void> {
  let job = await startExportJob(datasetId);
  options?.onProgress?.(job);

  while (job.status === "queued" || job.status === "running") {
    await new Promise<void>((resolve) => {
      window.setTimeout(resolve, EXPORT_JOB_POLL_INTERVAL_MS);
    });
    job = await fetchExportJobStatus(datasetId, job.job_id);
    options?.onProgress?.(job);
  }

  if (job.status === "failed") {
    throw new Error(job.error || "Failed to export dataset ZIP.");
  }
  if (!job.download_url) {
    throw new Error("Export completed without a download URL.");
  }
  await downloadExportJobZip(datasetId, job.download_url);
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

export async function fetchStorageSummary(
  signal?: AbortSignal,
): Promise<StorageSummaryResponse> {
  return requestJson<StorageSummaryResponse>("/api/storage/summary", { signal });
}

export async function clearPreviewCache(
  payload: ClearPreviewCacheRequest,
): Promise<ClearPreviewCacheResponse> {
  return requestJson<ClearPreviewCacheResponse>(
    "/api/storage/cache/clear",
    jsonRequestInit("POST", payload),
  );
}
