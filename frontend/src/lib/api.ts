import type {
  DatasetSummary,
  EpisodeDetail,
  EpisodeStatusResult,
  EpisodeSummary,
  ImportDatasetResult,
  ScanResult,
} from "@/types/ticklab";

// Default to same-origin relative paths so Next.js proxies /api/* to the local backend.
// Setting NEXT_PUBLIC_API_URL explicitly still overrides this for split deployments.
export const API_BASE_URL: string = (process.env.NEXT_PUBLIC_API_URL ?? "")
  .trim()
  .replace(/\/+$/, "");

async function parseErrorMessage(response: Response): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw) {
    return `API request failed: ${response.status} ${response.statusText}`;
  }
  try {
    const parsed = JSON.parse(raw) as { detail?: string };
    if (typeof parsed.detail === "string" && parsed.detail.length > 0) {
      return parsed.detail;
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

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    cache: "no-store",
  });

  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
  }

  return (await response.json()) as T;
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

export async function exportDatasetZip(datasetId: string): Promise<void> {
  const response = await fetch(
    `${API_BASE_URL}/api/datasets/${encodeURIComponent(datasetId)}/export`,
    { method: "GET", cache: "no-store" },
  );
  if (!response.ok) {
    throw new Error(await parseErrorMessage(response));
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
