import { getVideoStreamUrl } from "@/lib/api";
import type { ResolvedClip, ResolvedClipCamera } from "@/types/ticklab";

export const DEFAULT_FPS = 30;
// Small offset lands browser media decoders cleanly inside the target frame boundary.
export const FRAME_SEEK_EPSILON_S = 0.001;
// Guard keeps video currentTime inside [from_timestamp, to_timestamp) of a concatenated MP4.
export const SEGMENT_END_GUARD_S = 0.005;
export const DRIFT_CORRECTION_FRAMES = 1.5;

export interface ActiveClipMatch {
  clipIndex: number;
  clip: ResolvedClip;
  localFrame: number;
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function buildVersionedStreamUrl(streamPath: string, cacheVersion: number): string {
  const baseUrl = getVideoStreamUrl(streamPath);
  if (cacheVersion <= 0) {
    return baseUrl;
  }
  const separator = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${separator}v=${cacheVersion}`;
}

export function findActiveClip(
  clips: ResolvedClip[],
  globalFrame: number,
): ActiveClipMatch | null {
  if (clips.length === 0) {
    return null;
  }
  const lastClip = clips[clips.length - 1];
  const clampedGlobal = clampNumber(globalFrame, 0, Math.max(0, lastClip.timeline_end_frame));

  for (let idx = 0; idx < clips.length; idx += 1) {
    const clip = clips[idx];
    if (clampedGlobal >= clip.timeline_start_frame && clampedGlobal <= clip.timeline_end_frame) {
      return {
        clipIndex: idx,
        clip,
        localFrame: clampedGlobal - clip.timeline_start_frame,
      };
    }
  }
  return {
    clipIndex: 0,
    clip: clips[0],
    localFrame: 0,
  };
}

export function computeClipCameraTime(
  camera: ResolvedClipCamera,
  localFrame: number,
  fps: number,
): number {
  const safeFps = fps > 0 ? fps : DEFAULT_FPS;
  const minTime = camera.from_timestamp;
  const maxTime = Math.max(minTime, camera.to_timestamp - SEGMENT_END_GUARD_S);
  const target = camera.from_timestamp + localFrame / safeFps + FRAME_SEEK_EPSILON_S;
  return clampNumber(target, minTime, maxTime);
}

export function syncClipVideosToFrame(
  videoMap: Map<string, HTMLVideoElement>,
  clip: ResolvedClip | null,
  localFrame: number,
): void {
  if (!clip) {
    return;
  }
  const clampedLocal = clampNumber(localFrame, 0, Math.max(0, clip.frame_count - 1));
  clip.cameras.forEach((cam) => {
    const video = videoMap.get(cam.camera_key);
    if (!video || video.readyState < 1) {
      return;
    }
    const targetTime = computeClipCameraTime(cam, clampedLocal, clip.fps);
    if (Math.abs(video.currentTime - targetTime) > 0.002) {
      video.currentTime = targetTime;
    }
  });
}

export function pauseAllVideos(videoMap: Map<string, HTMLVideoElement>): void {
  videoMap.forEach((video) => {
    if (!video.paused) {
      video.pause();
    }
  });
}

export function areClipCamerasReady(
  videoMap: Map<string, HTMLVideoElement>,
  clip: ResolvedClip,
  cacheVersion: number,
): boolean {
  if (clip.cameras.length === 0) {
    return false;
  }
  return clip.cameras.every((cam) => {
    const video = videoMap.get(cam.camera_key);
    if (!video || video.readyState < 2) {
      return false;
    }
    const expectedSrc = buildVersionedStreamUrl(cam.stream_url, cacheVersion);
    return video.getAttribute("src") === expectedSrc;
  });
}
