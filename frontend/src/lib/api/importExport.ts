import { IS_DEMO_MODE } from "@/demo/isDemoMode";
import type {
  ExportJobStatus,
  ImportDatasetResult,
  ImportUploadProgress,
  LocalImportRequest,
} from "@/types/rovon";
import {
  API_BASE_URL,
  ApiError,
  jsonRequestInit,
  notifyUnauthorized,
  parseErrorMessage,
  requestJson,
} from "./client";

// Why delay object URL revocation: browsers initiate Blob downloads asynchronously after link.click();
// revoking immediately on the same tick can cancel downloads before the stream starts.
const OBJECT_URL_REVOKE_DELAY_MS = 60_000;
const EXPORT_JOB_POLL_INTERVAL_MS = 500;
const PROGRESS_PERCENT_MAX = 100;
const UPLOAD_PROGRESS_THROTTLE_MS = 100;

export interface UploadTaskHandle<T> {
  promise: Promise<T>;
  abort: () => void;
}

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
  if (IS_DEMO_MODE) {
    return {
      promise: Promise.reject(
        new ApiError(
          "Dataset ZIP import is disabled in the static browser demo.",
          403,
          { code: "demo_mode_disabled" },
        ),
      ),
      abort: () => {},
    };
  }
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
      if (xhr.status === 401) {
        notifyUnauthorized();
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
  signal?: AbortSignal,
): Promise<ExportJobStatus> {
  return requestJson<ExportJobStatus>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export/jobs`,
    {
      ...jsonRequestInit(
        "POST",
        episodesPerShard !== undefined ? { episodes_per_shard: episodesPerShard } : {},
      ),
      signal,
    },
  );
}

export async function fetchExportJobStatus(
  datasetId: string,
  jobId: string,
  signal?: AbortSignal,
): Promise<ExportJobStatus> {
  return requestJson<ExportJobStatus>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export/jobs/${encodeURIComponent(jobId)}`,
    { signal },
  );
}

export async function cancelExportJob(
  datasetId: string,
  jobId: string,
): Promise<ExportJobStatus> {
  return requestJson<ExportJobStatus>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" },
  );
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function downloadExportJobZip(
  datasetId: string,
  downloadUrl: string,
  signal?: AbortSignal,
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
    signal,
  });
  if (!response.ok) {
    if (response.status === 401) {
      notifyUnauthorized();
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
  options?: {
    episodesPerShard?: number;
    signal?: AbortSignal;
    onProgress?: (job: ExportJobStatus) => void;
  },
): Promise<void> {
  let job = await startExportJob(datasetId, options?.episodesPerShard, options?.signal);
  options?.onProgress?.(job);

  if (options?.signal?.aborted) {
    void cancelExportJob(datasetId, job.job_id).catch(() => {});
    throw new DOMException("Export cancelled.", "AbortError");
  }

  while (job.status === "queued" || job.status === "running") {
    try {
      await sleepWithAbort(EXPORT_JOB_POLL_INTERVAL_MS, options?.signal);
      job = await fetchExportJobStatus(datasetId, job.job_id, options?.signal);
    } catch (err) {
      if (options?.signal?.aborted) {
        void cancelExportJob(datasetId, job.job_id).catch(() => {});
      }
      throw err;
    }
    options?.onProgress?.(job);
  }

  if (job.status === "cancelled") {
    throw new DOMException("Export cancelled.", "AbortError");
  }
  if (job.status === "failed") {
    throw new Error(job.error || "Failed to export dataset ZIP.");
  }
  if (!job.download_url) {
    throw new Error("Export completed without a download URL.");
  }
  await downloadExportJobZip(datasetId, job.download_url, options?.signal);
}
