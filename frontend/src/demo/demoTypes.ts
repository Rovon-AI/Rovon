import type {
  AxisGroupInfo,
  CameraInfo,
  ParquetColumnInfo,
  ParquetPreviewRow,
  SubtaskItem,
} from "@/types/rovon";

export interface DemoManifestCamera {
  camera_key: string;
  label: string;
  chunk_index: number;
  file_index: number;
  relative_path: string;
  stream_url: string;
  source_duration_s: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
}

export interface DemoManifestEpisode {
  id: string;
  episode_index: number;
  display_order: number;
  length: number;
  duration_s: number;
  tasks: string[];
  cameras: DemoManifestCamera[];
  telemetry_url: string;
  preview_url: string;
}

export interface DemoManifestDataset {
  id: string;
  slug: string;
  name: string;
  source_repo: string;
  source_url: string;
  license: string;
  codebase_version: string;
  robot_type: string | null;
  fps: number;
  cameras: Array<CameraInfo & { short_name: string }>;
  state_info: AxisGroupInfo | null;
  action_info: AxisGroupInfo | null;
  episodes: DemoManifestEpisode[];
}

export interface DemoManifestFile {
  schema_version: 1;
  datasets: DemoManifestDataset[];
}

export interface DemoClipState {
  source_episode_id: string;
  start_frame: number;
  end_frame: number;
}

export interface DemoCuratedEpisodeState {
  id: string;
  dataset_id: string;
  episode_index: number;
  display_order: number;
  version: number;
  is_deleted: boolean;
  tasks: string[];
  clips: DemoClipState[];
  subtasks: SubtaskItem[];
  updated_at: string;
}

export interface DemoHistorySnapshot {
  label: string;
  episodes: DemoCuratedEpisodeState[];
}

export interface DemoDatasetRuntimeState {
  dataset_id: string;
  episodes: DemoCuratedEpisodeState[];
  undo_stack: DemoHistorySnapshot[];
  redo_stack: DemoHistorySnapshot[];
  current_action_label: string | null;
}

export interface DemoPersistedState {
  schema_version: 1;
  saved_at: string;
  datasets: Record<string, DemoDatasetRuntimeState>;
}

export interface DemoTelemetryPayload {
  episode_id: string;
  fps: number;
  total_frames: number;
  state_axis_names: string[];
  action_axis_names: string[];
  state_series: Array<Array<number | null>>;
  action_series: Array<Array<number | null>>;
}

export interface DemoPreviewPayload {
  episode_id: string;
  parquet_columns: ParquetColumnInfo[];
  preview_rows: ParquetPreviewRow[];
}
