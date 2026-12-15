import {
  areClipCamerasReady,
  buildVersionedStreamUrl,
  clampNumber,
  computeClipCameraTime,
  DEFAULT_FPS,
  DRIFT_CORRECTION_FRAMES,
  SEGMENT_END_GUARD_S,
  VIDEO_READY_STATE_METADATA,
} from "@/lib/clipPlayback";
import type { RegisteredVideoHandle } from "@/lib/playbackTypes";
import type { EpisodeDetail, ResolvedClip } from "@/types/rovon";

export function requestClipVideosSeek(
  videoHandles: Map<string, RegisteredVideoHandle>,
  clip: ResolvedClip,
  localFrame: number,
): void {
  const clampedLocal = clampNumber(localFrame, 0, Math.max(0, clip.frame_count - 1));
  clip.cameras.forEach((cam) => {
    const handle = videoHandles.get(cam.camera_key);
    if (!handle || handle.video.readyState < VIDEO_READY_STATE_METADATA) {
      return;
    }
    const targetTime = computeClipCameraTime(cam, clampedLocal, clip.fps);
    handle.requestSeek(targetTime);
  });
}

export function seekMatchingShardCameras(
  videoHandles: Map<string, RegisteredVideoHandle>,
  cacheVersion: number,
  clip: ResolvedClip,
  localFrame: number,
): void {
  const clampedLocal = clampNumber(localFrame, 0, Math.max(0, clip.frame_count - 1));
  clip.cameras.forEach((cam) => {
    const handle = videoHandles.get(cam.camera_key);
    if (!handle) {
      return;
    }
    const expectedSrc = buildVersionedStreamUrl(cam.stream_url, cacheVersion);
    if (handle.video.getAttribute("src") !== expectedSrc) {
      return;
    }
    const targetTime = computeClipCameraTime(cam, clampedLocal, clip.fps);
    handle.requestSeek(targetTime);
  });
}

export function areCamerasSettled(
  videoHandles: Map<string, RegisteredVideoHandle>,
  videoElements: Map<string, HTMLVideoElement>,
  cacheVersion: number,
  clip: ResolvedClip,
): boolean {
  if (!areClipCamerasReady(videoElements, clip, cacheVersion)) {
    return false;
  }
  return clip.cameras.every((cam) => {
    const handle = videoHandles.get(cam.camera_key);
    return Boolean(handle && !handle.video.seeking && !handle.hasPendingSeek());
  });
}

export type TickTransitionResult =
  | { kind: "stop" }
  | { kind: "continue"; currentFrame: number }
  | { kind: "same_shard_next"; nextClipIndex: number; currentFrame: number; nextClip: ResolvedClip }
  | { kind: "sync_barrier_next"; nextClipIndex: number; currentFrame: number }
  | { kind: "ended"; currentFrame: number; activeClip: ResolvedClip };

export function evaluatePlaybackTick(
  episode: EpisodeDetail,
  activeClipIndex: number,
  videoHandles: Map<string, RegisteredVideoHandle>,
  videoElements: Map<string, HTMLVideoElement>,
): TickTransitionResult {
  const activeClip = episode.clips[activeClipIndex];
  const masterCam = activeClip?.cameras[0];
  const masterVideo = masterCam ? videoElements.get(masterCam.camera_key) : undefined;
  if (!activeClip || !masterCam || !masterVideo) {
    return { kind: "stop" };
  }

  const fps = activeClip.fps > 0 ? activeClip.fps : DEFAULT_FPS;
  const totalMaxFrame = Math.max(0, episode.length - 1);
  const maxEndTime = Math.max(
    masterCam.from_timestamp,
    masterCam.to_timestamp - SEGMENT_END_GUARD_S,
  );
  const driftToleranceS = DRIFT_CORRECTION_FRAMES / fps;

  const elapsedS = masterVideo.currentTime - masterCam.from_timestamp;
  const localFrame = clampNumber(
    Math.round(elapsedS * fps),
    0,
    Math.max(0, activeClip.frame_count - 1),
  );
  const liveGlobalFrame = activeClip.timeline_start_frame + localFrame;

  if (!masterVideo.seeking && (masterVideo.currentTime >= maxEndTime || masterVideo.ended)) {
    const nextClipIndex = activeClipIndex + 1;
    const nextClip = episode.clips[nextClipIndex];
    if (nextClip) {
      const allSameStreams = nextClip.cameras.every((nextCam) => {
        const prevCam = activeClip.cameras.find((c) => c.camera_key === nextCam.camera_key);
        return prevCam && prevCam.stream_url === nextCam.stream_url;
      });
      if (allSameStreams) {
        return {
          kind: "same_shard_next",
          nextClipIndex,
          currentFrame: nextClip.timeline_start_frame,
          nextClip,
        };
      }
      return {
        kind: "sync_barrier_next",
        nextClipIndex,
        currentFrame: nextClip.timeline_start_frame,
      };
    }

    return { kind: "ended", currentFrame: totalMaxFrame, activeClip };
  }

  activeClip.cameras.slice(1).forEach((cam) => {
    const secondaryHandle = videoHandles.get(cam.camera_key);
    if (!secondaryHandle || secondaryHandle.video.readyState < VIDEO_READY_STATE_METADATA) {
      return;
    }
    const expected = clampNumber(
      cam.from_timestamp + elapsedS,
      cam.from_timestamp,
      Math.max(cam.from_timestamp, cam.to_timestamp - SEGMENT_END_GUARD_S),
    );
    if (Math.abs(secondaryHandle.video.currentTime - expected) > driftToleranceS) {
      secondaryHandle.requestSeek(expected);
    }
  });

  return { kind: "continue", currentFrame: liveGlobalFrame };
}
