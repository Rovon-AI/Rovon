"use client";

import {
  applyAutoplayVideoAttributes,
  areClipCamerasReady,
  buildVersionedStreamUrl,
  clampNumber,
  computeClipCameraTime,
  computeLiveFrameFromVideo,
  DEFAULT_FPS,
  DRIFT_CORRECTION_FRAMES,
  findActiveClip,
  mapPhysicalTimeToClipsFrame,
  pauseAllVideos,
  playClipVideos,
  SEEK_SYNC_TOLERANCE_S,
  SEGMENT_END_GUARD_S,
  syncClipVideosToFrame,
  VIDEO_READY_STATE_METADATA,
} from "@/lib/clipPlayback";
import type { EpisodeDetail, PlaybackRate, ResolvedClip } from "@/types/ticklab";

export type FrameListener = (frame: number, totalFrames: number, fps: number) => void;

export interface PlaybackStatusSnapshot {
  isPlaying: boolean;
  activeClipIndex: number;
  isWaitingForSyncBarrier: boolean;
  playbackRate: PlaybackRate;
}

export type StatusListener = (snapshot: PlaybackStatusSnapshot) => void;

export interface SetEpisodeOptions {
  resetFrame?: boolean;
  preservePlayback?: boolean;
  trimStartOffset?: number;
  frameBeforeEdit?: number;
  suppressAutoPlay?: boolean;
  cacheVersion?: number;
}

/**
 * External frame & playback state engine outside React's render tree.
 *
 * Why: Keeping 60fps `requestAnimationFrame` updates out of React `useState` eliminates
 * tree-wide re-renders during playback; TimelineControls and TelemetryGraph subscribe to
 * direct callbacks to mutate DOM/Canvas styles at native display refresh rates.
 */
export class PlaybackStore {
  private episode: EpisodeDetail | null = null;
  private currentFrame = 0;
  private activeClipIndex = 0;
  private isPlaying = false;
  private isWaitingForSyncBarrier = false;
  private playbackRate: PlaybackRate = 1;
  private cacheVersion = 0;
  private autoPlayEnabled = true;
  private pendingAutoPlay = false;

  private readonly videoElements = new Map<string, HTMLVideoElement>();
  private readonly frameListeners = new Set<FrameListener>();
  private readonly statusListeners = new Set<StatusListener>();
  private rafId: number | null = null;

  private statusSnapshot: PlaybackStatusSnapshot = {
    isPlaying: false,
    activeClipIndex: 0,
    isWaitingForSyncBarrier: false,
    playbackRate: 1,
  };

  subscribeFrame = (listener: FrameListener): (() => void) => {
    this.frameListeners.add(listener);
    listener(this.currentFrame, this.episode?.length ?? 0, this.getEffectiveFps());
    return () => {
      this.frameListeners.delete(listener);
    };
  };

  subscribeStatus = (listener: StatusListener): (() => void) => {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  };

  getStatusSnapshot = (): PlaybackStatusSnapshot => this.statusSnapshot;

  getEpisode(): EpisodeDetail | null {
    return this.episode;
  }

  getCurrentFrame(): number {
    return this.currentFrame;
  }

  getLiveFrame(): number {
    if (!this.isPlaying || !this.episode || this.episode.clips.length === 0) {
      return this.currentFrame;
    }
    const live = computeLiveFrameFromVideo(
      this.videoElements,
      this.episode.clips,
      this.currentFrame,
      true,
    );
    this.currentFrame = live;
    return live;
  }

  getExpectedTimeForCamera(cameraKey: string): number | null {
    if (!this.episode || this.episode.clips.length === 0) {
      return null;
    }
    const match = findActiveClip(this.episode.clips, this.currentFrame);
    if (!match) {
      return null;
    }
    const camSpec = match.clip.cameras.find((c) => c.camera_key === cameraKey);
    if (!camSpec) {
      return null;
    }
    return computeClipCameraTime(camSpec, match.localFrame, match.clip.fps);
  }

  registerVideo = (cameraKey: string, video: HTMLVideoElement): void => {
    this.videoElements.set(cameraKey, video);
    applyAutoplayVideoAttributes(video);
    video.playbackRate = this.playbackRate;
  };

  unregisterVideo = (cameraKey: string, video: HTMLVideoElement): void => {
    if (this.videoElements.get(cameraKey) === video) {
      this.videoElements.delete(cameraKey);
    }
  };

  setAutoPlayEnabled(enabled: boolean): void {
    this.autoPlayEnabled = enabled;
  }

  setPlaybackRate = (rate: PlaybackRate): void => {
    if (this.playbackRate === rate) {
      return;
    }
    this.playbackRate = rate;
    this.videoElements.forEach((video) => {
      video.playbackRate = rate;
    });
    this.emitStatus();
  };

  setEpisode(detail: EpisodeDetail | null, options?: SetEpisodeOptions): void {
    if (options?.cacheVersion !== undefined) {
      this.cacheVersion = options.cacheVersion;
    }

    if (!detail) {
      this.stopRaf();
      pauseAllVideos(this.videoElements);
      this.episode = null;
      this.currentFrame = 0;
      this.activeClipIndex = 0;
      this.isPlaying = false;
      this.isWaitingForSyncBarrier = false;
      this.pendingAutoPlay = false;
      this.emitStatus();
      this.emitFrame();
      return;
    }

    if (options?.preservePlayback && this.episode?.id === detail.id) {
      this.applyInPlaceEpisodeUpdate(detail, options);
      return;
    }

    this.stopRaf();
    pauseAllVideos(this.videoElements);
    this.episode = detail;
    this.currentFrame = 0;
    this.activeClipIndex = 0;
    this.isPlaying = false;
    this.isWaitingForSyncBarrier = false;
    this.pendingAutoPlay = !options?.suppressAutoPlay && this.autoPlayEnabled;

    const firstClip = detail.clips[0];
    if (firstClip) {
      this.seekMatchingShardCameras(firstClip, 0);
      this.tryCompletePendingPlaybackStart();
    }

    this.emitStatus();
    this.emitFrame();
  }

  private applyInPlaceEpisodeUpdate(detail: EpisodeDetail, options: SetEpisodeOptions): void {
    const wasPlaying = this.isPlaying;
    const prevFrame = options.frameBeforeEdit ?? this.getLiveFrame();
    const trimOffset = options.trimStartOffset ?? 0;
    this.episode = detail;

    const newMaxFrame = Math.max(0, detail.length - 1);
    const firstClip = detail.clips[0];
    const lastClip = detail.clips[detail.clips.length - 1];

    if (wasPlaying && firstClip && lastClip) {
      const masterCam = lastClip.cameras[0];
      const masterVideo = masterCam ? this.videoElements.get(masterCam.camera_key) : undefined;
      const lastEndGuard = masterCam
        ? Math.max(masterCam.from_timestamp, masterCam.to_timestamp - SEGMENT_END_GUARD_S)
        : Infinity;

      if (masterVideo && masterVideo.currentTime >= lastEndGuard) {
        this.stopRaf();
        pauseAllVideos(this.videoElements);
        syncClipVideosToFrame(this.videoElements, lastClip, Math.max(0, lastClip.frame_count - 1));
        this.currentFrame = newMaxFrame;
        this.activeClipIndex = Math.max(0, detail.clips.length - 1);
        this.isPlaying = false;
      } else {
        const fallbackMapped = clampNumber(prevFrame - trimOffset, 0, newMaxFrame);
        const mappedFrame = mapPhysicalTimeToClipsFrame(
          this.videoElements,
          detail.clips,
          fallbackMapped,
        );
        const firstCam = firstClip.cameras[0];
        const firstVideo = firstCam ? this.videoElements.get(firstCam.camera_key) : undefined;
        if (firstVideo && firstCam && firstVideo.currentTime < firstCam.from_timestamp) {
          syncClipVideosToFrame(this.videoElements, firstClip, 0);
        }
        const match = findActiveClip(detail.clips, mappedFrame);
        this.currentFrame = mappedFrame;
        this.activeClipIndex = match?.clipIndex ?? 0;
        this.isPlaying = true;
        this.startRaf();
      }
    } else {
      const nextFrame = options.resetFrame
        ? 0
        : clampNumber(prevFrame - trimOffset, 0, newMaxFrame);
      const match = findActiveClip(detail.clips, nextFrame);
      this.currentFrame = nextFrame;
      this.activeClipIndex = match?.clipIndex ?? 0;
      if (match) {
        this.seekMatchingShardCameras(match.clip, match.localFrame);
      }
    }

    this.emitStatus();
    this.emitFrame();
  }

  private seekMatchingShardCameras(clip: ResolvedClip, localFrame: number): void {
    const clampedLocal = clampNumber(localFrame, 0, Math.max(0, clip.frame_count - 1));
    clip.cameras.forEach((cam) => {
      const video = this.videoElements.get(cam.camera_key);
      if (!video || video.readyState < VIDEO_READY_STATE_METADATA) {
        return;
      }
      const expectedSrc = buildVersionedStreamUrl(cam.stream_url, this.cacheVersion);
      if (video.getAttribute("src") !== expectedSrc) {
        return;
      }
      const targetTime = computeClipCameraTime(cam, clampedLocal, clip.fps);
      if (Math.abs(video.currentTime - targetTime) > SEEK_SYNC_TOLERANCE_S) {
        video.currentTime = targetTime;
      }
    });
  }

  private areCamerasSettled(clip: ResolvedClip): boolean {
    if (!areClipCamerasReady(this.videoElements, clip, this.cacheVersion)) {
      return false;
    }
    return clip.cameras.every((cam) => {
      const video = this.videoElements.get(cam.camera_key);
      return Boolean(video && !video.seeking);
    });
  }

  private tryCompletePendingPlaybackStart(): boolean {
    if (!this.episode || (!this.isWaitingForSyncBarrier && !this.pendingAutoPlay)) {
      return false;
    }
    const match = findActiveClip(this.episode.clips, this.currentFrame);
    if (!match || !this.areCamerasSettled(match.clip)) {
      return false;
    }

    const startLocalFrame = this.isWaitingForSyncBarrier ? match.localFrame : 0;
    syncClipVideosToFrame(this.videoElements, match.clip, startLocalFrame);
    this.isWaitingForSyncBarrier = false;
    this.pendingAutoPlay = false;
    this.activeClipIndex = match.clipIndex;
    this.currentFrame = match.clip.timeline_start_frame + startLocalFrame;
    this.isPlaying = true;
    playClipVideos(this.videoElements, match.clip, this.playbackRate);
    this.startRaf();
    this.emitStatus();
    this.emitFrame();
    return true;
  }

  handleCameraReady = (cameraKey: string, streamUrl: string): void => {
    if (!this.episode) {
      return;
    }
    const match = findActiveClip(this.episode.clips, this.currentFrame);
    if (!match) {
      return;
    }
    const camSpec = match.clip.cameras.find((c) => c.camera_key === cameraKey);
    const video = this.videoElements.get(cameraKey);
    if (!camSpec || !video) {
      return;
    }

    const expectedUrl = buildVersionedStreamUrl(camSpec.stream_url, this.cacheVersion);
    if (expectedUrl !== streamUrl) {
      return;
    }

    applyAutoplayVideoAttributes(video);
    video.playbackRate = this.playbackRate;

    if (
      (!this.isPlaying || this.isWaitingForSyncBarrier || this.pendingAutoPlay) &&
      !video.seeking
    ) {
      const targetTime = computeClipCameraTime(camSpec, match.localFrame, match.clip.fps);
      if (Math.abs(video.currentTime - targetTime) > SEEK_SYNC_TOLERANCE_S) {
        video.currentTime = targetTime;
        return;
      }
    }

    this.tryCompletePendingPlaybackStart();
  };

  seekToFrame = (frameIndex: number): void => {
    if (!this.episode || this.episode.clips.length === 0) {
      return;
    }
    this.stopRaf();
    pauseAllVideos(this.videoElements);
    this.pendingAutoPlay = false;
    this.isWaitingForSyncBarrier = false;
    this.isPlaying = false;

    const clamped = clampNumber(frameIndex, 0, Math.max(0, this.episode.length - 1));
    const match = findActiveClip(this.episode.clips, clamped);
    this.currentFrame = clamped;
    this.activeClipIndex = match?.clipIndex ?? 0;

    if (match) {
      this.seekMatchingShardCameras(match.clip, match.localFrame);
    }

    this.emitStatus();
    this.emitFrame();
  };

  stepFrame = (delta: number): void => {
    this.seekToFrame(this.getLiveFrame() + delta);
  };

  play = (): void => {
    if (!this.episode || this.episode.clips.length === 0) {
      return;
    }
    this.pendingAutoPlay = false;

    const totalMaxFrame = Math.max(0, this.episode.length - 1);
    const currentMatch = findActiveClip(this.episode.clips, this.currentFrame);
    if (!currentMatch) {
      return;
    }

    if (
      this.currentFrame >= totalMaxFrame &&
      currentMatch.clipIndex === this.episode.clips.length - 1
    ) {
      if (totalMaxFrame <= 0) {
        return;
      }
      const firstClip = this.episode.clips[0];
      this.currentFrame = 0;
      this.activeClipIndex = 0;
      if (!areClipCamerasReady(this.videoElements, firstClip, this.cacheVersion)) {
        this.isWaitingForSyncBarrier = true;
        this.isPlaying = false;
        this.emitStatus();
        this.emitFrame();
        return;
      }
      syncClipVideosToFrame(this.videoElements, firstClip, 0);
      this.isPlaying = true;
      this.isWaitingForSyncBarrier = false;
      playClipVideos(this.videoElements, firstClip, this.playbackRate);
      this.startRaf();
      this.emitStatus();
      this.emitFrame();
      return;
    }

    if (!areClipCamerasReady(this.videoElements, currentMatch.clip, this.cacheVersion)) {
      this.isWaitingForSyncBarrier = true;
      this.isPlaying = false;
      this.emitStatus();
      return;
    }

    this.activeClipIndex = currentMatch.clipIndex;
    this.isWaitingForSyncBarrier = false;
    this.isPlaying = true;
    playClipVideos(this.videoElements, currentMatch.clip, this.playbackRate);
    this.startRaf();
    this.emitStatus();
  };

  pause = (): void => {
    const live = this.getLiveFrame();
    this.stopRaf();
    pauseAllVideos(this.videoElements);
    this.pendingAutoPlay = false;
    this.isWaitingForSyncBarrier = false;
    this.isPlaying = false;
    this.currentFrame = live;
    this.emitStatus();
    this.emitFrame();
  };

  togglePlay = (): void => {
    if (!this.episode) {
      return;
    }
    if (this.isPlaying || this.isWaitingForSyncBarrier) {
      this.pause();
    } else {
      this.play();
    }
  };

  destroy(): void {
    this.stopRaf();
    pauseAllVideos(this.videoElements);
    this.frameListeners.clear();
    this.statusListeners.clear();
    this.videoElements.clear();
  }

  private getEffectiveFps(): number {
    const clip = this.episode?.clips[this.activeClipIndex] ?? this.episode?.clips[0];
    if (clip && clip.fps > 0) {
      return clip.fps;
    }
    if (this.episode && this.episode.fps > 0) {
      return this.episode.fps;
    }
    return DEFAULT_FPS;
  }

  private startRaf(): void {
    this.stopRaf();
    if (typeof window === "undefined") {
      return;
    }
    const tick = () => {
      if (!this.isPlaying || this.isWaitingForSyncBarrier || !this.episode) {
        this.rafId = null;
        return;
      }

      const activeClip = this.episode.clips[this.activeClipIndex];
      const masterCam = activeClip?.cameras[0];
      const masterVideo = masterCam ? this.videoElements.get(masterCam.camera_key) : undefined;
      if (!activeClip || !masterCam || !masterVideo) {
        this.rafId = null;
        return;
      }

      const fps = activeClip.fps > 0 ? activeClip.fps : DEFAULT_FPS;
      const totalMaxFrame = Math.max(0, this.episode.length - 1);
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
      this.currentFrame = liveGlobalFrame;
      this.emitFrame();

      if (
        !masterVideo.seeking &&
        (masterVideo.currentTime >= maxEndTime || masterVideo.ended)
      ) {
        const nextClipIndex = this.activeClipIndex + 1;
        const nextClip = this.episode.clips[nextClipIndex];
        if (nextClip) {
          const allSameStreams = nextClip.cameras.every((nextCam) => {
            const prevCam = activeClip.cameras.find((c) => c.camera_key === nextCam.camera_key);
            return prevCam && prevCam.stream_url === nextCam.stream_url;
          });
          this.activeClipIndex = nextClipIndex;
          this.currentFrame = nextClip.timeline_start_frame;

          if (allSameStreams) {
            // Same physical MP4 shard: seek directly at 0ms without interrupting play state.
            syncClipVideosToFrame(this.videoElements, nextClip, 0);
            this.emitStatus();
            this.emitFrame();
            this.rafId = window.requestAnimationFrame(tick);
            return;
          }

          this.stopRaf();
          pauseAllVideos(this.videoElements);
          this.isWaitingForSyncBarrier = true;
          this.isPlaying = false;
          this.emitStatus();
          this.emitFrame();
          return;
        }

        this.stopRaf();
        pauseAllVideos(this.videoElements);
        syncClipVideosToFrame(
          this.videoElements,
          activeClip,
          Math.max(0, activeClip.frame_count - 1),
        );
        this.currentFrame = totalMaxFrame;
        this.isPlaying = false;
        this.emitStatus();
        this.emitFrame();
        return;
      }

      activeClip.cameras.slice(1).forEach((cam) => {
        const secondary = this.videoElements.get(cam.camera_key);
        if (!secondary || secondary.readyState < VIDEO_READY_STATE_METADATA) {
          return;
        }
        const expected = clampNumber(
          cam.from_timestamp + elapsedS,
          cam.from_timestamp,
          Math.max(cam.from_timestamp, cam.to_timestamp - SEGMENT_END_GUARD_S),
        );
        if (Math.abs(secondary.currentTime - expected) > driftToleranceS) {
          secondary.currentTime = expected;
        }
      });

      this.rafId = window.requestAnimationFrame(tick);
    };

    this.rafId = window.requestAnimationFrame(tick);
  }

  private stopRaf(): void {
    if (this.rafId !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private emitFrame(): void {
    const totalFrames = this.episode?.length ?? 0;
    const fps = this.getEffectiveFps();
    this.frameListeners.forEach((listener) => {
      listener(this.currentFrame, totalFrames, fps);
    });
  }

  private emitStatus(): void {
    const prev = this.statusSnapshot;
    if (
      prev.isPlaying === this.isPlaying &&
      prev.activeClipIndex === this.activeClipIndex &&
      prev.isWaitingForSyncBarrier === this.isWaitingForSyncBarrier &&
      prev.playbackRate === this.playbackRate
    ) {
      return;
    }
    this.statusSnapshot = {
      isPlaying: this.isPlaying,
      activeClipIndex: this.activeClipIndex,
      isWaitingForSyncBarrier: this.isWaitingForSyncBarrier,
      playbackRate: this.playbackRate,
    };
    this.statusListeners.forEach((listener) => {
      listener(this.statusSnapshot);
    });
  }
}
