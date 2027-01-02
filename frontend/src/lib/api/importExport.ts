import { IS_DEMO_MODE } from "@/demo/isDemoMode";
import type {
  DatasetImportJobStatus,
  ExportEstimateResponse,
  ExportFormat,
  ExportJobStatus,
  Hdf5ImageCompression,
  Hdf5ImportOptions,
  Hdf5LocalImportRequest,
  Hdf5UploadSessionResponse,
  ImportDatasetResult,
  ImportUploadProgress,
  LocalImportRequest,
  McapImportOptions,
  McapInspectResponse,
  McapLocalImportRequest,
} from "@/types/rovon";
import {
  API_BASE_URL,
  ApiError,
  jsonRequestInit,
  notifyUnauthorized,
  requestJson,
} from "./client";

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
    asyncHdf5?: boolean;
    onProgress?: (progress: ImportUploadProgress) => void;
    onAsyncJobProgress?: (job: DatasetImportJobStatus) => void;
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
  const pollAbort = new AbortController();
  let aborted = false;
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

    const query = new URLSearchParams();
    if (trimmedTeamId) {
      query.set("team_id", trimmedTeamId);
    }
    if (options?.asyncHdf5) {
      query.set("async_hdf5", "true");
    }
    const qs = query.toString();
    xhr.open("POST", `${API_BASE_URL}/api/datasets/import${qs ? `?${qs}` : ""}`, true);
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
          const parsed = JSON.parse(xhr.responseText) as
            | ImportDatasetResult
            | { async_job?: DatasetImportJobStatus };
          if (
            xhr.status === 202 &&
            "async_job" in parsed &&
            parsed.async_job &&
            typeof parsed.async_job.job_id === "string"
          ) {
            const initialJob = parsed.async_job;
            options?.onAsyncJobProgress?.(initialJob);
            void pollDatasetImportJob(initialJob, {
              signal: pollAbort.signal,
              onProgress: options?.onAsyncJobProgress,
            }).then(resolve, reject);
            return;
          }
          resolve(parsed as ImportDatasetResult);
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
      if (aborted) return;
      aborted = true;
      xhr.abort();
      pollAbort.abort();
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

export async function fetchExportEstimate(
  datasetId: string,
  options: {
    exportFormat: ExportFormat;
    hdf5Compression?: Hdf5ImageCompression;
    signal?: AbortSignal;
  },
): Promise<ExportEstimateResponse> {
  const query = new URLSearchParams({
    export_format: options.exportFormat,
  });
  if (options.exportFormat === "hdf5" && options.hdf5Compression) {
    query.set("hdf5_compression", options.hdf5Compression);
  }
  return requestJson<ExportEstimateResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export/estimate?${query.toString()}`,
    { signal: options.signal },
  );
}

export async function startExportJob(
  datasetId: string,
  optionsOrShard?:
    | number
    | {
        episodesPerShard?: number;
        exportFormat?: ExportFormat;
        hdf5Compression?: Hdf5ImageCompression;
      },
  signal?: AbortSignal,
): Promise<ExportJobStatus> {
  const body: Record<string, unknown> = {};
  if (typeof optionsOrShard === "number") {
    body.episodes_per_shard = optionsOrShard;
  } else if (optionsOrShard) {
    if (optionsOrShard.episodesPerShard !== undefined) {
      body.episodes_per_shard = optionsOrShard.episodesPerShard;
    }
    if (optionsOrShard.exportFormat !== undefined) {
      body.export_format = optionsOrShard.exportFormat;
    }
    if (optionsOrShard.hdf5Compression !== undefined) {
      body.hdf5_compression = optionsOrShard.hdf5Compression;
    }
  }
  return requestJson<ExportJobStatus>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export/jobs`,
    {
      ...jsonRequestInit("POST", body),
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
  if (signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  const normalizedPath = downloadUrl.startsWith("/") ? downloadUrl : `/${downloadUrl}`;
  const targetUrl =
    downloadUrl.startsWith("http://") || downloadUrl.startsWith("https://")
      ? downloadUrl
      : `${API_BASE_URL}${normalizedPath}`;
  // Use native browser download navigation instead of credentialed fetch()+blob():
  // - Avoids CORS failures when S3/R2/SeaweedFS/MinIO responds to 302 presigned redirects
  //   (AWS S3 and Cloudflare R2 do not emit Access-Control-Allow-Credentials: true).
  // - Streams multi-GB ZIP archives straight to disk without exhausting browser RAM.
  // Leave link.download unset so the server's Content-Disposition (local/proxy) and
  // S3 ResponseContentDisposition (presigned 302) determine the downloaded filename.
  void datasetId;
  const link = document.createElement("a");
  link.href = targetUrl;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function exportDatasetZip(
  datasetId: string,
  options?: {
    episodesPerShard?: number;
    exportFormat?: ExportFormat;
    hdf5Compression?: Hdf5ImageCompression;
    signal?: AbortSignal;
    onProgress?: (job: ExportJobStatus) => void;
  },
): Promise<void> {
  const startPayload =
    options?.exportFormat || options?.hdf5Compression
      ? {
          episodesPerShard: options.episodesPerShard,
          exportFormat: options.exportFormat,
          hdf5Compression: options.hdf5Compression,
        }
      : options?.episodesPerShard;
  let job = await startExportJob(datasetId, startPayload, options?.signal);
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

const IMPORT_JOB_POLL_INTERVAL_MS = 500;

export async function fetchDatasetImportJobStatus(
  jobId: string,
  signal?: AbortSignal,
): Promise<DatasetImportJobStatus> {
  return requestJson<DatasetImportJobStatus>(
    `/api/datasets/import/jobs/${encodeURIComponent(jobId)}`,
    { signal },
  );
}

export async function cancelDatasetImportJob(
  jobId: string,
): Promise<DatasetImportJobStatus> {
  return requestJson<DatasetImportJobStatus>(
    `/api/datasets/import/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" },
  );
}

async function pollDatasetImportJob(
  initialJob: DatasetImportJobStatus,
  options?: {
    signal?: AbortSignal;
    onProgress?: (job: DatasetImportJobStatus) => void;
  },
): Promise<ImportDatasetResult> {
  let job = initialJob;
  if (options?.signal?.aborted) {
    void cancelDatasetImportJob(job.job_id).catch(() => {});
    throw new DOMException("Import cancelled.", "AbortError");
  }
  while (job.status === "queued" || job.status === "running") {
    try {
      await sleepWithAbort(IMPORT_JOB_POLL_INTERVAL_MS, options?.signal);
      job = await fetchDatasetImportJobStatus(job.job_id, options?.signal);
    } catch (err) {
      if (options?.signal?.aborted) {
        void cancelDatasetImportJob(job.job_id).catch(() => {});
      }
      throw err;
    }
    options?.onProgress?.(job);
  }
  if (job.status === "cancelled") {
    throw new DOMException("Import cancelled.", "AbortError");
  }
  if (job.status === "failed") {
    throw new Error(job.error || "Failed to import HDF5 dataset.");
  }
  if (!job.result) {
    throw new Error("HDF5 import completed without result metadata.");
  }
  return job.result;
}

export async function createHdf5UploadSession(
  files: File[],
  options?: Hdf5ImportOptions & { datasetName?: string; teamId?: string },
  signal?: AbortSignal,
): Promise<Hdf5UploadSessionResponse> {
  return requestJson<Hdf5UploadSessionResponse>("/api/datasets/import-hdf5/sessions", {
    ...jsonRequestInit("POST", {
      dataset_name: options?.datasetName?.trim() || undefined,
      team_id: options?.teamId?.trim() || undefined,
      files: files.map((file) => ({ filename: file.name, size_bytes: file.size })),
      fps: options?.fps ?? 50,
      robot_type: options?.robot_type?.trim() || undefined,
      default_task: options?.default_task?.trim() || undefined,
      swap_bgr_rgb: Boolean(options?.swap_bgr_rgb),
    }),
    signal,
  });
}

export async function uploadHdf5SessionChunk(
  sessionId: string,
  fileIndex: number,
  chunkIndex: number,
  chunk: Blob,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    `${API_BASE_URL}/api/datasets/import-hdf5/sessions/${encodeURIComponent(sessionId)}/files/${fileIndex}/chunks/${chunkIndex}`,
    {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/octet-stream" },
      body: chunk,
      signal,
    },
  );
  if (!response.ok) {
    if (response.status === 401) {
      notifyUnauthorized();
    }
    let detail = `Chunk upload failed: ${response.status}`;
    try {
      const parsed = (await response.json()) as { detail?: string };
      if (parsed.detail) {
        detail = parsed.detail;
      }
    } catch {
      // Ignore non-JSON error body.
    }
    throw new ApiError(detail, response.status);
  }
}

export async function commitHdf5UploadSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<DatasetImportJobStatus> {
  return requestJson<DatasetImportJobStatus>(
    `/api/datasets/import-hdf5/sessions/${encodeURIComponent(sessionId)}/commit`,
    { method: "POST", signal },
  );
}

export async function abortHdf5UploadSession(sessionId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/datasets/import-hdf5/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  ).catch(() => {});
}

export async function importHdf5Files(
  orderedFiles: File[],
  options: Hdf5ImportOptions & {
    datasetName?: string;
    teamId?: string;
    signal?: AbortSignal;
    onUploadProgress?: (progress: ImportUploadProgress) => void;
    onJobProgress?: (job: DatasetImportJobStatus) => void;
  },
): Promise<ImportDatasetResult> {
  if (IS_DEMO_MODE) {
    throw new ApiError(
      "HDF5 import is disabled in the static browser demo.",
      403,
      { code: "demo_mode_disabled" },
    );
  }
  const session = await createHdf5UploadSession(
    orderedFiles,
    {
      datasetName: options.datasetName,
      teamId: options.teamId,
      fps: options.fps,
      robot_type: options.robot_type,
      default_task: options.default_task,
      swap_bgr_rgb: options.swap_bgr_rgb,
    },
    options.signal,
  );
  const totalBytes = orderedFiles.reduce((acc, f) => acc + f.size, 0);
  let uploadedBytes = 0;
  let committed = false;

  try {
    for (let fileIdx = 0; fileIdx < orderedFiles.length; fileIdx += 1) {
      const file = orderedFiles[fileIdx];
      let offset = 0;
      let chunkIdx = 0;
      while (offset < file.size) {
        if (options.signal?.aborted) {
          throw new DOMException("Upload cancelled.", "AbortError");
        }
        const nextEnd = Math.min(file.size, offset + session.chunk_size_bytes);
        const slice = file.slice(offset, nextEnd);
        await uploadHdf5SessionChunk(session.session_id, fileIdx, chunkIdx, slice, options.signal);
        uploadedBytes += nextEnd - offset;
        offset = nextEnd;
        chunkIdx += 1;
        const percent =
          totalBytes > 0
            ? Math.min(PROGRESS_PERCENT_MAX, Math.round((uploadedBytes / totalBytes) * PROGRESS_PERCENT_MAX))
            : PROGRESS_PERCENT_MAX;
        options.onUploadProgress?.({ loaded: uploadedBytes, total: totalBytes, percent });
      }
    }
    const job = await commitHdf5UploadSession(session.session_id, options.signal);
    committed = true;
    options.onJobProgress?.(job);
    return await pollDatasetImportJob(job, {
      signal: options.signal,
      onProgress: options.onJobProgress,
    });
  } catch (err) {
    if (!committed) {
      void abortHdf5UploadSession(session.session_id);
    }
    throw err;
  }
}

export async function importLocalHdf5Dataset(
  payload: Hdf5LocalImportRequest,
  options?: {
    signal?: AbortSignal;
    onJobProgress?: (job: DatasetImportJobStatus) => void;
  },
): Promise<ImportDatasetResult> {
  const job = await requestJson<DatasetImportJobStatus>("/api/datasets/import-hdf5/local/jobs", {
    ...jsonRequestInit("POST", {
      source_path: payload.source_path.trim(),
      dataset_name: payload.dataset_name?.trim() || undefined,
      team_id: payload.team_id?.trim() || undefined,
      fps: payload.fps ?? 50,
      robot_type: payload.robot_type?.trim() || undefined,
      default_task: payload.default_task?.trim() || undefined,
      swap_bgr_rgb: Boolean(payload.swap_bgr_rgb),
    }),
    signal: options?.signal,
  });
  options?.onJobProgress?.(job);
  return pollDatasetImportJob(job, {
    signal: options?.signal,
    onProgress: options?.onJobProgress,
  });
}

const MCAP_INSPECT_TAIL_BYTES = 8 * 1024 * 1024;
const MCAP_MAGIC_BYTES = 8;

async function readErrorDetail(response: Response, fallback: string): Promise<string> {
  try {
    const parsed = (await response.json()) as { detail?: string };
    if (typeof parsed.detail === "string" && parsed.detail.length > 0) {
      return parsed.detail;
    }
  } catch {
    // Ignore non-JSON error body.
  }
  return fallback;
}

function serializeMcapImportOptions(options: McapImportOptions): Record<string, unknown> {
  return {
    fps: options.fps ?? undefined,
    cameras: options.cameras.map((cam) => ({
      topic: cam.topic.trim(),
      camera_name: cam.camera_name?.trim() || undefined,
    })),
    state_topic: options.state_topic?.topic?.trim()
      ? {
          topic: options.state_topic.topic.trim(),
          field: options.state_topic.field?.trim() || undefined,
        }
      : undefined,
    action_mode: options.action_mode,
    action_topic:
      options.action_mode === "topic" && options.action_topic?.topic?.trim()
        ? {
            topic: options.action_topic.topic.trim(),
            field: options.action_topic.field?.trim() || undefined,
          }
        : undefined,
    include_joint_velocity: Boolean(options.include_joint_velocity),
    include_joint_effort: Boolean(options.include_joint_effort),
    robot_type: options.robot_type?.trim() || undefined,
    default_task: options.default_task?.trim() || undefined,
    swap_bgr_rgb: Boolean(options.swap_bgr_rgb),
  };
}

export async function inspectMcapSummary(
  file: File,
  signal?: AbortSignal,
): Promise<McapInspectResponse> {
  if (IS_DEMO_MODE) {
    throw new ApiError(
      "MCAP import is disabled in the static browser demo.",
      403,
      { code: "demo_mode_disabled" },
    );
  }
  const formData = new FormData();
  const isPartial = file.size > MCAP_INSPECT_TAIL_BYTES;
  const tailSlice = isPartial
    ? file.slice(file.size - MCAP_INSPECT_TAIL_BYTES, file.size)
    : file;
  formData.append("tail_file", tailSlice, file.name);
  formData.append("total_size", String(file.size));
  formData.append("filename", file.name);
  if (isPartial) {
    formData.append("head_magic", file.slice(0, MCAP_MAGIC_BYTES), "head.bin");
  }
  const response = await fetch(`${API_BASE_URL}/api/datasets/import-mcap/inspect-summary`, {
    method: "POST",
    credentials: "include",
    body: formData,
    signal,
  });
  if (!response.ok) {
    if (response.status === 401) {
      notifyUnauthorized();
    }
    const detail = await readErrorDetail(response, `MCAP inspect failed: ${response.status}`);
    throw new ApiError(detail, response.status);
  }
  return (await response.json()) as McapInspectResponse;
}

export async function inspectLocalMcap(
  sourcePath: string,
  teamId?: string,
  signal?: AbortSignal,
): Promise<McapInspectResponse> {
  return requestJson<McapInspectResponse>("/api/datasets/import-mcap/inspect-local", {
    ...jsonRequestInit("POST", {
      source_path: sourcePath.trim(),
      team_id: teamId?.trim() || undefined,
    }),
    signal,
  });
}

export async function createMcapUploadSession(
  files: File[],
  options: {
    datasetName?: string;
    teamId?: string;
    mcapOptions: McapImportOptions;
  },
  signal?: AbortSignal,
): Promise<Hdf5UploadSessionResponse> {
  return requestJson<Hdf5UploadSessionResponse>("/api/datasets/import-mcap/sessions", {
    ...jsonRequestInit("POST", {
      dataset_name: options.datasetName?.trim() || undefined,
      team_id: options.teamId?.trim() || undefined,
      files: files.map((file) => ({ filename: file.name, size_bytes: file.size })),
      options: serializeMcapImportOptions(options.mcapOptions),
    }),
    signal,
  });
}

export async function uploadMcapSessionChunk(
  sessionId: string,
  fileIndex: number,
  chunkIndex: number,
  chunk: Blob,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(
    `${API_BASE_URL}/api/datasets/import-mcap/sessions/${encodeURIComponent(sessionId)}/files/${fileIndex}/chunks/${chunkIndex}`,
    {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/octet-stream" },
      body: chunk,
      signal,
    },
  );
  if (!response.ok) {
    if (response.status === 401) {
      notifyUnauthorized();
    }
    const detail = await readErrorDetail(response, `MCAP chunk upload failed: ${response.status}`);
    throw new ApiError(detail, response.status);
  }
}

export async function inspectMcapSession(
  sessionId: string,
  signal?: AbortSignal,
): Promise<McapInspectResponse> {
  return requestJson<McapInspectResponse>(
    `/api/datasets/import-mcap/sessions/${encodeURIComponent(sessionId)}/inspect`,
    { method: "POST", signal },
  );
}

export async function commitMcapUploadSession(
  sessionId: string,
  overrideOptions?: McapImportOptions,
  signal?: AbortSignal,
): Promise<DatasetImportJobStatus> {
  const init: RequestInit = overrideOptions
    ? {
        ...jsonRequestInit("POST", { options: serializeMcapImportOptions(overrideOptions) }),
        signal,
      }
    : { method: "POST", signal };
  return requestJson<DatasetImportJobStatus>(
    `/api/datasets/import-mcap/sessions/${encodeURIComponent(sessionId)}/commit`,
    init,
  );
}

export async function abortMcapUploadSession(sessionId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/datasets/import-mcap/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  ).catch(() => {});
}

export interface StagedMcapSessionHandle {
  sessionId: string;
  inspect: (signal?: AbortSignal) => Promise<McapInspectResponse>;
  commit: (
    overrideOptions?: McapImportOptions,
    options?: { signal?: AbortSignal; onJobProgress?: (job: DatasetImportJobStatus) => void },
  ) => Promise<ImportDatasetResult>;
  abort: () => Promise<void>;
}

export async function stageMcapSessionFiles(
  orderedFiles: File[],
  options: {
    datasetName?: string;
    teamId?: string;
    mcapOptions: McapImportOptions;
    signal?: AbortSignal;
    onUploadProgress?: (progress: ImportUploadProgress) => void;
  },
): Promise<StagedMcapSessionHandle> {
  if (IS_DEMO_MODE) {
    throw new ApiError(
      "MCAP import is disabled in the static browser demo.",
      403,
      { code: "demo_mode_disabled" },
    );
  }
  const session = await createMcapUploadSession(
    orderedFiles,
    {
      datasetName: options.datasetName,
      teamId: options.teamId,
      mcapOptions: options.mcapOptions,
    },
    options.signal,
  );
  const totalBytes = orderedFiles.reduce((acc, f) => acc + f.size, 0);
  let uploadedBytes = 0;

  try {
    for (let fileIdx = 0; fileIdx < orderedFiles.length; fileIdx += 1) {
      const file = orderedFiles[fileIdx];
      let offset = 0;
      let chunkIdx = 0;
      while (offset < file.size) {
        if (options.signal?.aborted) {
          throw new DOMException("Upload cancelled.", "AbortError");
        }
        const nextEnd = Math.min(file.size, offset + session.chunk_size_bytes);
        const slice = file.slice(offset, nextEnd);
        await uploadMcapSessionChunk(session.session_id, fileIdx, chunkIdx, slice, options.signal);
        uploadedBytes += nextEnd - offset;
        offset = nextEnd;
        chunkIdx += 1;
        const percent =
          totalBytes > 0
            ? Math.min(PROGRESS_PERCENT_MAX, Math.round((uploadedBytes / totalBytes) * PROGRESS_PERCENT_MAX))
            : PROGRESS_PERCENT_MAX;
        options.onUploadProgress?.({ loaded: uploadedBytes, total: totalBytes, percent });
      }
    }
  } catch (err) {
    void abortMcapUploadSession(session.session_id);
    throw err;
  }

  let committed = false;
  return {
    sessionId: session.session_id,
    inspect: (signal?: AbortSignal) => inspectMcapSession(session.session_id, signal),
    commit: async (overrideOptions, commitOpts) => {
      const job = await commitMcapUploadSession(
        session.session_id,
        overrideOptions,
        commitOpts?.signal,
      );
      committed = true;
      commitOpts?.onJobProgress?.(job);
      return pollDatasetImportJob(job, {
        signal: commitOpts?.signal,
        onProgress: commitOpts?.onJobProgress,
      });
    },
    abort: async () => {
      if (!committed) {
        await abortMcapUploadSession(session.session_id);
      }
    },
  };
}

export async function importMcapFiles(
  orderedFiles: File[],
  options: {
    datasetName?: string;
    teamId?: string;
    mcapOptions: McapImportOptions;
    signal?: AbortSignal;
    onUploadProgress?: (progress: ImportUploadProgress) => void;
    onJobProgress?: (job: DatasetImportJobStatus) => void;
  },
): Promise<ImportDatasetResult> {
  const handle = await stageMcapSessionFiles(orderedFiles, {
    datasetName: options.datasetName,
    teamId: options.teamId,
    mcapOptions: options.mcapOptions,
    signal: options.signal,
    onUploadProgress: options.onUploadProgress,
  });
  try {
    return await handle.commit(undefined, {
      signal: options.signal,
      onJobProgress: options.onJobProgress,
    });
  } catch (err) {
    await handle.abort();
    throw err;
  }
}

export async function importLocalMcapDataset(
  payload: McapLocalImportRequest,
  options?: {
    signal?: AbortSignal;
    onJobProgress?: (job: DatasetImportJobStatus) => void;
  },
): Promise<ImportDatasetResult> {
  const job = await requestJson<DatasetImportJobStatus>("/api/datasets/import-mcap/local/jobs", {
    ...jsonRequestInit("POST", {
      source_path: payload.source_path.trim(),
      dataset_name: payload.dataset_name?.trim() || undefined,
      team_id: payload.team_id?.trim() || undefined,
      options: serializeMcapImportOptions(payload.options),
    }),
    signal: options?.signal,
  });
  options?.onJobProgress?.(job);
  return pollDatasetImportJob(job, {
    signal: options?.signal,
    onProgress: options?.onJobProgress,
  });
}
