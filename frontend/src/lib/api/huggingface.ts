import type {
  ExportJobStatus,
  HfExportJobCreateRequest,
  HfImportJobCreateRequest,
  HfImportJobStatus,
  HuggingFaceTokenStatus,
  ImportDatasetResult,
} from "@/types/rovon";
import { jsonRequestInit, requestJson } from "./client";
import { cancelExportJob, fetchExportJobStatus, sleepWithAbort } from "./importExport";

const HF_JOB_POLL_INTERVAL_MS = 500;

export async function fetchHfTokenStatus(): Promise<HuggingFaceTokenStatus> {
  return requestJson<HuggingFaceTokenStatus>("/api/users/me/integrations/huggingface");
}

export async function saveHfToken(token: string): Promise<HuggingFaceTokenStatus> {
  return requestJson<HuggingFaceTokenStatus>(
    "/api/users/me/integrations/huggingface",
    jsonRequestInit("PUT", { token }),
  );
}

export async function deleteHfToken(): Promise<HuggingFaceTokenStatus> {
  return requestJson<HuggingFaceTokenStatus>(
    "/api/users/me/integrations/huggingface",
    { method: "DELETE" },
  );
}

export async function startHfImportJob(
  payload: HfImportJobCreateRequest,
): Promise<HfImportJobStatus> {
  return requestJson<HfImportJobStatus>(
    "/api/datasets/import-hf/jobs",
    jsonRequestInit("POST", payload),
  );
}

export async function fetchHfImportJobStatus(jobId: string): Promise<HfImportJobStatus> {
  return requestJson<HfImportJobStatus>(
    `/api/datasets/import-hf/jobs/${encodeURIComponent(jobId)}`,
  );
}

export async function cancelHfImportJob(jobId: string): Promise<HfImportJobStatus> {
  return requestJson<HfImportJobStatus>(
    `/api/datasets/import-hf/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" },
  );
}

export async function importDatasetFromHf(
  payload: HfImportJobCreateRequest,
  options?: {
    signal?: AbortSignal;
    onProgress?: (job: HfImportJobStatus) => void;
    onJobCreated?: (jobId: string) => void;
  },
): Promise<ImportDatasetResult> {
  let job = await startHfImportJob(payload);
  options?.onJobCreated?.(job.job_id);
  options?.onProgress?.(job);

  while (job.status === "queued" || job.status === "running") {
    try {
      await sleepWithAbort(HF_JOB_POLL_INTERVAL_MS, options?.signal);
    } catch (err) {
      // Best-effort cancellation on backend so staging files are removed promptly.
      void cancelHfImportJob(job.job_id).catch(() => {});
      throw err;
    }
    job = await fetchHfImportJobStatus(job.job_id);
    options?.onProgress?.(job);
  }

  if (job.status === "cancelled") {
    throw new DOMException("Import cancelled.", "AbortError");
  }
  if (job.status === "failed") {
    throw new Error(job.error || "Failed to import dataset from Hugging Face Hub.");
  }
  if (!job.result) {
    throw new Error("Hugging Face import completed without dataset metadata.");
  }
  return job.result;
}

export async function startHfExportJob(
  datasetId: string,
  payload: HfExportJobCreateRequest,
  signal?: AbortSignal,
): Promise<ExportJobStatus> {
  return requestJson<ExportJobStatus>(
    `/api/datasets/${encodeURIComponent(datasetId)}/export-hf/jobs`,
    {
      ...jsonRequestInit("POST", payload),
      signal,
    },
  );
}

export async function exportDatasetToHf(
  datasetId: string,
  payload: HfExportJobCreateRequest,
  options?: {
    signal?: AbortSignal;
    onProgress?: (job: ExportJobStatus) => void;
  },
): Promise<ExportJobStatus> {
  let job = await startHfExportJob(datasetId, payload, options?.signal);
  options?.onProgress?.(job);

  if (options?.signal?.aborted) {
    void cancelExportJob(datasetId, job.job_id).catch(() => {});
    throw new DOMException("Export cancelled.", "AbortError");
  }

  while (job.status === "queued" || job.status === "running") {
    try {
      await sleepWithAbort(HF_JOB_POLL_INTERVAL_MS, options?.signal);
      job = await fetchExportJobStatus(datasetId, job.job_id, options?.signal);
    } catch (err) {
      if (options?.signal?.aborted) {
        // Best-effort cancellation on backend so temporary export files and HF upload are aborted promptly.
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
    throw new Error(job.error || "Failed to push dataset to Hugging Face Hub.");
  }
  return job;
}
