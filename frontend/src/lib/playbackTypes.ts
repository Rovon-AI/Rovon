import type { EpisodeDetail, PlaybackRate } from "@/types/rovon";

export type FrameListener = (frame: number, totalFrames: number, fps: number) => void;

export interface PlaybackStatusSnapshot {
  isPlaying: boolean;
  activeClipIndex: number;
  isWaitingForSyncBarrier: boolean;
  playbackRate: PlaybackRate;
}

export type StatusListener = (snapshot: PlaybackStatusSnapshot) => void;

export const SERVER_STATUS_SNAPSHOT: PlaybackStatusSnapshot = Object.freeze({
  isPlaying: false,
  activeClipIndex: 0,
  isWaitingForSyncBarrier: false,
  playbackRate: 1,
});

export interface RegisteredVideoHandle {
  video: HTMLVideoElement;
  requestSeek: (targetTime: number) => void;
  hasPendingSeek: () => boolean;
  clearPendingSeek: () => void;
}

export interface SetEpisodeOptions {
  resetFrame?: boolean;
  preservePlayback?: boolean;
  trimStartOffset?: number;
  frameBeforeEdit?: number;
  suppressAutoPlay?: boolean;
  cacheVersion?: number;
}

export type EpisodePreviewRef = EpisodeDetail;
