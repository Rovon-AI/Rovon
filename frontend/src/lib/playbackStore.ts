import {
  applyAutoplayVideoAttributes,
  buildVersionedStreamUrl,
  clampNumber,
  computeClipCameraTime,
  computeLiveFrameFromVideo,
  DEFAULT_FPS,
  findActiveClip,
  mapPhysicalTimeToClipsFrame,
  pauseAllVideos,
  playClipVideos,
  SEGMENT_END_GUARD_S,
} from "@/lib/clipPlayback";
import {
  areCamerasSettled,
  evaluatePlaybackTick,
  requestClipVideosSeek,
  seekMatchingShardCameras,
} from "@/lib/playbackSync";
import {
  type FrameListener,
  type PlaybackStatusSnapshot,
  type RegisteredVideoHandle,
  SERVER_STATUS_SNAPSHOT,
  type SetEpisodeOptions,
  type StatusListener,
} from "@/lib/playbackTypes";
import type { EpisodeDetail, PlaybackRate } from "@/types/rovon";

export type {
  FrameListener,
  PlaybackStatusSnapshot,
  RegisteredVideoHandle,
  SetEpisodeOptions,
  StatusListener,
};

/**
 * External frame & playback state engine outside React's render tree.
 *
 * Why: Keeping 60fps `requestAnimationFrame` updates out of React `useState` eliminates
 * tree-wide re-renders during playback while coalescing seeks prevents browser decoder stalls.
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

  private readonly videoHandles = new Map<string, RegisteredVideoHandle>();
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

  getServerStatusSnapshot = (): PlaybackStatusSnapshot => SERVER_STATUS_SNAPSHOT;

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

  registerVideo = (cameraKey: string, handle: RegisteredVideoHandle): void => {
    this.videoHandles.set(cameraKey, handle);
    this.videoElements.set(cameraKey, handle.video);
    applyAutoplayVideoAttributes(handle.video);
    handle.video.playbackRate = this.playbackRate;
  };

  unregisterVideo = (cameraKey: string, video: HTMLVideoElement): void => {
    if (this.videoElements.get(cameraKey) === video) {
      this.videoHandles.delete(cameraKey);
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

  pauseForEpisodeSwitch = (): void => {
    this.stopRaf();
    pauseAllVideos(this.videoElements);
    this.videoHandles.forEach((handle) => handle.clearPendingSeek());
    this.pendingAutoPlay = false;
    this.isWaitingForSyncBarrier = false;
    this.isPlaying = false;
    this.emitStatus();
  };

  previewEpisodeMeta(detail: EpisodeDetail | null): void {
    this.episode = detail;
    this.currentFrame = 0;
    this.activeClipIndex = 0;
    this.emitFrame();
  }

  setEpisode(detail: EpisodeDetail | null, options?: SetEpisodeOptions): void {
    if (options?.cacheVersion !== undefined) {
      this.cacheVersion = options.cacheVersion;
    }

    if (!detail) {
      this.stopRaf();
      pauseAllVideos(this.videoElements);
      this.videoHandles.forEach((handle) => handle.clearPendingSeek());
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
    this.videoHandles.forEach((handle) => handle.clearPendingSeek());
    this.episode = detail;
    this.currentFrame = 0;
    this.activeClipIndex = 0;
    this.isPlaying = false;
    this.isWaitingForSyncBarrier = false;
    this.pendingAutoPlay = !options?.suppressAutoPlay && this.autoPlayEnabled;

    const firstClip = detail.clips[0];
    if (firstClip) {
      seekMatchingShardCameras(this.videoHandles, this.cacheVersion, firstClip, 0);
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
        requestClipVideosSeek(
          this.videoHandles,
          lastClip,
          Math.max(0, lastClip.frame_count - 1),
        );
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
          requestClipVideosSeek(this.videoHandles, firstClip, 0);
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
        seekMatchingShardCameras(
          this.videoHandles,
          this.cacheVersion,
          match.clip,
          match.localFrame,
        );
      }
    }

    this.emitStatus();
    this.emitFrame();
  }

  private tryCompletePendingPlaybackStart(): boolean {
    if (!this.episode || (!this.isWaitingForSyncBarrier && !this.pendingAutoPlay)) {
      return false;
    }
    const match = findActiveClip(this.episode.clips, this.currentFrame);
    if (
      !match ||
      !areCamerasSettled(this.videoHandles, this.videoElements, this.cacheVersion, match.clip)
    ) {
      return false;
    }

    const startLocalFrame = this.isWaitingForSyncBarrier ? match.localFrame : 0;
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
    const handle = this.videoHandles.get(cameraKey);
    if (!camSpec || !handle) {
      return;
    }

    const expectedUrl = buildVersionedStreamUrl(camSpec.stream_url, this.cacheVersion);
    if (expectedUrl !== streamUrl) {
      return;
    }

    applyAutoplayVideoAttributes(handle.video);
    handle.video.playbackRate = this.playbackRate;

    if (handle.video.seeking || handle.hasPendingSeek()) {
      return;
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
      seekMatchingShardCameras(
        this.videoHandles,
        this.cacheVersion,
        match.clip,
        match.localFrame,
      );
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
      requestClipVideosSeek(this.videoHandles, firstClip, 0);
      if (!areCamerasSettled(this.videoHandles, this.videoElements, this.cacheVersion, firstClip)) {
        this.isWaitingForSyncBarrier = true;
        this.isPlaying = false;
        this.emitStatus();
        this.emitFrame();
        return;
      }
      this.isPlaying = true;
      this.isWaitingForSyncBarrier = false;
      playClipVideos(this.videoElements, firstClip, this.playbackRate);
      this.startRaf();
      this.emitStatus();
      this.emitFrame();
      return;
    }

    if (
      !areCamerasSettled(
        this.videoHandles,
        this.videoElements,
        this.cacheVersion,
        currentMatch.clip,
      )
    ) {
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
    this.videoHandles.clear();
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

      const transition = evaluatePlaybackTick(
        this.episode,
        this.activeClipIndex,
        this.videoHandles,
        this.videoElements,
      );
      if (transition.kind === "stop") {
        this.rafId = null;
        return;
      }
      if (transition.kind === "continue") {
        this.currentFrame = transition.currentFrame;
        this.emitFrame();
        this.rafId = window.requestAnimationFrame(tick);
        return;
      }
      if (transition.kind === "same_shard_next") {
        // Same physical MP4 shard: seek directly via coalesced handle without stopping playback.
        this.activeClipIndex = transition.nextClipIndex;
        this.currentFrame = transition.currentFrame;
        requestClipVideosSeek(this.videoHandles, transition.nextClip, 0);
        this.emitStatus();
        this.emitFrame();
        this.rafId = window.requestAnimationFrame(tick);
        return;
      }
      if (transition.kind === "sync_barrier_next") {
        this.activeClipIndex = transition.nextClipIndex;
        this.currentFrame = transition.currentFrame;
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
      requestClipVideosSeek(
        this.videoHandles,
        transition.activeClip,
        Math.max(0, transition.activeClip.frame_count - 1),
      );
      this.currentFrame = transition.currentFrame;
      this.isPlaying = false;
      this.emitStatus();
      this.emitFrame();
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
