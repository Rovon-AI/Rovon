import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bulkDeleteEpisodes,
  bulkRestoreEpisodes,
  deleteEpisode,
  mergeEpisodes,
  previewResetDataset,
  previewResetEpisodes,
  redoEdit,
  reorderEpisodeClips,
  resetDataset,
  resetEpisodes,
  resetEpisodeTrim,
  restoreEpisode,
  skipHistoryConflict,
  splitEpisode,
  trimEpisode,
  undoEdit,
  unmergeClip,
  updateEpisodeTask,
} from "../curation";

const originalFetch = globalThis.fetch;

function mockFetchOk(payload: unknown = { ok: true }) {
  const spy = vi.fn(async () => new Response(JSON.stringify(payload), { status: 200 }));
  globalThis.fetch = spy as unknown as typeof fetch;
  return spy;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("curation API client", () => {
  it("encodes episodeId and forwards expected_version on single-episode mutations", async () => {
    const spy = mockFetchOk();

    await deleteEpisode("ep/1 a", 3);
    await restoreEpisode("ep/1 a", 4);
    await trimEpisode("ep/1 a", 10, 40, 5);
    await resetEpisodeTrim("ep/1 a", 6);
    await updateEpisodeTask("ep/1 a", "Pick up cup", 7);
    await splitEpisode("ep/1 a", 25, 8);
    await reorderEpisodeClips("ep/1 a", [1, 0], 9);
    await unmergeClip("ep/1 a", 1, 10);

    expect(spy).toHaveBeenCalledTimes(8);
    const calls = spy.mock.calls as unknown as Array<[string, RequestInit]>;

    expect(calls[0][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\?expected_version=3$/);
    expect(calls[0][1].method).toBe("DELETE");

    expect(calls[1][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\/restore\?expected_version=4$/);
    expect(calls[1][1].method).toBe("POST");

    expect(calls[2][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\/trim$/);
    expect(calls[2][1].method).toBe("PATCH");
    expect(JSON.parse(String(calls[2][1].body))).toEqual({
      start_frame: 10,
      end_frame: 40,
      expected_version: 5,
    });

    expect(calls[3][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\/trim\/reset\?expected_version=6$/);
    expect(calls[3][1].method).toBe("POST");

    expect(calls[4][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\/task$/);
    expect(JSON.parse(String(calls[4][1].body))).toEqual({
      task_text: "Pick up cup",
      expected_version: 7,
    });

    expect(calls[5][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\/split$/);
    expect(JSON.parse(String(calls[5][1].body))).toEqual({
      split_at_frame: 25,
      expected_version: 8,
    });

    expect(calls[6][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\/clips\/reorder$/);
    expect(JSON.parse(String(calls[6][1].body))).toEqual({
      clip_indices: [1, 0],
      expected_version: 9,
    });

    expect(calls[7][0]).toMatch(/\/api\/episodes\/ep%2F1%20a\/clips\/unmerge$/);
    expect(JSON.parse(String(calls[7][1].body))).toEqual({
      clip_index: 1,
      expected_version: 10,
    });
  });

  it("encodes datasetId and forwards expected_versions and history parameters", async () => {
    const spy = mockFetchOk();

    await mergeEpisodes("ds/main", ["ep-1", "ep-2"], { "ep-1": 2, "ep-2": 3 });
    await bulkDeleteEpisodes("ds/main", ["ep-1"], { "ep-1": 4 });
    await bulkRestoreEpisodes("ds/main", ["ep-1"], { "ep-1": 5 });
    await undoEdit("ds/main", "ep/target");
    await undoEdit("ds/main");
    await redoEdit("ds/main", "ep/target");
    await skipHistoryConflict("ds/main", "undo");

    expect(spy).toHaveBeenCalledTimes(7);
    const calls = spy.mock.calls as unknown as Array<[string, RequestInit]>;

    expect(calls[0][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/episodes\/merge$/);
    expect(JSON.parse(String(calls[0][1].body))).toEqual({
      episode_ids: ["ep-1", "ep-2"],
      expected_versions: { "ep-1": 2, "ep-2": 3 },
    });

    expect(calls[1][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/episodes\/bulk-delete$/);
    expect(JSON.parse(String(calls[1][1].body))).toEqual({
      episode_ids: ["ep-1"],
      expected_versions: { "ep-1": 4 },
    });

    expect(calls[2][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/episodes\/bulk-restore$/);
    expect(JSON.parse(String(calls[2][1].body))).toEqual({
      episode_ids: ["ep-1"],
      expected_versions: { "ep-1": 5 },
    });

    expect(calls[3][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/undo\?episode_id=ep%2Ftarget$/);
    expect(calls[4][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/undo$/);
    expect(calls[5][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/redo\?episode_id=ep%2Ftarget$/);

    expect(calls[6][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/history\/skip$/);
    expect(JSON.parse(String(calls[6][1].body))).toEqual({ direction: "undo" });
  });

  it("calls episode and dataset reset preview/execute endpoints with selective flags", async () => {
    const spy = mockFetchOk();
    const opts = {
      reset_structure: true,
      reset_trim: false,
      reset_task: true,
      reset_subtasks: false,
      reset_deleted: true,
    };

    await previewResetEpisodes("ds/main", ["ep-1", "ep-2"], opts);
    await resetEpisodes("ds/main", ["ep-1"], opts, { "ep-1": 2, "ep-2": 3 });
    await previewResetDataset("ds/main", opts);
    await resetDataset("ds/main", opts);

    expect(spy).toHaveBeenCalledTimes(4);
    const calls = spy.mock.calls as unknown as Array<[string, RequestInit]>;

    expect(calls[0][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/episodes\/reset\/preview$/);
    expect(calls[0][1].method).toBe("POST");
    expect(JSON.parse(String(calls[0][1].body))).toEqual({
      episode_ids: ["ep-1", "ep-2"],
      ...opts,
    });

    expect(calls[1][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/episodes\/reset$/);
    expect(JSON.parse(String(calls[1][1].body))).toEqual({
      episode_ids: ["ep-1"],
      expected_versions: { "ep-1": 2, "ep-2": 3 },
      ...opts,
    });

    expect(calls[2][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/reset\/preview$/);
    expect(JSON.parse(String(calls[2][1].body))).toEqual(opts);

    expect(calls[3][0]).toMatch(/\/api\/datasets\/ds%2Fmain\/reset$/);
    expect(JSON.parse(String(calls[3][1].body))).toEqual(opts);
  });
});
