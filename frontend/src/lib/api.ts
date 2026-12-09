import type {
  AuthConfig,
  AuthSession,
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeStatusResult,
  EpisodeSummary,
  EpisodeTelemetryResponse,
  ImportDatasetResult,
  LogoutResponse,
  ParquetPreviewResponse,
  ResolvedDatasetEpisodesResponse,
  ScanResult,
} from "@/types/ticklab";

// Default to same-origin relative paths so Next.js proxies /api/* to the local backend.
// Setting NEXT_PUBLIC_API_URL explicitly still overrides this for split deployments.
export const API_BASE_URL: string = (process.env.NEXT_PUBLIC_API_URL ?? "")
  .trim()
  .replace(/\/+$/, "");

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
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

async function parseErrorMessage(response: Response): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw) {
    return `API request failed: ${response.status} ${response.statusText}`;
  }
  try {
    const parsed = JSON.parse(raw) as {
      detail?: string | Array<{ msg?: string; loc?: Array<string | number> }>;
    };
    if (typeof parsed.detail === "string" && parsed.detail.length > 0) {
      return parsed.detail;
    }
    if (Array.isArray(parsed.detail) && parsed.detail.length > 0) {
      const messages = parsed.detail
        .map((item) => item?.msg?.replace(/^Value error,\s*/i, "").trim())
        .filter((msg): msg is string => Boolean(msg));
      if (messages.length > 0) {
        return messages[0];
      }
    }
  } catch {
    // Non-JSON error body; fall back to raw text.
  }
  return raw;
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

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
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
    throw new ApiError(await parseErrorMessage(response), response.status);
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

export async function fetchDatasets(): Promise<DatasetSummary[]> {
  return requestJson<DatasetSummary[]>("/api/datasets");
}

export async function triggerScan(): Promise<ScanResult> {
  return requestJson<ScanResult>("/api/scan", { method: "POST" });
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
): Promise<EpisodeDetail> {
  return requestJson<EpisodeDetail>(`/api/episodes/${encodeURIComponent(episodeId)}`, {
    signal,
  });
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

export async function importDataset(
  file: File,
  datasetName?: string,
): Promise<ImportDatasetResult> {
  const formData = new FormData();
  formData.append("file", file);
  if (datasetName && datasetName.trim().length > 0) {
    formData.append("dataset_name", datasetName.trim());
  }

  return requestJson<ImportDatasetResult>("/api/datasets/import", {
    method: "POST",
    body: formData,
  });
}

export async function deleteEpisode(episodeId: string): Promise<EpisodeStatusResult> {
  return requestJson<EpisodeStatusResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}`,
    { method: "DELETE" },
  );
}

export async function restoreEpisode(episodeId: string): Promise<EpisodeStatusResult> {
  return requestJson<EpisodeStatusResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/restore`,
    { method: "POST" },
  );
}

export async function trimEpisode(
  episodeId: string,
  startFrame: number,
  endFrame: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/trim`,
    jsonRequestInit("PATCH", { start_frame: startFrame, end_frame: endFrame }),
  );
}

export async function resetEpisodeTrim(episodeId: string): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/trim/reset`,
    { method: "POST" },
  );
}

export async function updateEpisodeTask(
  episodeId: string,
  taskText: string,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/task`,
    jsonRequestInit("PATCH", { task_text: taskText }),
  );
}

export async function splitEpisode(
  episodeId: string,
  splitAtFrame: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/split`,
    jsonRequestInit("POST", { split_at_frame: splitAtFrame }),
  );
}

export async function mergeEpisodes(
  datasetId: string,
  episodeIds: string[],
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/merge`,
    jsonRequestInit("POST", { episode_ids: episodeIds }),
  );
}

export async function reorderEpisodeClips(
  episodeId: string,
  clipIndices: number[],
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/clips/reorder`,
    jsonRequestInit("PATCH", { clip_indices: clipIndices }),
  );
}

export async function unmergeClip(
  episodeId: string,
  clipIndex: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/clips/unmerge`,
    jsonRequestInit("POST", { clip_index: clipIndex }),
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

export async function exportDatasetZip(datasetId: string): Promise<void> {
  const response = await fetch(
    `${API_BASE_URL}/api/datasets/${encodeURIComponent(datasetId)}/export`,
    { method: "GET", credentials: "include", cache: "no-store" },
  );
  if (!response.ok) {
    if (response.status === 401 && unauthorizedHandler) {
      unauthorizedHandler();
    }
    throw new ApiError(await parseErrorMessage(response), response.status);
  }

  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = `${datasetId}_exported.zip`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}

export function getVideoStreamUrl(streamPath: string): string {
  if (streamPath.startsWith("http://") || streamPath.startsWith("https://")) {
    return streamPath;
  }
  const normalized = streamPath.startsWith("/") ? streamPath : `/${streamPath}`;
  return `${API_BASE_URL}${normalized}`;
}
