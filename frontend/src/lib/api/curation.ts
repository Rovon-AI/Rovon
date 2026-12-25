import type {
  EditHistoryState,
  EditMutationResult,
  EpisodeStatusResult,
  ResetDatasetPreviewResponse,
  ResetDatasetResult,
  ResetEpisodesPreviewResponse,
  ResetFieldsSelection,
  SubtaskItem,
} from "@/types/rovon";
import { jsonRequestInit, requestJson } from "./client";

export async function deleteEpisode(
  episodeId: string,
  expectedVersion: number,
): Promise<EpisodeStatusResult> {
  const query = `?expected_version=${encodeURIComponent(String(expectedVersion))}`;
  return requestJson<EpisodeStatusResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}${query}`,
    { method: "DELETE" },
  );
}

export async function restoreEpisode(
  episodeId: string,
  expectedVersion: number,
): Promise<EpisodeStatusResult> {
  const query = `?expected_version=${encodeURIComponent(String(expectedVersion))}`;
  return requestJson<EpisodeStatusResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/restore${query}`,
    { method: "POST" },
  );
}

export async function trimEpisode(
  episodeId: string,
  startFrame: number,
  endFrame: number,
  expectedVersion: number,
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
  expectedVersion: number,
): Promise<EditMutationResult> {
  const query = `?expected_version=${encodeURIComponent(String(expectedVersion))}`;
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/trim/reset${query}`,
    { method: "POST" },
  );
}

export async function updateEpisodeTask(
  episodeId: string,
  taskText: string,
  expectedVersion: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/task`,
    jsonRequestInit("PATCH", { task_text: taskText, expected_version: expectedVersion }),
  );
}

export async function updateEpisodeSubtasks(
  episodeId: string,
  subtasks: SubtaskItem[],
  expectedVersion: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/subtasks`,
    jsonRequestInit("PUT", { subtasks, expected_version: expectedVersion }),
  );
}

export async function splitEpisode(
  episodeId: string,
  splitAtFrame: number,
  expectedVersion: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/split`,
    jsonRequestInit("POST", { split_at_frame: splitAtFrame, expected_version: expectedVersion }),
  );
}

export async function mergeEpisodes(
  datasetId: string,
  episodeIds: string[],
  expectedVersions: Record<string, number>,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/merge`,
    jsonRequestInit("POST", { episode_ids: episodeIds, expected_versions: expectedVersions }),
  );
}

export async function bulkDeleteEpisodes(
  datasetId: string,
  episodeIds: string[],
  expectedVersions: Record<string, number>,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/bulk-delete`,
    jsonRequestInit("POST", { episode_ids: episodeIds, expected_versions: expectedVersions }),
  );
}

export async function bulkRestoreEpisodes(
  datasetId: string,
  episodeIds: string[],
  expectedVersions: Record<string, number>,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/bulk-restore`,
    jsonRequestInit("POST", { episode_ids: episodeIds, expected_versions: expectedVersions }),
  );
}

export async function reorderEpisodeClips(
  episodeId: string,
  clipIndices: number[],
  expectedVersion: number,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/episodes/${encodeURIComponent(episodeId)}/clips/reorder`,
    jsonRequestInit("PATCH", { clip_indices: clipIndices, expected_version: expectedVersion }),
  );
}

export async function unmergeClip(
  episodeId: string,
  clipIndex: number,
  expectedVersion: number,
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

export async function previewResetEpisodes(
  datasetId: string,
  episodeIds: string[],
  options: ResetFieldsSelection,
): Promise<ResetEpisodesPreviewResponse> {
  return requestJson<ResetEpisodesPreviewResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/reset/preview`,
    jsonRequestInit("POST", { episode_ids: episodeIds, ...options }),
  );
}

export async function resetEpisodes(
  datasetId: string,
  episodeIds: string[],
  options: ResetFieldsSelection,
  expectedVersions: Record<string, number>,
): Promise<EditMutationResult> {
  return requestJson<EditMutationResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/episodes/reset`,
    jsonRequestInit("POST", {
      episode_ids: episodeIds,
      expected_versions: expectedVersions,
      ...options,
    }),
  );
}

export async function previewResetDataset(
  datasetId: string,
  options: ResetFieldsSelection,
): Promise<ResetDatasetPreviewResponse> {
  return requestJson<ResetDatasetPreviewResponse>(
    `/api/datasets/${encodeURIComponent(datasetId)}/reset/preview`,
    jsonRequestInit("POST", { ...options }),
  );
}

export async function resetDataset(
  datasetId: string,
  options: ResetFieldsSelection,
): Promise<ResetDatasetResult> {
  return requestJson<ResetDatasetResult>(
    `/api/datasets/${encodeURIComponent(datasetId)}/reset`,
    jsonRequestInit("POST", { ...options }),
  );
}
