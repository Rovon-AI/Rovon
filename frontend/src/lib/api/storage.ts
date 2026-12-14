import type {
  ClearPreviewCacheRequest,
  ClearPreviewCacheResponse,
  StorageSummaryResponse,
} from "@/types/rovon";
import { jsonRequestInit, requestJson } from "./client";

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
