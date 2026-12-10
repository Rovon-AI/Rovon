import { describe, expect, it, vi } from "vitest";
import {
  areClipCamerasReady,
  buildEpisodeFastFrameUrl,
  buildPreviewFrameUrl,
  buildSpriteSheetUrl,
  buildTelemetryBlockUrl,
  buildVersionedStreamUrl,
  clampNumber,
  computeClipCameraTime,
  computeLiveFrameFromVideo,
  DEFAULT_FPS,
  detailToEpisodeSummary,
  expandStreamTemplate,
  findActiveClip,
  FRAME_SEEK_EPSILON_S,
  getClipsSignature,
  hydrateResolvedDataset,
  mapPhysicalTimeToClipsFrame,
  SEGMENT_END_GUARD_S,
  syncClipVideosToFrame,
  VIDEO_READY_STATE_CURRENT_DATA,
  VIDEO_READY_STATE_METADATA,
} from "@/lib/clipPlayback";
import type {
  EpisodeDetail,
  ResolvedClip,
  ResolvedClipCamera,
  ResolvedDatasetEpisodesResponse,
} from "@/types/ticklab";

function makeClipCamera(overrides: Partial<ResolvedClipCamera> = {}): ResolvedClipCamera {
  return {
    camera_key: "observation.images.top",
    label: "top",
    chunk_index: 0,
    file_index: 0,
    relative_path: "videos/observation.images.top/chunk-000/file-000.mp4",
    from_timestamp: 10.0,
    to_timestamp: 13.0,
    source_from_timestamp: 10.0,
    source_to_timestamp: 13.0,
    width: 640,
    height: 480,
    fps: 30,
    codec: "h264",
    stream_url: "/api/datasets/ds1/videos/observation.images.top/0/0",
    ...overrides,
  };
}

function makeClip(overrides: Partial<ResolvedClip> = {}): ResolvedClip {
  return {
    clip_index: 0,
    source_episode_id: "ep-src-0",
    source_episode_index: 0,
    source_total_frames: 90,
    start_frame: 0,
    end_frame: 89,
    frame_count: 90,
    timeline_start_frame: 0,
    timeline_end_frame: 89,
    fps: 30,
    chunk_index: 0,
    file_index: 0,
    from_timestamp: 10.0,
    to_timestamp: 13.0,
    cameras: [makeClipCamera()],
    ...overrides,
  };
}

function makeFakeVideo(init: {
  currentTime?: number;
  readyState?: number;
  seeking?: boolean;
  src?: string;
}): HTMLVideoElement {
  const state = {
    currentTime: init.currentTime ?? 0,
    readyState: init.readyState ?? VIDEO_READY_STATE_CURRENT_DATA,
    seeking: init.seeking ?? false,
    getAttribute: vi.fn((attr: string) => (attr === "src" ? (init.src ?? null) : null)),
  };
  return state as unknown as HTMLVideoElement;
}

describe("clipPlayback", () => {
  it("clamps numbers to [min, max]", () => {
    expect(clampNumber(-5, 0, 10)).toBe(0);
    expect(clampNumber(5, 0, 10)).toBe(5);
    expect(clampNumber(42, 0, 10)).toBe(10);
  });

  it("builds versioned stream and preview URLs cleanly", () => {
    expect(buildVersionedStreamUrl("/api/v/stream", 0)).toBe("/api/v/stream");
    expect(buildVersionedStreamUrl("/api/v/stream", 3)).toBe("/api/v/stream?v=3");
    expect(buildVersionedStreamUrl("/api/v/stream?x=1", 3)).toBe("/api/v/stream?x=1&v=3");

    expect(buildPreviewFrameUrl("/api/v/stream/", 1.23456, 2, 320, true)).toBe(
      "/api/v/stream/frame?t=1.235&w=320&fast=true&v=2",
    );
    expect(buildPreviewFrameUrl("/api/v/stream?v=9", -4, 0)).toBe(
      "/api/v/stream/frame?t=0.000&w=640",
    );

    expect(buildEpisodeFastFrameUrl("ep/1", "cam/top", 4, 240)).toBe(
      "/api/episodes/ep%2F1/frame/cam%2Ftop?w=240&fast=true&v=4",
    );
    expect(buildSpriteSheetUrl("ds 1", "obs.cam", 2, 0)).toBe(
      "/api/datasets/ds%201/sprites/obs.cam/2",
    );
    expect(buildSpriteSheetUrl("ds 1", "obs.cam", 2, 5)).toBe(
      "/api/datasets/ds%201/sprites/obs.cam/2?v=5",
    );
    expect(buildTelemetryBlockUrl("ds1", 1, 7)).toBe(
      "/api/datasets/ds1/telemetry/blocks/1?v=7",
    );
  });

  it("finds active clip and local frame across concatenated clips and clamps bounds", () => {
    expect(findActiveClip([], 10)).toBeNull();

    const clipA = makeClip({
      clip_index: 0,
      frame_count: 30,
      timeline_start_frame: 0,
      timeline_end_frame: 29,
    });
    const clipB = makeClip({
      clip_index: 1,
      source_episode_id: "ep-src-1",
      frame_count: 50,
      timeline_start_frame: 30,
      timeline_end_frame: 79,
    });

    expect(findActiveClip([clipA, clipB], -10)).toEqual({
      clipIndex: 0,
      clip: clipA,
      localFrame: 0,
    });
    expect(findActiveClip([clipA, clipB], 29)).toEqual({
      clipIndex: 0,
      clip: clipA,
      localFrame: 29,
    });
    expect(findActiveClip([clipA, clipB], 30)).toEqual({
      clipIndex: 1,
      clip: clipB,
      localFrame: 0,
    });
    expect(findActiveClip([clipA, clipB], 55)).toEqual({
      clipIndex: 1,
      clip: clipB,
      localFrame: 25,
    });
    expect(findActiveClip([clipA, clipB], 999)).toEqual({
      clipIndex: 1,
      clip: clipB,
      localFrame: 49,
    });
  });

  it("computes camera timestamp with seek epsilon, end guard, and FPS fallback", () => {
    const cam = makeClipCamera({ from_timestamp: 10.0, to_timestamp: 13.0 });

    expect(computeClipCameraTime(cam, 0, 30)).toBeCloseTo(10.0 + FRAME_SEEK_EPSILON_S, 6);
    expect(computeClipCameraTime(cam, 30, 30)).toBeCloseTo(11.0 + FRAME_SEEK_EPSILON_S, 6);
    // Out-of-range frame is clamped inside [from_timestamp, to_timestamp - SEGMENT_END_GUARD_S].
    expect(computeClipCameraTime(cam, 200, 30)).toBeCloseTo(13.0 - SEGMENT_END_GUARD_S, 6);
    // Negative frame clamps to from_timestamp.
    expect(computeClipCameraTime(cam, -5, 30)).toBeCloseTo(10.0, 6);
    // Invalid FPS falls back to DEFAULT_FPS.
    expect(computeClipCameraTime(cam, DEFAULT_FPS, 0)).toBeCloseTo(
      11.0 + FRAME_SEEK_EPSILON_S,
      6,
    );
  });

  it("computes live frame from playing master video and ignores unready/seeking states", () => {
    const clip = makeClip({
      frame_count: 90,
      timeline_start_frame: 0,
      timeline_end_frame: 89,
      fps: 30,
      cameras: [makeClipCamera({ from_timestamp: 5.0, to_timestamp: 8.0 })],
    });

    const playingVideo = makeFakeVideo({
      currentTime: 6.5,
      readyState: VIDEO_READY_STATE_METADATA,
    });
    const map = new Map([["observation.images.top", playingVideo]]);

    // Paused returns clamped fallback.
    expect(computeLiveFrameFromVideo(map, [clip], 12, false)).toBe(12);
    expect(computeLiveFrameFromVideo(map, [clip], 999, false)).toBe(89);

    // Playing maps 1.5s * 30fps = frame 45.
    expect(computeLiveFrameFromVideo(map, [clip], 12, true)).toBe(45);

    // Seeking falls back to fallbackFrame.
    const seekingMap = new Map([
      [
        "observation.images.top",
        makeFakeVideo({ currentTime: 6.5, readyState: VIDEO_READY_STATE_METADATA, seeking: true }),
      ],
    ]);
    expect(computeLiveFrameFromVideo(seekingMap, [clip], 12, true)).toBe(12);
  });

  it("maps physical video time back to the matching clip in merged episodes", () => {
    const clipA = makeClip({
      clip_index: 0,
      frame_count: 30,
      timeline_start_frame: 0,
      timeline_end_frame: 29,
      cameras: [makeClipCamera({ from_timestamp: 0.0, to_timestamp: 1.0 })],
    });
    const clipB = makeClip({
      clip_index: 1,
      frame_count: 60,
      timeline_start_frame: 30,
      timeline_end_frame: 89,
      cameras: [makeClipCamera({ from_timestamp: 10.0, to_timestamp: 12.0 })],
    });

    const videoInB = makeFakeVideo({ currentTime: 10.5, readyState: VIDEO_READY_STATE_METADATA });
    const map = new Map([["observation.images.top", videoInB]]);

    expect(mapPhysicalTimeToClipsFrame(map, [clipA, clipB], 0)).toBe(45);

    // Physical time outside all clips falls back safely.
    const videoOutside = makeFakeVideo({ currentTime: 50.0, readyState: VIDEO_READY_STATE_METADATA });
    expect(
      mapPhysicalTimeToClipsFrame(new Map([["observation.images.top", videoOutside]]), [clipA, clipB], 7),
    ).toBe(7);
  });

  it("syncs video currentTime only when drift exceeds seek tolerance", () => {
    const clip = makeClip({
      frame_count: 90,
      fps: 30,
      cameras: [makeClipCamera({ from_timestamp: 2.0, to_timestamp: 5.0 })],
    });
    const targetForFrame30 = computeClipCameraTime(clip.cameras[0], 30, 30);

    const videoWithinTolerance = makeFakeVideo({
      currentTime: targetForFrame30 + 0.0005,
      readyState: VIDEO_READY_STATE_METADATA,
    });
    syncClipVideosToFrame(new Map([["observation.images.top", videoWithinTolerance]]), clip, 30);
    expect(videoWithinTolerance.currentTime).toBeCloseTo(targetForFrame30 + 0.0005, 6);

    const videoDrifted = makeFakeVideo({
      currentTime: 2.0,
      readyState: VIDEO_READY_STATE_METADATA,
    });
    syncClipVideosToFrame(new Map([["observation.images.top", videoDrifted]]), clip, 30);
    expect(videoDrifted.currentTime).toBeCloseTo(targetForFrame30, 6);
  });

  it("checks clip camera readiness against expected versioned src and readyState", () => {
    const clip = makeClip();
    const expectedSrc = buildVersionedStreamUrl(clip.cameras[0].stream_url, 2);

    const readyVideo = makeFakeVideo({
      readyState: VIDEO_READY_STATE_CURRENT_DATA,
      src: expectedSrc,
    });
    expect(areClipCamerasReady(new Map([["observation.images.top", readyVideo]]), clip, 2)).toBe(true);

    const staleSrcVideo = makeFakeVideo({
      readyState: VIDEO_READY_STATE_CURRENT_DATA,
      src: buildVersionedStreamUrl(clip.cameras[0].stream_url, 1),
    });
    expect(areClipCamerasReady(new Map([["observation.images.top", staleSrcVideo]]), clip, 2)).toBe(false);
  });

  it("derives summary flags, clip signatures, and hydrates compact resolved datasets", () => {
    const payload: ResolvedDatasetEpisodesResponse = {
      dataset_id: "ds-1",
      robot_type: "so101",
      fps: 30,
      video_stream_url_template: "/api/datasets/ds-1/videos/{camera_key}/{chunk_index}/{file_index}",
      cameras: [
        {
          key: "observation.images.top",
          label: "Top Cam",
          width: 640,
          height: 480,
          fps: 30,
          codec: "h264",
          pix_fmt: "yuv420p",
          is_depth_map: false,
        },
      ],
      state_info: null,
      action_info: null,
      history: {
        can_undo: false,
        can_redo: false,
        current_step: 0,
        total_steps: 0,
        current_action_label: null,
        undo_label: null,
        redo_label: null,
      },
      episodes: [
        {
          id: "ep-1",
          display_order: 0,
          episode_index: 0,
          length: 40,
          duration_s: 40 / 30,
          task_summary: "Pick up cube",
          is_deleted: false,
          clip_count: 1,
          is_trimmed: true,
          is_merged: false,
          is_edited: true,
          clip_boundaries: [0],
          clips: [
            {
              clip_index: 0,
              source_episode_id: "src-0",
              source_episode_index: 0,
              source_total_frames: 90,
              start_frame: 10,
              end_frame: 49,
              frame_count: 40,
              timeline_start_frame: 0,
              timeline_end_frame: 39,
              fps: 30,
              chunk_index: 0,
              file_index: 0,
              from_timestamp: 0.333,
              to_timestamp: 1.667,
              cameras: [
                {
                  camera_key: "observation.images.top",
                  chunk_index: 0,
                  file_index: 0,
                  from_timestamp: 0.333,
                  to_timestamp: 1.667,
                  source_from_timestamp: 0.0,
                  source_to_timestamp: 3.0,
                },
              ],
            },
          ],
        },
      ],
    };

    expect(
      expandStreamTemplate("/api/v/{camera_key}/{chunk_index}/{file_index}", "obs/cam", 1, 2),
    ).toBe("/api/v/obs%2Fcam/1/2");

    const hydrated = hydrateResolvedDataset(payload);
    expect(hydrated.summaries).toHaveLength(1);
    const detail = hydrated.detailsById.get("ep-1") as EpisodeDetail;
    expect(detail.clips[0].cameras[0].label).toBe("Top Cam");
    expect(detail.clips[0].cameras[0].stream_url).toBe(
      "/api/datasets/ds-1/videos/observation.images.top/0/0",
    );
    expect(getClipsSignature(detail.clips)).toBe("src-0:10-49");

    const summary = detailToEpisodeSummary(detail);
    expect(summary.is_edited).toBe(true);
    expect(summary.preview_start_frame).toBe(10);
    expect(summary.preview_source_episode_index).toBe(0);
  });
});
