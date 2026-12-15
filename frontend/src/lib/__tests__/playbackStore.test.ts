import { describe, expect, it, vi } from "vitest";
import { PlaybackStore } from "../playbackStore";
import type { EpisodeDetail, ResolvedClip } from "@/types/rovon";

function makeClip(overrides: Partial<ResolvedClip> = {}): ResolvedClip {
  return {
    clip_index: 0,
    source_episode_id: "src-0",
    source_episode_index: 0,
    source_total_frames: 60,
    start_frame: 0,
    end_frame: 29,
    frame_count: 30,
    timeline_start_frame: 0,
    timeline_end_frame: 29,
    fps: 30,
    chunk_index: 0,
    file_index: 0,
    from_timestamp: 0,
    to_timestamp: 1,
    cameras: [
      {
        camera_key: "top",
        label: "Top",
        chunk_index: 0,
        file_index: 0,
        relative_path: "videos/top/0.mp4",
        from_timestamp: 0,
        to_timestamp: 1,
        source_from_timestamp: 0,
        source_to_timestamp: 2,
        width: 640,
        height: 480,
        fps: 30,
        codec: "h264",
        stream_url: "/api/datasets/ds-1/videos/top/0/0",
      },
    ],
    ...overrides,
  };
}

function makeEpisode(clips: ResolvedClip[] = [makeClip()], id = "ep-1"): EpisodeDetail {
  const length = clips.reduce((sum, clip) => sum + clip.frame_count, 0);
  return {
    id,
    dataset_id: "ds-1",
    sort_key: "a0",
    version: 1,
    display_order: 0,
    episode_index: 0,
    robot_type: "so101",
    fps: 30,
    length,
    duration_s: length / 30,
    tasks: ["Pick cube"],
    task_summary: "Pick cube",
    is_deleted: false,
    clips,
    clip_boundaries: clips.slice(1).map((clip) => clip.timeline_start_frame),
    is_trimmed: false,
    is_merged: clips.length > 1,
    cameras: [],
    state_info: null,
    action_info: null,
    parquet_columns: [],
    preview_rows: [],
    history: {
      can_undo: false,
      can_redo: false,
      current_step: 0,
      total_steps: 0,
      current_action_label: null,
      undo_label: null,
      redo_label: null,
    },
    updated_at: null,
    updated_by_user: null,
  };
}

function makeMockVideo(streamUrl: string, readyState = 4) {
  let currentTime = 0;
  let paused = true;
  return {
    readyState,
    seeking: false,
    paused,
    playbackRate: 1,
    get currentTime() {
      return currentTime;
    },
    set currentTime(val: number) {
      currentTime = val;
    },
    getAttribute: (name: string) => (name === "src" ? streamUrl : null),
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    load: vi.fn(),
    pause: vi.fn(() => {
      paused = true;
    }),
    play: vi.fn(async () => {
      paused = false;
    }),
  } as unknown as HTMLVideoElement;
}

describe("PlaybackStore", () => {
  it("subscribes to frame and status updates and resets when cleared", () => {
    const store = new PlaybackStore();
    const frameEvents: Array<[number, number, number]> = [];
    const statusSnapshots: number[] = [];

    const unsubFrame = store.subscribeFrame((frame, total, fps) => {
      frameEvents.push([frame, total, fps]);
    });
    const unsubStatus = store.subscribeStatus(() => {
      statusSnapshots.push(store.getStatusSnapshot().activeClipIndex);
    });

    expect(frameEvents).toEqual([[0, 0, 30]]);
    expect(store.getServerStatusSnapshot().isPlaying).toBe(false);

    store.setEpisode(makeEpisode(), { suppressAutoPlay: true });
    expect(store.getEpisode()?.id).toBe("ep-1");
    expect(frameEvents.at(-1)).toEqual([0, 30, 30]);
    store.setPlaybackRate(2);
    expect(statusSnapshots.length).toBeGreaterThan(0);

    store.setEpisode(null);
    expect(store.getEpisode()).toBeNull();
    expect(store.getCurrentFrame()).toBe(0);

    unsubFrame();
    unsubStatus();
    store.destroy();
  });

  it("seeks across multi-clip boundaries, clamps bounds, and computes expected camera time", () => {
    const store = new PlaybackStore();
    const clip0 = makeClip({
      clip_index: 0,
      timeline_start_frame: 0,
      timeline_end_frame: 29,
      frame_count: 30,
    });
    const clip1 = makeClip({
      clip_index: 1,
      timeline_start_frame: 30,
      timeline_end_frame: 59,
      frame_count: 30,
      cameras: [
        {
          ...clip0.cameras[0],
          from_timestamp: 4,
          to_timestamp: 5,
        },
      ],
    });
    const video = makeMockVideo("/api/datasets/ds-1/videos/top/0/0");
    const requestSeek = vi.fn();
    store.registerVideo("top", {
      video,
      requestSeek,
      hasPendingSeek: () => false,
      clearPendingSeek: vi.fn(),
    });

    store.setEpisode(makeEpisode([clip0, clip1]), { suppressAutoPlay: true });
    store.seekToFrame(45);
    expect(store.getCurrentFrame()).toBe(45);
    expect(store.getStatusSnapshot().activeClipIndex).toBe(1);
    expect(store.getExpectedTimeForCamera("top")).toBeCloseTo(4.501, 4);
    expect(store.getExpectedTimeForCamera("missing")).toBeNull();
    expect(requestSeek).toHaveBeenCalled();

    store.stepFrame(100);
    expect(store.getCurrentFrame()).toBe(59);
    store.stepFrame(-200);
    expect(store.getCurrentFrame()).toBe(0);
    store.destroy();
  });

  it("preserves and clamps frame position on in-place episode trim updates", () => {
    const store = new PlaybackStore();
    store.setEpisode(makeEpisode([makeClip({ frame_count: 30 })]), { suppressAutoPlay: true });
    store.seekToFrame(20);

    const trimmedClip = makeClip({ start_frame: 5, end_frame: 14, frame_count: 10, timeline_end_frame: 9 });
    store.setEpisode(makeEpisode([trimmedClip]), {
      preservePlayback: true,
      trimStartOffset: 5,
    });

    expect(store.getCurrentFrame()).toBe(9);
    expect(store.getStatusSnapshot().activeClipIndex).toBe(0);
    store.destroy();
  });

  it("handles playback rate changes, sync barrier, play/pause, and togglePlay", () => {
    const store = new PlaybackStore();
    const unreadyVideo = makeMockVideo("/api/datasets/ds-1/videos/top/0/0", 1);
    store.registerVideo("top", {
      video: unreadyVideo,
      requestSeek: vi.fn(),
      hasPendingSeek: () => false,
      clearPendingSeek: vi.fn(),
    });

    store.setAutoPlayEnabled(false);
    store.setEpisode(makeEpisode(), { suppressAutoPlay: true });
    store.setPlaybackRate(1.5);
    expect(store.getStatusSnapshot().playbackRate).toBe(1.5);
    expect(unreadyVideo.playbackRate).toBe(1.5);

    // Unready video triggers sync barrier instead of immediate playback.
    store.play();
    expect(store.getStatusSnapshot().isWaitingForSyncBarrier).toBe(true);
    expect(store.getStatusSnapshot().isPlaying).toBe(false);

    // Toggle while waiting cancels the barrier.
    store.togglePlay();
    expect(store.getStatusSnapshot().isWaitingForSyncBarrier).toBe(false);
    expect(store.getStatusSnapshot().isPlaying).toBe(false);

    // Mark video ready -> play starts immediately.
    Object.defineProperty(unreadyVideo, "readyState", { value: 4, configurable: true });
    store.play();
    expect(store.getStatusSnapshot().isWaitingForSyncBarrier).toBe(false);
    expect(store.getStatusSnapshot().isPlaying).toBe(true);

    store.pause();
    expect(store.getStatusSnapshot().isPlaying).toBe(false);
    store.destroy();
  });
});
