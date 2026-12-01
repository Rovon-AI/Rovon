import type {
  DatasetSummary,
  EpisodeDetail,
  EpisodeSummary,
  ScanResult,
} from "@/types/ticklab";

// Default to same-origin relative paths so Next.js proxies /api/* to the local backend.
// Setting NEXT_PUBLIC_API_URL explicitly still overrides this for split deployments.
export const API_BASE_URL: string = (process.env.NEXT_PUBLIC_API_URL ?? "")
  .trim()
  .replace(/\/+$/, "");

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    ...init,
    cache: "no-store",
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw new Error(
      errorText || `API request failed: ${response.status} ${response.statusText}`,
    );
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
): Promise<EpisodeSummary[]> {
  const params = new URLSearchParams();
  if (query && query.trim().length > 0) {
    params.set("q", query.trim());
  }
  const suffix = params.toString();
  const path = `/api/datasets/${encodeURIComponent(datasetId)}/episodes${suffix ? `?${suffix}` : ""}`;
  return requestJson<EpisodeSummary[]>(path);
}

export async function fetchEpisodeDetail(episodeId: string): Promise<EpisodeDetail> {
  return requestJson<EpisodeDetail>(`/api/episodes/${encodeURIComponent(episodeId)}`);
}

export function getVideoStreamUrl(streamPath: string): string {
  if (streamPath.startsWith("http://") || streamPath.startsWith("https://")) {
    return streamPath;
  }
  const normalized = streamPath.startsWith("/") ? streamPath : `/${streamPath}`;
  return `${API_BASE_URL}${normalized}`;
}
