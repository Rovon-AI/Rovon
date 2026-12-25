import {
  DEMO_DISPLAY_NAME,
  DEMO_MANIFEST_URL,
  DEMO_STORAGE_KEY,
  DEMO_TEAM_ID,
  DEMO_TEAM_NAME,
  DEMO_USER_ID,
  DEMO_USERNAME,
} from "@/demo/isDemoMode";
import type {
  DemoClipState,
  DemoCuratedEpisodeState,
  DemoDatasetRuntimeState,
  DemoManifestDataset,
  DemoManifestEpisode,
  DemoManifestFile,
  DemoPersistedState,
  DemoPreviewPayload,
  DemoTelemetryPayload,
} from "@/demo/demoTypes";
import { ApiError } from "@/lib/api/client";
import type {
  CameraInfo,
  DatasetSummary,
  EditHistoryState,
  EditMutationResult,
  EpisodeDetail,
  EpisodeEditorSummary,
  EpisodeStatusResult,
  EpisodeSummary,
  EpisodeTelemetryResponse,
  EpisodeVideoSegment,
  PaginatedDatasetEpisodesResponse,
  ParquetPreviewResponse,
  ResolvedClip,
  ResolvedClipCamera,
  ResolvedDatasetEpisodeItem,
  ResolvedDatasetEpisodesResponse,
  SubtaskItem,
} from "@/types/rovon";

const MAX_UNDO_HISTORY = 50;
const DEMO_SCHEMA_VERSION = 1;
const MIN_SPLIT_GAP_FRAMES = 1;

const DEMO_EDITOR_SUMMARY: EpisodeEditorSummary = {
  user_id: DEMO_USER_ID,
  username: DEMO_USERNAME,
  display_name: DEMO_DISPLAY_NAME,
  avatar_url: null,
};

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function nowIso(): string {
  return new Date().toISOString();
}

function buildSortKey(displayOrder: number): string {
  return String(Math.max(0, displayOrder)).padStart(10, "0");
}

function safeReadLocalStorage(key: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteLocalStorage(key: string, value: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore quota or private-mode restrictions; in-memory state stays intact.
  }
}

function safeRemoveLocalStorage(key: string): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage access errors.
  }
}

function isValidClipState(raw: unknown): raw is DemoClipState {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.source_episode_id === "string" &&
    obj.source_episode_id.length > 0 &&
    typeof obj.start_frame === "number" &&
    Number.isInteger(obj.start_frame) &&
    obj.start_frame >= 0 &&
    typeof obj.end_frame === "number" &&
    Number.isInteger(obj.end_frame) &&
    obj.end_frame >= obj.start_frame
  );
}

function isValidSubtask(raw: unknown): raw is SubtaskItem {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    obj.id.length > 0 &&
    typeof obj.start_frame === "number" &&
    Number.isInteger(obj.start_frame) &&
    obj.start_frame >= 0 &&
    typeof obj.end_frame === "number" &&
    Number.isInteger(obj.end_frame) &&
    obj.end_frame >= obj.start_frame &&
    typeof obj.label === "string"
  );
}

function isValidCuratedEpisode(raw: unknown): raw is DemoCuratedEpisodeState {
  if (!raw || typeof raw !== "object") return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.id === "string" &&
    typeof obj.dataset_id === "string" &&
    typeof obj.episode_index === "number" &&
    Number.isInteger(obj.episode_index) &&
    typeof obj.display_order === "number" &&
    typeof obj.version === "number" &&
    typeof obj.is_deleted === "boolean" &&
    Array.isArray(obj.tasks) &&
    obj.tasks.every((t) => typeof t === "string") &&
    Array.isArray(obj.clips) &&
    obj.clips.length > 0 &&
    obj.clips.every(isValidClipState) &&
    Array.isArray(obj.subtasks) &&
    obj.subtasks.every(isValidSubtask) &&
    typeof obj.updated_at === "string"
  );
}

export function validatePersistedDemoState(raw: unknown): DemoPersistedState | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema_version !== DEMO_SCHEMA_VERSION) return null;
  if (typeof obj.saved_at !== "string") return null;
  if (!obj.datasets || typeof obj.datasets !== "object" || Array.isArray(obj.datasets)) {
    return null;
  }

  const datasets = obj.datasets as Record<string, unknown>;
  for (const [datasetId, dsRaw] of Object.entries(datasets)) {
    if (!dsRaw || typeof dsRaw !== "object") return null;
    const ds = dsRaw as Record<string, unknown>;
    if (ds.dataset_id !== datasetId) return null;
    if (!Array.isArray(ds.episodes) || !ds.episodes.every(isValidCuratedEpisode)) return null;
    if (!Array.isArray(ds.undo_stack) || !Array.isArray(ds.redo_stack)) return null;
    if (ds.current_action_label !== null && typeof ds.current_action_label !== "string") {
      return null;
    }
  }
  return raw as DemoPersistedState;
}

export class DemoStateStore {
  private manifest: DemoManifestFile | null = null;
  private manifestPromise: Promise<DemoManifestFile> | null = null;
  private datasetsById = new Map<string, DemoManifestDataset>();
  private sourceEpisodesById = new Map<
    string,
    { dataset: DemoManifestDataset; episode: DemoManifestEpisode }
  >();
  private runtimeByDataset = new Map<string, DemoDatasetRuntimeState>();
  private telemetryCache = new Map<string, DemoTelemetryPayload>();
  private previewCache = new Map<string, DemoPreviewPayload>();
  private syntheticCounter = 1;
  private readonly listeners = new Set<() => void>();

  private readonly storageKey: string;
  private readonly manifestLoader: () => Promise<DemoManifestFile>;

  constructor(options?: {
    storageKey?: string;
    manifestLoader?: () => Promise<DemoManifestFile>;
    initialManifest?: DemoManifestFile;
  }) {
    this.storageKey = options?.storageKey ?? DEMO_STORAGE_KEY;
    this.manifestLoader =
      options?.manifestLoader ??
      (async () => {
        const res = await fetch(DEMO_MANIFEST_URL, { cache: "no-store" });
        if (!res.ok) {
          throw new Error(`Failed to load demo manifest: ${res.status}`);
        }
        return (await res.json()) as DemoManifestFile;
      });

    if (options?.initialManifest) {
      this.hydrateManifest(options.initialManifest);
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    this.listeners.forEach((listener) => listener());
  }

  async ensureLoaded(): Promise<void> {
    if (this.manifest) return;
    if (!this.manifestPromise) {
      this.manifestPromise = this.manifestLoader().then((loaded) => {
        this.hydrateManifest(loaded);
        return loaded;
      });
    }
    await this.manifestPromise;
  }

  private hydrateManifest(manifest: DemoManifestFile): void {
    this.manifest = manifest;
    this.datasetsById.clear();
    this.sourceEpisodesById.clear();
    for (const ds of manifest.datasets) {
      this.datasetsById.set(ds.id, ds);
      for (const ep of ds.episodes) {
        this.sourceEpisodesById.set(ep.id, { dataset: ds, episode: ep });
      }
    }

    this.runtimeByDataset.clear();
    const rawSaved = safeReadLocalStorage(this.storageKey);
    let persisted: DemoPersistedState | null = null;
    if (rawSaved) {
      try {
        persisted = validatePersistedDemoState(JSON.parse(rawSaved));
      } catch {
        persisted = null;
      }
    }

    for (const ds of manifest.datasets) {
      const savedDs = persisted?.datasets[ds.id];
      if (savedDs && savedDs.episodes.every((ep) => this.clipsReferenceKnownSources(ep.clips))) {
        this.runtimeByDataset.set(ds.id, cloneValue(savedDs));
      } else {
        this.runtimeByDataset.set(ds.id, this.buildInitialDatasetState(ds));
      }
    }
  }

  private clipsReferenceKnownSources(clips: DemoClipState[]): boolean {
    return clips.every((clip) => this.sourceEpisodesById.has(clip.source_episode_id));
  }

  private buildInitialDatasetState(ds: DemoManifestDataset): DemoDatasetRuntimeState {
    const ts = nowIso();
    return {
      dataset_id: ds.id,
      episodes: ds.episodes.map((ep, idx) => ({
        id: ep.id,
        dataset_id: ds.id,
        episode_index: ep.episode_index,
        display_order: idx,
        version: 1,
        is_deleted: false,
        tasks: [...ep.tasks],
        clips: [
          {
            source_episode_id: ep.id,
            start_frame: 0,
            end_frame: Math.max(0, ep.length - 1),
          },
        ],
        subtasks: [],
        updated_at: ts,
      })),
      undo_stack: [],
      redo_stack: [],
      current_action_label: null,
    };
  }

  private persist(): void {
    const datasets: Record<string, DemoDatasetRuntimeState> = {};
    this.runtimeByDataset.forEach((value, key) => {
      datasets[key] = value;
    });
    const payload: DemoPersistedState = {
      schema_version: DEMO_SCHEMA_VERSION,
      saved_at: nowIso(),
      datasets,
    };
    safeWriteLocalStorage(this.storageKey, JSON.stringify(payload));
    this.emitChange();
  }

  exportSnapshotJson(): string {
    const datasets: Record<string, DemoDatasetRuntimeState> = {};
    this.runtimeByDataset.forEach((value, key) => {
      datasets[key] = value;
    });
    const payload: DemoPersistedState = {
      schema_version: DEMO_SCHEMA_VERSION,
      saved_at: nowIso(),
      datasets,
    };
    return JSON.stringify(payload, null, 2);
  }

  importSnapshotJson(rawText: string): { importedDatasets: number } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new ApiError("Invalid JSON file.", 400);
    }
    const validated = validatePersistedDemoState(parsed);
    if (!validated) {
      throw new ApiError("JSON does not match the Rovon demo manifest schema.", 400);
    }

    let importedDatasets = 0;
    for (const [datasetId, ds] of this.datasetsById.entries()) {
      const candidate = validated.datasets[datasetId];
      if (!candidate) continue;
      if (!candidate.episodes.every((ep) => this.clipsReferenceKnownSources(ep.clips))) {
        throw new ApiError(
          `Imported manifest references unknown source episodes in ${ds.name}.`,
          400,
        );
      }
      this.runtimeByDataset.set(datasetId, cloneValue(candidate));
      importedDatasets += 1;
    }
    if (importedDatasets === 0) {
      throw new ApiError("No matching demo datasets were found in this JSON file.", 400);
    }
    this.persist();
    return { importedDatasets };
  }

  resetAll(): void {
    safeRemoveLocalStorage(this.storageKey);
    if (this.manifest) {
      this.runtimeByDataset.clear();
      for (const ds of this.manifest.datasets) {
        this.runtimeByDataset.set(ds.id, this.buildInitialDatasetState(ds));
      }
    }
    this.emitChange();
  }

  private requireDataset(datasetId: string): {
    manifest: DemoManifestDataset;
    runtime: DemoDatasetRuntimeState;
  } {
    const manifest = this.datasetsById.get(datasetId);
    const runtime = this.runtimeByDataset.get(datasetId);
    if (!manifest || !runtime) {
      throw new ApiError("Dataset not found.", 404);
    }
    return { manifest, runtime };
  }

  private requireEpisode(episodeId: string): {
    manifest: DemoManifestDataset;
    runtime: DemoDatasetRuntimeState;
    episode: DemoCuratedEpisodeState;
    index: number;
  } {
    for (const [datasetId, runtime] of this.runtimeByDataset.entries()) {
      const idx = runtime.episodes.findIndex((ep) => ep.id === episodeId);
      if (idx >= 0) {
        const manifest = this.datasetsById.get(datasetId)!;
        return { manifest, runtime, episode: runtime.episodes[idx]!, index: idx };
      }
    }
    throw new ApiError("Episode not found.", 404);
  }

  private computeHistory(runtime: DemoDatasetRuntimeState): EditHistoryState {
    const undoTop = runtime.undo_stack[runtime.undo_stack.length - 1];
    const redoTop = runtime.redo_stack[runtime.redo_stack.length - 1];
    return {
      can_undo: runtime.undo_stack.length > 0,
      can_redo: runtime.redo_stack.length > 0,
      current_step: runtime.undo_stack.length,
      total_steps: runtime.undo_stack.length + runtime.redo_stack.length,
      current_action_label: runtime.current_action_label,
      undo_label: undoTop?.label ?? null,
      redo_label: redoTop?.label ?? null,
    };
  }

  private pushUndo(runtime: DemoDatasetRuntimeState, label: string): void {
    runtime.undo_stack.push({
      label,
      episodes: cloneValue(runtime.episodes),
    });
    if (runtime.undo_stack.length > MAX_UNDO_HISTORY) {
      runtime.undo_stack.shift();
    }
    runtime.redo_stack = [];
    runtime.current_action_label = label;
  }

  private computeEpisodeFrameLength(ep: DemoCuratedEpisodeState): number {
    return ep.clips.reduce(
      (sum, clip) => sum + Math.max(0, clip.end_frame - clip.start_frame + 1),
      0,
    );
  }

  private computeEpisodeFlags(ep: DemoCuratedEpisodeState): {
    isTrimmed: boolean;
    isMerged: boolean;
    isEdited: boolean;
  } {
    const uniqueSources = new Set(ep.clips.map((c) => c.source_episode_id));
    const isMerged = ep.clips.length > 1 || uniqueSources.size > 1;
    let isTrimmed = false;
    if (!isMerged && ep.clips.length === 1) {
      const clip = ep.clips[0]!;
      const src = this.sourceEpisodesById.get(clip.source_episode_id)?.episode;
      if (src && (clip.start_frame > 0 || clip.end_frame < src.length - 1)) {
        isTrimmed = true;
      }
    }
    const srcDefault = this.sourceEpisodesById.get(ep.id)?.episode;
    const taskChanged = srcDefault
      ? JSON.stringify(ep.tasks) !== JSON.stringify(srcDefault.tasks)
      : false;
    const isEdited = isTrimmed || isMerged || taskChanged || ep.subtasks.length > 0 || ep.is_deleted;
    return { isTrimmed, isMerged, isEdited };
  }

  private normalizeDisplayOrder(runtime: DemoDatasetRuntimeState): void {
    runtime.episodes.forEach((ep, idx) => {
      ep.display_order = idx;
    });
  }

  private nextEpisodeIndex(runtime: DemoDatasetRuntimeState): number {
    let maxIdx = -1;
    for (const ep of runtime.episodes) {
      if (ep.episode_index > maxIdx) maxIdx = ep.episode_index;
    }
    return maxIdx + 1;
  }

  private nextSyntheticId(datasetId: string): string {
    const id = `${datasetId}-ep-demo-${Date.now()}-${this.syntheticCounter}`;
    this.syntheticCounter += 1;
    return id;
  }

  private resolveClips(
    ds: DemoManifestDataset,
    ep: DemoCuratedEpisodeState,
  ): { resolvedClips: ResolvedClip[]; boundaries: number[]; totalFrames: number } {
    const fps = ds.fps;
    const resolvedClips: ResolvedClip[] = [];
    const boundaries: number[] = [];
    let cursorFrame = 0;

    ep.clips.forEach((clip, clipIdx) => {
      const srcEntry = this.sourceEpisodesById.get(clip.source_episode_id);
      if (!srcEntry) return;
      const srcEp = srcEntry.episode;
      const safeStart = Math.max(0, Math.min(clip.start_frame, srcEp.length - 1));
      const safeEnd = Math.max(safeStart, Math.min(clip.end_frame, srcEp.length - 1));
      const frameCount = safeEnd - safeStart + 1;
      const timelineStart = cursorFrame;
      const timelineEnd = cursorFrame + frameCount - 1;
      if (clipIdx > 0) {
        boundaries.push(timelineStart);
      }
      const fromTs = safeStart / fps;
      const toTs = (safeEnd + 1) / fps;

      const cameras: ResolvedClipCamera[] = srcEp.cameras.map((cam) => ({
        camera_key: cam.camera_key,
        label: cam.label,
        chunk_index: cam.chunk_index,
        file_index: cam.file_index,
        relative_path: cam.relative_path,
        from_timestamp: fromTs,
        to_timestamp: toTs,
        source_from_timestamp: 0,
        source_to_timestamp: srcEp.duration_s,
        width: cam.width,
        height: cam.height,
        fps: cam.fps,
        codec: cam.codec,
        stream_url: cam.stream_url,
      }));

      resolvedClips.push({
        clip_index: clipIdx,
        source_episode_id: srcEp.id,
        source_episode_index: srcEp.episode_index,
        source_total_frames: srcEp.length,
        start_frame: safeStart,
        end_frame: safeEnd,
        frame_count: frameCount,
        timeline_start_frame: timelineStart,
        timeline_end_frame: timelineEnd,
        fps,
        chunk_index: 0,
        file_index: srcEp.episode_index,
        from_timestamp: fromTs,
        to_timestamp: toTs,
        cameras,
      });

      cursorFrame += frameCount;
    });

    return { resolvedClips, boundaries, totalFrames: cursorFrame };
  }

  private toCameraInfoList(ds: DemoManifestDataset): CameraInfo[] {
    return ds.cameras.map((c) => ({
      key: c.key,
      label: c.label,
      width: c.width,
      height: c.height,
      fps: c.fps,
      codec: c.codec,
      pix_fmt: c.pix_fmt,
      is_depth_map: c.is_depth_map,
    }));
  }

  private toEpisodeSummary(
    ds: DemoManifestDataset,
    ep: DemoCuratedEpisodeState,
  ): EpisodeSummary {
    const length = this.computeEpisodeFrameLength(ep);
    const { isTrimmed, isMerged, isEdited } = this.computeEpisodeFlags(ep);
    const firstClip = ep.clips[0];
    const firstSrc = firstClip ? this.sourceEpisodesById.get(firstClip.source_episode_id)?.episode : null;
    return {
      id: ep.id,
      dataset_id: ep.dataset_id,
      sort_key: buildSortKey(ep.display_order),
      version: ep.version,
      display_order: ep.display_order,
      episode_index: ep.episode_index,
      length,
      duration_s: Number((length / ds.fps).toFixed(4)),
      tasks: [...ep.tasks],
      task_summary: ep.tasks.join(" | "),
      is_deleted: ep.is_deleted,
      clip_count: ep.clips.length,
      is_trimmed: isTrimmed,
      is_merged: isMerged,
      is_edited: isEdited,
      preview_source_episode_index: firstSrc?.episode_index ?? ep.episode_index,
      preview_start_frame: firstClip?.start_frame ?? 0,
      updated_at: ep.updated_at,
      updated_by_user: DEMO_EDITOR_SUMMARY,
    };
  }

  private toEpisodeDetail(
    ds: DemoManifestDataset,
    runtime: DemoDatasetRuntimeState,
    ep: DemoCuratedEpisodeState,
    preview?: DemoPreviewPayload | null,
  ): EpisodeDetail {
    const { resolvedClips, boundaries, totalFrames } = this.resolveClips(ds, ep);
    const { isTrimmed, isMerged } = this.computeEpisodeFlags(ep);
    const firstClipCams: EpisodeVideoSegment[] = (resolvedClips[0]?.cameras ?? []).map((cam) => ({
      camera_key: cam.camera_key,
      label: cam.label,
      chunk_index: cam.chunk_index,
      file_index: cam.file_index,
      relative_path: cam.relative_path,
      from_timestamp: cam.from_timestamp,
      to_timestamp: cam.to_timestamp,
      width: cam.width,
      height: cam.height,
      fps: cam.fps,
      codec: cam.codec,
      stream_url: cam.stream_url,
    }));

    return {
      id: ep.id,
      dataset_id: ep.dataset_id,
      sort_key: buildSortKey(ep.display_order),
      version: ep.version,
      display_order: ep.display_order,
      episode_index: ep.episode_index,
      robot_type: ds.robot_type,
      fps: ds.fps,
      length: totalFrames,
      duration_s: Number((totalFrames / ds.fps).toFixed(4)),
      tasks: [...ep.tasks],
      task_summary: ep.tasks.join(" | "),
      is_deleted: ep.is_deleted,
      clips: resolvedClips,
      clip_boundaries: boundaries,
      subtasks: cloneValue(ep.subtasks),
      is_trimmed: isTrimmed,
      is_merged: isMerged,
      cameras: firstClipCams,
      state_info: ds.state_info,
      action_info: ds.action_info,
      parquet_columns: preview?.parquet_columns ?? [],
      preview_rows: preview?.preview_rows ?? [],
      history: this.computeHistory(runtime),
      updated_at: ep.updated_at,
      updated_by_user: DEMO_EDITOR_SUMMARY,
    };
  }

  getDatasetSummaries(): DatasetSummary[] {
    const results: DatasetSummary[] = [];
    for (const [id, ds] of this.datasetsById.entries()) {
      const runtime = this.runtimeByDataset.get(id)!;
      const active = runtime.episodes.filter((ep) => !ep.is_deleted);
      const deleted = runtime.episodes.length - active.length;
      const totalFrames = active.reduce((s, ep) => s + this.computeEpisodeFrameLength(ep), 0);
      const taskSet = new Set<string>();
      for (const ep of active) {
        ep.tasks.forEach((t) => {
          if (t.trim()) taskSet.add(t.trim());
        });
      }
      results.push({
        id: ds.id,
        name: ds.name,
        team_id: DEMO_TEAM_ID,
        team_name: DEMO_TEAM_NAME,
        created_by: DEMO_USER_ID,
        codebase_version: ds.codebase_version,
        robot_type: ds.robot_type,
        fps: ds.fps,
        total_episodes: runtime.episodes.length,
        active_episodes: active.length,
        deleted_episodes: deleted,
        total_frames: totalFrames,
        total_tasks: taskSet.size,
        cameras: this.toCameraInfoList(ds),
        state_info: ds.state_info,
        action_info: ds.action_info,
        hf_repo_id: ds.source_repo,
        hf_revision: "demo",
        updated_at: runtime.episodes[0]?.updated_at ?? nowIso(),
      });
    }
    return results;
  }

  getPaginatedEpisodes(
    datasetId: string,
    options?: {
      offset?: number;
      limit?: number;
      query?: string;
      includeDeleted?: boolean;
      includeFirstPlayback?: boolean;
    },
  ): PaginatedDatasetEpisodesResponse {
    const { manifest, runtime } = this.requireDataset(datasetId);
    const includeDeleted = Boolean(options?.includeDeleted);
    const q = (options?.query ?? "").trim().toLowerCase();
    const activeCount = runtime.episodes.filter((ep) => !ep.is_deleted).length;
    const deletedCount = runtime.episodes.length - activeCount;

    const filtered = runtime.episodes.filter((ep) => {
      if (!includeDeleted && ep.is_deleted) return false;
      if (!q) return true;
      return (
        String(ep.episode_index).includes(q) ||
        ep.tasks.some((t) => t.toLowerCase().includes(q)) ||
        ep.subtasks.some((st) => st.label.toLowerCase().includes(q))
      );
    });

    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.max(1, options?.limit ?? 200);
    const slice = filtered.slice(offset, offset + limit);
    const firstEp = slice[0] ?? null;

    return {
      dataset_id: manifest.id,
      robot_type: manifest.robot_type,
      fps: manifest.fps,
      video_stream_url_template: "",
      cameras: this.toCameraInfoList(manifest),
      state_info: manifest.state_info,
      action_info: manifest.action_info,
      history: this.computeHistory(runtime),
      total_count: filtered.length,
      active_count: activeCount,
      deleted_count: deletedCount,
      offset,
      limit,
      has_more: offset + limit < filtered.length,
      next_cursor: null,
      episodes: slice.map((ep) => this.toEpisodeSummary(manifest, ep)),
      initial_episode_detail:
        options?.includeFirstPlayback && firstEp
          ? this.toEpisodeDetail(manifest, runtime, firstEp)
          : null,
    };
  }

  getResolvedEpisodes(datasetId: string): ResolvedDatasetEpisodesResponse {
    const { manifest, runtime } = this.requireDataset(datasetId);
    const episodes: ResolvedDatasetEpisodeItem[] = runtime.episodes.map((ep) => {
      const { resolvedClips, boundaries, totalFrames } = this.resolveClips(manifest, ep);
      const { isTrimmed, isMerged, isEdited } = this.computeEpisodeFlags(ep);
      return {
        id: ep.id,
        sort_key: buildSortKey(ep.display_order),
        version: ep.version,
        display_order: ep.display_order,
        episode_index: ep.episode_index,
        length: totalFrames,
        duration_s: Number((totalFrames / manifest.fps).toFixed(4)),
        task_summary: ep.tasks.join(" | "),
        is_deleted: ep.is_deleted,
        clip_count: ep.clips.length,
        is_trimmed: isTrimmed,
        is_merged: isMerged,
        is_edited: isEdited,
        clip_boundaries: boundaries,
        clips: resolvedClips.map((c) => ({
          clip_index: c.clip_index,
          source_episode_id: c.source_episode_id,
          source_episode_index: c.source_episode_index,
          source_total_frames: c.source_total_frames,
          start_frame: c.start_frame,
          end_frame: c.end_frame,
          frame_count: c.frame_count,
          timeline_start_frame: c.timeline_start_frame,
          timeline_end_frame: c.timeline_end_frame,
          fps: c.fps,
          chunk_index: c.chunk_index,
          file_index: c.file_index,
          from_timestamp: c.from_timestamp,
          to_timestamp: c.to_timestamp,
          cameras: c.cameras.map((cam) => ({
            camera_key: cam.camera_key,
            chunk_index: cam.chunk_index,
            file_index: cam.file_index,
            from_timestamp: cam.from_timestamp,
            to_timestamp: cam.to_timestamp,
            source_from_timestamp: cam.source_from_timestamp,
            source_to_timestamp: cam.source_to_timestamp,
          })),
        })),
      };
    });

    return {
      dataset_id: manifest.id,
      robot_type: manifest.robot_type,
      fps: manifest.fps,
      video_stream_url_template: "",
      cameras: this.toCameraInfoList(manifest),
      state_info: manifest.state_info,
      action_info: manifest.action_info,
      history: this.computeHistory(runtime),
      episodes,
    };
  }

  getHistoryState(datasetId: string): EditHistoryState {
    const { runtime } = this.requireDataset(datasetId);
    return this.computeHistory(runtime);
  }

  async fetchSourcePreview(sourceEpisodeId: string): Promise<DemoPreviewPayload | null> {
    const cached = this.previewCache.get(sourceEpisodeId);
    if (cached) return cached;
    const src = this.sourceEpisodesById.get(sourceEpisodeId)?.episode;
    if (!src) return null;
    const res = await fetch(src.preview_url);
    if (!res.ok) return null;
    const payload = (await res.json()) as DemoPreviewPayload;
    this.previewCache.set(sourceEpisodeId, payload);
    return payload;
  }

  async fetchSourceTelemetry(sourceEpisodeId: string): Promise<DemoTelemetryPayload | null> {
    const cached = this.telemetryCache.get(sourceEpisodeId);
    if (cached) return cached;
    const src = this.sourceEpisodesById.get(sourceEpisodeId)?.episode;
    if (!src) return null;
    const res = await fetch(src.telemetry_url);
    if (!res.ok) return null;
    const payload = (await res.json()) as DemoTelemetryPayload;
    this.telemetryCache.set(sourceEpisodeId, payload);
    return payload;
  }

  async getEpisodeDetail(
    episodeId: string,
    includePreview: boolean = true,
  ): Promise<EpisodeDetail> {
    const { manifest, runtime, episode } = this.requireEpisode(episodeId);
    let preview: DemoPreviewPayload | null = null;
    if (includePreview && episode.clips[0]) {
      preview = await this.fetchSourcePreview(episode.clips[0].source_episode_id).catch(
        () => null,
      );
    }
    return this.toEpisodeDetail(manifest, runtime, episode, preview);
  }

  async getEpisodePreview(episodeId: string): Promise<ParquetPreviewResponse> {
    const { episode } = this.requireEpisode(episodeId);
    const firstClip = episode.clips[0];
    const preview = firstClip
      ? await this.fetchSourcePreview(firstClip.source_episode_id).catch(() => null)
      : null;
    return {
      episode_id: episode.id,
      parquet_columns: preview?.parquet_columns ?? [],
      preview_rows: preview?.preview_rows ?? [],
    };
  }

  async getEpisodeTelemetry(episodeId: string): Promise<EpisodeTelemetryResponse> {
    const { manifest, episode } = this.requireEpisode(episodeId);
    const stateDim = manifest.state_info?.dimension ?? 0;
    const actionDim = manifest.action_info?.dimension ?? 0;
    const stateSeries: Array<Array<number | null>> = Array.from({ length: stateDim }, () => []);
    const actionSeries: Array<Array<number | null>> = Array.from({ length: actionDim }, () => []);
    const boundaries: number[] = [];
    let cursor = 0;

    for (let i = 0; i < episode.clips.length; i += 1) {
      const clip = episode.clips[i]!;
      const srcTelemetry = await this.fetchSourceTelemetry(clip.source_episode_id);
      if (!srcTelemetry) continue;
      if (i > 0) boundaries.push(cursor);
      const start = Math.max(0, clip.start_frame);
      const end = Math.min(srcTelemetry.total_frames - 1, clip.end_frame);
      const count = Math.max(0, end - start + 1);
      for (let d = 0; d < stateDim; d += 1) {
        const srcRow = srcTelemetry.state_series[d] ?? [];
        stateSeries[d]!.push(...srcRow.slice(start, end + 1));
      }
      for (let d = 0; d < actionDim; d += 1) {
        const srcRow = srcTelemetry.action_series[d] ?? [];
        actionSeries[d]!.push(...srcRow.slice(start, end + 1));
      }
      cursor += count;
    }

    return {
      episode_id: episode.id,
      fps: manifest.fps,
      total_frames: cursor,
      clip_boundaries: boundaries,
      state_axis_names: manifest.state_info?.axis_names ?? [],
      action_axis_names: manifest.action_info?.axis_names ?? [],
      state_series: stateSeries,
      action_series: actionSeries,
    };
  }

  private buildMutationResult(
    manifest: DemoManifestDataset,
    runtime: DemoDatasetRuntimeState,
    actionLabel: string,
    affectedIds: string[],
    selectedEpisodeId: string | null,
  ): EditMutationResult {
    const selected = selectedEpisodeId
      ? runtime.episodes.find((ep) => ep.id === selectedEpisodeId) ?? null
      : null;
    const updatedVersions: Record<string, number> = {};
    for (const id of affectedIds) {
      const ep = runtime.episodes.find((e) => e.id === id);
      if (ep) updatedVersions[id] = ep.version;
    }
    return {
      dataset_id: manifest.id,
      action_label: actionLabel,
      affected_episode_ids: affectedIds,
      selected_episode_id: selectedEpisodeId,
      history: this.computeHistory(runtime),
      updated_versions: updatedVersions,
      episode_detail: selected ? this.toEpisodeDetail(manifest, runtime, selected) : null,
    };
  }

  setEpisodeDeleted(episodeId: string, deleted: boolean): EpisodeStatusResult {
    const { runtime, episode } = this.requireEpisode(episodeId);
    const label = deleted ? `Delete episode #${episode.episode_index}` : `Restore episode #${episode.episode_index}`;
    this.pushUndo(runtime, label);
    episode.is_deleted = deleted;
    episode.version += 1;
    episode.updated_at = nowIso();
    this.persist();
    return {
      id: episode.id,
      dataset_id: episode.dataset_id,
      episode_index: episode.episode_index,
      version: episode.version,
      is_deleted: episode.is_deleted,
      updated_versions: { [episode.id]: episode.version },
      history: this.computeHistory(runtime),
    };
  }

  trimEpisode(episodeId: string, startFrame: number, endFrame: number): EditMutationResult {
    const { manifest, runtime, episode } = this.requireEpisode(episodeId);
    if (episode.clips.length !== 1) {
      throw new ApiError("Trim is only supported on single-clip episodes.", 400);
    }
    const total = this.computeEpisodeFrameLength(episode);
    const clampedStart = Math.max(0, Math.min(Math.round(startFrame), total - 1));
    const clampedEnd = Math.max(clampedStart, Math.min(Math.round(endFrame), total - 1));
    const clip = episode.clips[0]!;
    const newSourceStart = clip.start_frame + clampedStart;
    const newSourceEnd = clip.start_frame + clampedEnd;

    this.pushUndo(runtime, `Trim episode #${episode.episode_index}`);
    episode.clips = [
      {
        source_episode_id: clip.source_episode_id,
        start_frame: newSourceStart,
        end_frame: newSourceEnd,
      },
    ];
    episode.subtasks = episode.subtasks
      .map((st) => ({
        ...st,
        start_frame: Math.max(0, st.start_frame - clampedStart),
        end_frame: Math.min(newSourceEnd - newSourceStart, st.end_frame - clampedStart),
      }))
      .filter((st) => st.end_frame >= st.start_frame);
    episode.version += 1;
    episode.updated_at = nowIso();
    this.persist();
    return this.buildMutationResult(
      manifest,
      runtime,
      `Trim episode #${episode.episode_index}`,
      [episode.id],
      episode.id,
    );
  }

  resetEpisodeTrim(episodeId: string): EditMutationResult {
    const { manifest, runtime, episode } = this.requireEpisode(episodeId);
    const src = this.sourceEpisodesById.get(episode.clips[0]?.source_episode_id ?? "")?.episode;
    if (!src) {
      throw new ApiError("Source episode not found.", 404);
    }
    this.pushUndo(runtime, `Reset trim #${episode.episode_index}`);
    episode.clips = [
      {
        source_episode_id: src.id,
        start_frame: 0,
        end_frame: Math.max(0, src.length - 1),
      },
    ];
    episode.version += 1;
    episode.updated_at = nowIso();
    this.persist();
    return this.buildMutationResult(
      manifest,
      runtime,
      `Reset trim #${episode.episode_index}`,
      [episode.id],
      episode.id,
    );
  }

  updateEpisodeTask(episodeId: string, taskText: string): EditMutationResult {
    const { manifest, runtime, episode } = this.requireEpisode(episodeId);
    const trimmed = taskText.trim();
    this.pushUndo(runtime, `Update task #${episode.episode_index}`);
    episode.tasks = trimmed ? [trimmed] : [];
    episode.version += 1;
    episode.updated_at = nowIso();
    this.persist();
    return this.buildMutationResult(
      manifest,
      runtime,
      `Update task #${episode.episode_index}`,
      [episode.id],
      episode.id,
    );
  }

  updateEpisodeSubtasks(episodeId: string, subtasks: SubtaskItem[]): EditMutationResult {
    const { manifest, runtime, episode } = this.requireEpisode(episodeId);
    const maxFrame = Math.max(0, this.computeEpisodeFrameLength(episode) - 1);
    const cleaned = subtasks
      .map((st) => ({
        id: st.id,
        label: st.label,
        start_frame: Math.max(0, Math.min(Math.round(st.start_frame), maxFrame)),
        end_frame: Math.max(0, Math.min(Math.round(st.end_frame), maxFrame)),
      }))
      .filter((st) => st.end_frame >= st.start_frame)
      .sort((a, b) => a.start_frame - b.start_frame);

    this.pushUndo(runtime, `Update subtasks #${episode.episode_index}`);
    episode.subtasks = cleaned;
    episode.version += 1;
    episode.updated_at = nowIso();
    this.persist();
    return this.buildMutationResult(
      manifest,
      runtime,
      `Update subtasks #${episode.episode_index}`,
      [episode.id],
      episode.id,
    );
  }

  splitEpisode(episodeId: string, splitAtFrame: number): EditMutationResult {
    const { manifest, runtime, episode, index } = this.requireEpisode(episodeId);
    const total = this.computeEpisodeFrameLength(episode);
    const splitFrame = Math.round(splitAtFrame);
    if (splitFrame < MIN_SPLIT_GAP_FRAMES || splitFrame >= total) {
      throw new ApiError("Split frame must be strictly inside the episode.", 400);
    }

    const leftClips: DemoClipState[] = [];
    const rightClips: DemoClipState[] = [];
    let cursor = 0;

    for (const clip of episode.clips) {
      const len = clip.end_frame - clip.start_frame + 1;
      const clipEnd = cursor + len;
      if (clipEnd <= splitFrame) {
        leftClips.push({ ...clip });
      } else if (cursor >= splitFrame) {
        rightClips.push({ ...clip });
      } else {
        const localSplit = splitFrame - cursor;
        leftClips.push({
          source_episode_id: clip.source_episode_id,
          start_frame: clip.start_frame,
          end_frame: clip.start_frame + localSplit - 1,
        });
        rightClips.push({
          source_episode_id: clip.source_episode_id,
          start_frame: clip.start_frame + localSplit,
          end_frame: clip.end_frame,
        });
      }
      cursor = clipEnd;
    }

    if (leftClips.length === 0 || rightClips.length === 0) {
      throw new ApiError("Split produced an empty clip.", 400);
    }

    const label = `Split episode #${episode.episode_index}`;
    this.pushUndo(runtime, label);
    const ts = nowIso();
    const newEpisode: DemoCuratedEpisodeState = {
      id: this.nextSyntheticId(manifest.id),
      dataset_id: manifest.id,
      episode_index: this.nextEpisodeIndex(runtime),
      display_order: index + 1,
      version: 1,
      is_deleted: false,
      tasks: [...episode.tasks],
      clips: rightClips,
      subtasks: [],
      updated_at: ts,
    };

    episode.clips = leftClips;
    episode.subtasks = episode.subtasks
      .filter((st) => st.start_frame < splitFrame)
      .map((st) => ({ ...st, end_frame: Math.min(splitFrame - 1, st.end_frame) }));
    episode.version += 1;
    episode.updated_at = ts;

    runtime.episodes.splice(index + 1, 0, newEpisode);
    this.normalizeDisplayOrder(runtime);
    this.persist();
    return this.buildMutationResult(
      manifest,
      runtime,
      label,
      [episode.id, newEpisode.id],
      episode.id,
    );
  }

  mergeEpisodes(datasetId: string, episodeIds: string[]): EditMutationResult {
    const { manifest, runtime } = this.requireDataset(datasetId);
    if (episodeIds.length < 2) {
      throw new ApiError("Select at least two episodes to merge.", 400);
    }
    const idSet = new Set(episodeIds);
    const selected = episodeIds
      .map((id) => runtime.episodes.find((ep) => ep.id === id))
      .filter((ep): ep is DemoCuratedEpisodeState => Boolean(ep));
    if (selected.length !== episodeIds.length) {
      throw new ApiError("One or more episodes were not found.", 404);
    }
    if (selected.some((ep) => ep.is_deleted)) {
      throw new ApiError("Deleted episodes cannot be merged. Restore them first.", 400);
    }

    const first = selected[0]!;
    const mergedClips = selected.flatMap((ep) => ep.clips.map((c) => ({ ...c })));
    const label = `Merge ${selected.length} episodes`;
    this.pushUndo(runtime, label);

    first.clips = mergedClips;
    first.version += 1;
    first.updated_at = nowIso();
    runtime.episodes = runtime.episodes.filter((ep) => ep.id === first.id || !idSet.has(ep.id));
    this.normalizeDisplayOrder(runtime);
    this.persist();
    return this.buildMutationResult(manifest, runtime, label, [first.id], first.id);
  }

  bulkDeleteEpisodes(datasetId: string, episodeIds: string[]): EditMutationResult {
    return this.bulkSetEpisodesDeleted(datasetId, episodeIds, true);
  }

  bulkRestoreEpisodes(datasetId: string, episodeIds: string[]): EditMutationResult {
    return this.bulkSetEpisodesDeleted(datasetId, episodeIds, false);
  }

  private bulkSetEpisodesDeleted(
    datasetId: string,
    episodeIds: string[],
    isDeleted: boolean,
  ): EditMutationResult {
    const { manifest, runtime } = this.requireDataset(datasetId);
    if (episodeIds.length === 0) {
      throw new ApiError("No episodes selected.", 400);
    }
    const label = isDeleted
      ? `Delete ${episodeIds.length} episodes`
      : `Restore ${episodeIds.length} episodes`;
    this.pushUndo(runtime, label);
    const ts = nowIso();
    const affected: string[] = [];
    for (const ep of runtime.episodes) {
      if (episodeIds.includes(ep.id)) {
        ep.is_deleted = isDeleted;
        ep.version += 1;
        ep.updated_at = ts;
        affected.push(ep.id);
      }
    }
    this.persist();
    return this.buildMutationResult(manifest, runtime, label, affected, null);
  }

  reorderEpisodeClips(episodeId: string, clipIndices: number[]): EditMutationResult {
    const { manifest, runtime, episode } = this.requireEpisode(episodeId);
    if (
      clipIndices.length !== episode.clips.length ||
      new Set(clipIndices).size !== episode.clips.length ||
      clipIndices.some((i) => i < 0 || i >= episode.clips.length)
    ) {
      throw new ApiError("Invalid clip reorder indices.", 400);
    }
    const label = `Reorder clips #${episode.episode_index}`;
    this.pushUndo(runtime, label);
    episode.clips = clipIndices.map((idx) => ({ ...episode.clips[idx]! }));
    episode.version += 1;
    episode.updated_at = nowIso();
    this.persist();
    return this.buildMutationResult(manifest, runtime, label, [episode.id], episode.id);
  }

  unmergeClip(episodeId: string, clipIndex: number): EditMutationResult {
    const { manifest, runtime, episode, index } = this.requireEpisode(episodeId);
    if (episode.clips.length <= 1 || clipIndex < 0 || clipIndex >= episode.clips.length) {
      throw new ApiError("Clip cannot be unmerged.", 400);
    }
    const label = `Unmerge clip #${clipIndex} from #${episode.episode_index}`;
    this.pushUndo(runtime, label);
    const [removed] = episode.clips.splice(clipIndex, 1);
    const ts = nowIso();
    const extracted: DemoCuratedEpisodeState = {
      id: this.nextSyntheticId(manifest.id),
      dataset_id: manifest.id,
      episode_index: this.nextEpisodeIndex(runtime),
      display_order: index + 1,
      version: 1,
      is_deleted: false,
      tasks: [...episode.tasks],
      clips: [removed!],
      subtasks: [],
      updated_at: ts,
    };
    episode.version += 1;
    episode.updated_at = ts;
    runtime.episodes.splice(index + 1, 0, extracted);
    this.normalizeDisplayOrder(runtime);
    this.persist();
    return this.buildMutationResult(
      manifest,
      runtime,
      label,
      [episode.id, extracted.id],
      episode.id,
    );
  }

  undo(datasetId: string, preferredEpisodeId?: string): EditMutationResult {
    const { manifest, runtime } = this.requireDataset(datasetId);
    const snapshot = runtime.undo_stack.pop();
    if (!snapshot) {
      throw new ApiError("Nothing to undo.", 400);
    }
    runtime.redo_stack.push({
      label: snapshot.label,
      episodes: cloneValue(runtime.episodes),
    });
    runtime.episodes = cloneValue(snapshot.episodes);
    runtime.current_action_label =
      runtime.undo_stack[runtime.undo_stack.length - 1]?.label ?? null;
    this.persist();
    const selected =
      preferredEpisodeId && runtime.episodes.some((ep) => ep.id === preferredEpisodeId)
        ? preferredEpisodeId
        : (runtime.episodes.find((ep) => !ep.is_deleted)?.id ?? null);
    return this.buildMutationResult(
      manifest,
      runtime,
      snapshot.label,
      runtime.episodes.map((ep) => ep.id),
      selected,
    );
  }

  redo(datasetId: string, preferredEpisodeId?: string): EditMutationResult {
    const { manifest, runtime } = this.requireDataset(datasetId);
    const snapshot = runtime.redo_stack.pop();
    if (!snapshot) {
      throw new ApiError("Nothing to redo.", 400);
    }
    runtime.undo_stack.push({
      label: snapshot.label,
      episodes: cloneValue(runtime.episodes),
    });
    runtime.episodes = cloneValue(snapshot.episodes);
    runtime.current_action_label = snapshot.label;
    this.persist();
    const selected =
      preferredEpisodeId && runtime.episodes.some((ep) => ep.id === preferredEpisodeId)
        ? preferredEpisodeId
        : (runtime.episodes.find((ep) => !ep.is_deleted)?.id ?? null);
    return this.buildMutationResult(
      manifest,
      runtime,
      snapshot.label,
      runtime.episodes.map((ep) => ep.id),
      selected,
    );
  }

  skipHistoryConflict(datasetId: string, direction: "undo" | "redo"): EditHistoryState {
    const { runtime } = this.requireDataset(datasetId);
    if (direction === "undo") {
      runtime.undo_stack.pop();
    } else {
      runtime.redo_stack.pop();
    }
    this.persist();
    return this.computeHistory(runtime);
  }
}

export const demoStateStore = new DemoStateStore();
