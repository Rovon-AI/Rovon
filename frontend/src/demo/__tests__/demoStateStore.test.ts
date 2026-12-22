import { describe, expect, it } from "vitest";
import { DemoStateStore, validatePersistedDemoState } from "@/demo/demoStateStore";
import type { DemoManifestFile } from "@/demo/demoTypes";
import { handleDemoRequest } from "@/demo/mockApi";
import { ApiError } from "@/lib/api/client";

function createTestManifest(): DemoManifestFile {
  return {
    schema_version: 1,
    datasets: [
      {
        id: "demo-svla-so100-sorting",
        slug: "svla_so100_sorting",
        name: "svla_so100_sorting",
        source_repo: "lerobot/svla_so100_sorting",
        source_url: "https://huggingface.co/datasets/lerobot/svla_so100_sorting",
        license: "Apache-2.0",
        codebase_version: "v3.0",
        robot_type: "so100",
        fps: 30,
        cameras: [
          {
            key: "observation.images.top",
            short_name: "top",
            label: "Top",
            width: 426,
            height: 320,
            fps: 30,
            codec: "h264",
            pix_fmt: "yuv420p",
            is_depth_map: false,
          },
        ],
        state_info: {
          feature_key: "observation.state",
          dtype: "float32",
          dimension: 2,
          axis_names: ["j0", "j1"],
        },
        action_info: {
          feature_key: "action",
          dtype: "float32",
          dimension: 2,
          axis_names: ["a0", "a1"],
        },
        episodes: [
          {
            id: "demo-svla-so100-sorting-ep-0",
            episode_index: 0,
            display_order: 0,
            length: 100,
            duration_s: 3.3333,
            tasks: ["Pick red cube"],
            cameras: [
              {
                camera_key: "observation.images.top",
                label: "Top",
                chunk_index: 0,
                file_index: 0,
                relative_path: "media/svla_so100_sorting/ep0_top.mp4",
                stream_url: "/media/svla_so100_sorting/ep0_top.mp4",
                source_duration_s: 3.3333,
                width: 426,
                height: 320,
                fps: 30,
                codec: "h264",
              },
            ],
            telemetry_url: "/data/svla_so100_sorting/ep0_telemetry.json",
            preview_url: "/data/svla_so100_sorting/ep0_preview.json",
          },
          {
            id: "demo-svla-so100-sorting-ep-1",
            episode_index: 1,
            display_order: 1,
            length: 80,
            duration_s: 2.6667,
            tasks: ["Pick blue cube"],
            cameras: [
              {
                camera_key: "observation.images.top",
                label: "Top",
                chunk_index: 0,
                file_index: 1,
                relative_path: "media/svla_so100_sorting/ep1_top.mp4",
                stream_url: "/media/svla_so100_sorting/ep1_top.mp4",
                source_duration_s: 2.6667,
                width: 426,
                height: 320,
                fps: 30,
                codec: "h264",
              },
            ],
            telemetry_url: "/data/svla_so100_sorting/ep1_telemetry.json",
            preview_url: "/data/svla_so100_sorting/ep1_preview.json",
          },
        ],
      },
    ],
  };
}

describe("DemoStateStore", () => {
  it("supports trim, task, subtask, split, merge, reorder, unmerge, delete/restore, and undo/redo", () => {
    const store = new DemoStateStore({
      storageKey: "test.demo.state.1",
      initialManifest: createTestManifest(),
    });
    const dsId = "demo-svla-so100-sorting";
    const ep0Id = `${dsId}-ep-0`;
    const ep1Id = `${dsId}-ep-1`;

    // Trim & reset trim
    const trimmed = store.trimEpisode(ep0Id, 10, 59);
    expect(trimmed.episode_detail?.length).toBe(50);
    expect(trimmed.episode_detail?.is_trimmed).toBe(true);
    expect(trimmed.history.can_undo).toBe(true);

    const undoneTrim = store.undo(dsId, ep0Id);
    expect(undoneTrim.episode_detail?.length).toBe(100);
    expect(undoneTrim.history.can_redo).toBe(true);

    const redoneTrim = store.redo(dsId, ep0Id);
    expect(redoneTrim.episode_detail?.length).toBe(50);

    const reset = store.resetEpisodeTrim(ep0Id);
    expect(reset.episode_detail?.length).toBe(100);
    expect(reset.episode_detail?.is_trimmed).toBe(false);

    // Task & subtasks
    const taskRes = store.updateEpisodeTask(ep0Id, "Updated task");
    expect(taskRes.episode_detail?.task_summary).toBe("Updated task");

    const subtaskRes = store.updateEpisodeSubtasks(ep0Id, [
      { id: "s1", start_frame: 0, end_frame: 29, label: "Reach" },
      { id: "s2", start_frame: 30, end_frame: 99, label: "Place" },
    ]);
    expect(subtaskRes.episode_detail?.subtasks).toHaveLength(2);

    // Split
    const splitRes = store.splitEpisode(ep0Id, 40);
    expect(splitRes.affected_episode_ids).toHaveLength(2);
    expect(splitRes.episode_detail?.length).toBe(40);
    expect(store.getDatasetSummaries()[0]?.total_episodes).toBe(3);

    // Merge & reorder & unmerge
    const mergeRes = store.mergeEpisodes(dsId, [ep0Id, ep1Id]);
    expect(mergeRes.episode_detail?.is_merged).toBe(true);
    expect(mergeRes.episode_detail?.clips).toHaveLength(2);

    const reordered = store.reorderEpisodeClips(ep0Id, [1, 0]);
    expect(reordered.episode_detail?.clips[0]?.source_episode_id).toBe(ep1Id);

    const unmerged = store.unmergeClip(ep0Id, 1);
    expect(unmerged.episode_detail?.clips).toHaveLength(1);

    // Delete & restore
    const delRes = store.setEpisodeDeleted(ep0Id, true);
    expect(delRes.is_deleted).toBe(true);
    const restoreRes = store.setEpisodeDeleted(ep0Id, false);
    expect(restoreRes.is_deleted).toBe(false);
  });

  it("exports, validates, imports, and resets JSON snapshots cleanly", () => {
    const store = new DemoStateStore({
      storageKey: "test.demo.state.2",
      initialManifest: createTestManifest(),
    });
    const ep0Id = "demo-svla-so100-sorting-ep-0";

    store.updateEpisodeTask(ep0Id, "Saved task");
    store.trimEpisode(ep0Id, 5, 54);
    const exported = store.exportSnapshotJson();

    store.resetAll();
    expect(
      store.getPaginatedEpisodes("demo-svla-so100-sorting").episodes[0]?.task_summary,
    ).toBe("Pick red cube");

    const imported = store.importSnapshotJson(exported);
    expect(imported.importedDatasets).toBe(1);
    const epAfter = store.getPaginatedEpisodes("demo-svla-so100-sorting").episodes[0];
    expect(epAfter?.task_summary).toBe("Saved task");
    expect(epAfter?.length).toBe(50);

    // Invalid inputs
    expect(() => store.importSnapshotJson("{not valid json")).toThrow(ApiError);
    expect(validatePersistedDemoState({ schema_version: 99 })).toBeNull();
    expect(() =>
      store.importSnapshotJson(JSON.stringify({ schema_version: 1, saved_at: "", datasets: {} })),
    ).toThrow(ApiError);
    expect(() =>
      store.importSnapshotJson(
        JSON.stringify({
          schema_version: 1,
          saved_at: "2026-01-01T00:00:00Z",
          datasets: {
            "demo-svla-so100-sorting": {
              dataset_id: "demo-svla-so100-sorting",
              episodes: [
                {
                  id: "ep-x",
                  dataset_id: "demo-svla-so100-sorting",
                  episode_index: 0,
                  display_order: 0,
                  version: 1,
                  is_deleted: false,
                  tasks: ["t"],
                  clips: [{ source_episode_id: "unknown-id", start_frame: 0, end_frame: 10 }],
                  subtasks: [],
                  updated_at: "2026-01-01T00:00:00Z",
                },
              ],
              undo_stack: [],
              redo_stack: [],
              current_action_label: null,
            },
          },
        }),
      ),
    ).toThrow(ApiError);
  });
});

describe("handleDemoRequest", () => {
  it("serves bootstrap/datasets and rejects backend-only actions with 403", async () => {
    const store = new DemoStateStore({
      storageKey: "test.demo.state.3",
      initialManifest: createTestManifest(),
    });

    const session = await handleDemoRequest<{ user: { username: string } }>(
      "/api/auth/me",
      undefined,
      store,
    );
    expect(session.user.username).toBe("demo");

    const bootstrap = await handleDemoRequest<{
      selected_dataset_id: string;
      datasets: Array<{ id: string }>;
      initial_page: { episodes: Array<{ id: string }> } | null;
    }>("/api/workspace/bootstrap?dataset_id=demo-svla-so100-sorting", undefined, store);
    expect(bootstrap.selected_dataset_id).toBe("demo-svla-so100-sorting");
    expect(bootstrap.datasets).toHaveLength(1);
    expect(bootstrap.initial_page?.episodes).toHaveLength(2);

    await expect(
      handleDemoRequest("/api/scan", { method: "POST" }, store),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      handleDemoRequest("/api/auth/delete-account", { method: "POST" }, store),
    ).rejects.toMatchObject({ status: 403 });
  });
});
