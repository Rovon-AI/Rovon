export type ParquetCellValue =
  | string
  | number
  | boolean
  | null
  | ParquetCellValue[];

export type ParquetPreviewRow = Record<string, ParquetCellValue>;

export type PlaybackRate = 0.5 | 1 | 2;

export interface CameraInfo {
  key: string;
  label: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  codec: string | null;
  pix_fmt: string | null;
  is_depth_map: boolean;
}

export interface AxisGroupInfo {
  feature_key: string;
  dtype: string;
  dimension: number;
  axis_names: string[];
}

export interface EpisodeVideoSegment {
  camera_key: string;
  label: string;
  chunk_index: number;
  file_index: number;
  relative_path: string;
  from_timestamp: number;
  to_timestamp: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  codec: string | null;
  stream_url: string;
}

export interface DatasetSummary {
  id: string;
  codebase_version: string;
  robot_type: string | null;
  fps: number;
  total_episodes: number;
  active_episodes: number;
  deleted_episodes: number;
  total_frames: number;
  total_tasks: number;
  cameras: CameraInfo[];
  state_info: AxisGroupInfo | null;
  action_info: AxisGroupInfo | null;
  updated_at: string;
}

export interface EpisodeSummary {
  id: string;
  dataset_id: string;
  episode_index: number;
  length: number;
  duration_s: number;
  tasks: string[];
  task_summary: string;
  is_deleted: boolean;
}

export interface ParquetColumnInfo {
  name: string;
  arrow_type: string;
}

export interface EpisodeDetail {
  id: string;
  dataset_id: string;
  episode_index: number;
  robot_type: string | null;
  fps: number;
  length: number;
  duration_s: number;
  tasks: string[];
  task_summary: string;
  is_deleted: boolean;
  data_chunk_index: number;
  data_file_index: number;
  data_relative_path: string;
  dataset_from_index: number;
  dataset_to_index: number;
  cameras: EpisodeVideoSegment[];
  state_info: AxisGroupInfo | null;
  action_info: AxisGroupInfo | null;
  parquet_columns: ParquetColumnInfo[];
  preview_rows: ParquetPreviewRow[];
}

export interface EpisodeStatusResult {
  id: string;
  dataset_id: string;
  episode_index: number;
  is_deleted: boolean;
}

export interface ImportDatasetResult {
  dataset_id: string;
  episodes_indexed: number;
  total_frames: number;
  robot_type: string | null;
  message: string;
}

export interface ScanResult {
  datasets_scanned: number;
  episodes_indexed: number;
  dataset_ids: string[];
  errors: string[];
}
