import { getVideoStreamUrl } from "@/lib/api";
import type {
  EpisodeDetail,
  EpisodeSummary,
  PlaybackRate,
  ResolvedClip,
  ResolvedClipCamera,
} from "@/types/ticklab";

export const DEFAULT_FPS = 30;
// Small offset lands browser media decoders cleanly inside the target frame boundary.
export const FRAME_SEEK_EPSILON_S = 0.001;
// Guard keeps video currentTime inside [from_timestamp, to_timestamp) of a concatenated MP4.
export const SEGMENT_END_GUARD_S = 0.005;
export const DRIFT_CORRECTION_FRAMES = 1.5;
export const SEEK_SYNC_TOLERANCE_S = 0.002;
export const VIDEO_READY_STATE_METADATA = 1;
export const VIDEO_READY_STATE_CURRENT_DATA = 2;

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

export function applyAutoplayVideoAttributes(video: HTMLVideoElement): void {
  // Explicitly sync DOM properties & attributes before .play() because React's muted prop
  // alone can lag behind dynamic src/pool transitions under strict browser autoplay policies.
  video.muted = true;
  video.playsInline = true;
  video.setAttribute("muted", "");
  video.setAttribute("playsinline", "");
}

export async function safePlayVideo(
  video: HTMLVideoElement,
  playbackRate: PlaybackRate,
): Promise<boolean> {
  applyAutoplayVideoAttributes(video);
  video.playbackRate = playbackRate;
  try {
    const playPromise = video.play();
    if (playPromise !== undefined) {
      await playPromise;
    }
    return true;
  } catch {
    // Safely swallow AbortError / NotAllowedError during rapid episode switches.
    return false;
  }
}

export function playClipVideos(
  videoMap: Map<string, HTMLVideoElement>,
  clip: ResolvedClip | null,
  playbackRate: PlaybackRate,
): void {
  if (!clip) {
    return;
  }
  clip.cameras.forEach((cam) => {
    const video = videoMap.get(cam.camera_key);
    if (!video) {
      return;
    }
    void safePlayVideo(video, playbackRate);
  });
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

export function computeLiveFrameFromVideo(
  videoMap: Map<string, HTMLVideoElement>,
  clips: ResolvedClip[],
  fallbackFrame: number,
  isPlaying: boolean,
): number {
  if (clips.length === 0) {
    return 0;
  }
  const totalMaxFrame = Math.max(0, clips[clips.length - 1].timeline_end_frame);
  const clampedFallback = clampNumber(fallbackFrame, 0, totalMaxFrame);
  if (!isPlaying) {
    return clampedFallback;
  }

  const match = findActiveClip(clips, clampedFallback);
  if (!match || match.clip.cameras.length === 0) {
    return clampedFallback;
  }
  const masterCam = match.clip.cameras[0];
  const masterVideo = videoMap.get(masterCam.camera_key);
  if (!masterVideo || masterVideo.readyState < VIDEO_READY_STATE_METADATA || masterVideo.seeking) {
    return clampedFallback;
  }
  const fps = match.clip.fps > 0 ? match.clip.fps : DEFAULT_FPS;
  const elapsedS = masterVideo.currentTime - masterCam.from_timestamp;
  const localFrame = clampNumber(
    Math.round(elapsedS * fps),
    0,
    Math.max(0, match.clip.frame_count - 1),
  );
  return clampNumber(match.clip.timeline_start_frame + localFrame, 0, totalMaxFrame);
}

export function mapPhysicalTimeToClipsFrame(
  videoMap: Map<string, HTMLVideoElement>,
  clips: ResolvedClip[],
  fallbackFrame: number,
): number {
  if (clips.length === 0) {
    return 0;
  }
  const totalMaxFrame = Math.max(0, clips[clips.length - 1].timeline_end_frame);
  for (const clip of clips) {
    const masterCam = clip.cameras[0];
    if (!masterCam) {
      continue;
    }
    const masterVideo = videoMap.get(masterCam.camera_key);
    if (!masterVideo || masterVideo.readyState < VIDEO_READY_STATE_METADATA) {
      continue;
    }
    const t = masterVideo.currentTime;
    if (t >= masterCam.from_timestamp - FRAME_SEEK_EPSILON_S && t <= masterCam.to_timestamp + SEGMENT_END_GUARD_S) {
      const fps = clip.fps > 0 ? clip.fps : DEFAULT_FPS;
      const localFrame = clampNumber(
        Math.round((t - masterCam.from_timestamp) * fps),
        0,
        Math.max(0, clip.frame_count - 1),
      );
      return clampNumber(clip.timeline_start_frame + localFrame, 0, totalMaxFrame);
    }
  }
  return clampNumber(fallbackFrame, 0, totalMaxFrame);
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
    if (!video || video.readyState < VIDEO_READY_STATE_METADATA) {
      return;
    }
    const targetTime = computeClipCameraTime(cam, clampedLocal, clip.fps);
    if (Math.abs(video.currentTime - targetTime) > SEEK_SYNC_TOLERANCE_S) {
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
    if (!video || video.readyState < VIDEO_READY_STATE_CURRENT_DATA) {
      return false;
    }
    const expectedSrc = buildVersionedStreamUrl(cam.stream_url, cacheVersion);
    return video.getAttribute("src") === expectedSrc;
  });
}

export function detailToEpisodeSummary(detail: EpisodeDetail): EpisodeSummary {
  return {
    id: detail.id,
    dataset_id: detail.dataset_id,
    display_order: detail.display_order,
    episode_index: detail.episode_index,
    length: detail.length,
    duration_s: detail.duration_s,
    tasks: detail.tasks,
    task_summary: detail.task_summary,
    is_deleted: detail.is_deleted,
    clip_count: detail.clips.length,
    is_trimmed: detail.is_trimmed,
    is_merged: detail.is_merged,
    is_edited: detail.is_trimmed || detail.is_merged || detail.clips.length > 1,
  };
}
