export type ParquetCellValue =
  | string
  | number
  | boolean
  | null
  | ParquetCellValue[];

export type ParquetPreviewRow = Record<string, ParquetCellValue>;

export type PlaybackRate = 0.5 | 1 | 1.5 | 2;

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

export interface ClipSegment {
  source_episode_id: string;
  start_frame: number;
  end_frame: number;
}

export interface ResolvedClipCamera {
  camera_key: string;
  label: string;
  chunk_index: number;
  file_index: number;
  relative_path: string;
  from_timestamp: number;
  to_timestamp: number;
  source_from_timestamp: number;
  source_to_timestamp: number;
  width: number | null;
  height: number | null;
  fps: number | null;
  codec: string | null;
  stream_url: string;
}

export interface ResolvedClip {
  clip_index: number;
  source_episode_id: string;
  source_episode_index: number;
  source_total_frames: number;
  start_frame: number;
  end_frame: number;
  frame_count: number;
  timeline_start_frame: number;
  timeline_end_frame: number;
  fps: number;
  chunk_index: number;
  file_index: number;
  from_timestamp: number;
  to_timestamp: number;
  cameras: ResolvedClipCamera[];
}

export interface EditHistoryState {
  can_undo: boolean;
  can_redo: boolean;
  current_step: number;
  total_steps: number;
  current_action_label: string | null;
  undo_label: string | null;
  redo_label: string | null;
}

export interface DatasetSummary {
  id: string;
  name: string;
  team_id: string;
  team_name?: string | null;
  created_by?: string | null;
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
  hf_repo_id?: string | null;
  hf_revision?: string | null;
  updated_at: string;
}

export interface EpisodeEditorSummary {
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
}

export interface EpisodeSummary {
  id: string;
  dataset_id: string;
  sort_key?: string;
  version?: number;
  display_order: number;
  episode_index: number;
  length: number;
  duration_s: number;
  tasks: string[];
  task_summary: string;
  is_deleted: boolean;
  clip_count: number;
  is_trimmed: boolean;
  is_merged: boolean;
  is_edited: boolean;
  preview_source_episode_index?: number | null;
  preview_start_frame?: number;
  updated_at?: string | null;
  updated_by_user?: EpisodeEditorSummary | null;
}

export type CuratedEpisodeSummary = EpisodeSummary;

export interface ParquetColumnInfo {
  name: string;
  arrow_type: string;
}

export interface SubtaskItem {
  id: string;
  start_frame: number;
  end_frame: number;
  label: string;
}

export interface EpisodeDetail {
  id: string;
  dataset_id: string;
  sort_key?: string;
  version?: number;
  display_order: number;
  episode_index: number;
  robot_type: string | null;
  fps: number;
  length: number;
  duration_s: number;
  tasks: string[];
  task_summary: string;
  is_deleted: boolean;
  clips: ResolvedClip[];
  clip_boundaries: number[];
  subtasks?: SubtaskItem[];
  is_trimmed: boolean;
  is_merged: boolean;
  cameras: EpisodeVideoSegment[];
  state_info: AxisGroupInfo | null;
  action_info: AxisGroupInfo | null;
  parquet_columns: ParquetColumnInfo[];
  preview_rows: ParquetPreviewRow[];
  history: EditHistoryState;
  updated_at?: string | null;
  updated_by_user?: EpisodeEditorSummary | null;
}

export type CuratedEpisodeDetail = EpisodeDetail;

export type EditConflictReason =
  | "deleted"
  | "structure_changed"
  | "field_conflict"
  | "history_conflict";

export interface EpisodeStatusResult {
  id: string;
  dataset_id: string;
  episode_index: number;
  version?: number;
  is_deleted: boolean;
  auto_merged?: boolean;
  merged_fields?: string[];
  updated_versions?: Record<string, number>;
  history?: EditHistoryState | null;
}

export interface EditMutationResult {
  dataset_id: string;
  action_label: string;
  affected_episode_ids: string[];
  selected_episode_id: string | null;
  history: EditHistoryState;
  auto_merged?: boolean;
  merged_fields?: string[];
  updated_versions?: Record<string, number>;
  episode_detail?: EpisodeDetail | null;
}

export interface ResetFieldsSelection {
  reset_structure: boolean;
  reset_trim: boolean;
  reset_task: boolean;
  reset_subtasks: boolean;
  reset_deleted: boolean;
}

export interface ResetEpisodesPreviewResponse {
  dataset_id: string;
  requested_episode_ids: string[];
  affected_episode_ids: string[];
  extra_episode_ids: string[];
  extra_episode_indices: number[];
  affected_versions: Record<string, number>;
  affected_episode_count: number;
  resulting_episode_count: number;
  deleted_affected_count: number;
  auto_cleared_subtasks_count: number;
}

export interface ResetDatasetPreviewResponse {
  dataset_id: string;
  total_curated_episodes: number;
  total_source_episodes: number;
  affected_episode_count: number;
  resulting_episode_count: number;
  split_or_merged_episode_count: number;
  trimmed_episode_count: number;
  modified_task_count: number;
  subtask_episode_count: number;
  deleted_episode_count: number;
  auto_cleared_subtasks_count: number;
  history_operations_count: number;
}

export interface ResetDatasetResult {
  dataset_id: string;
  action_label: string;
  affected_episode_count: number;
  resulting_episode_count: number;
  cleared_history_operations: number;
  history: EditHistoryState;
}

export interface ImportDatasetResult {
  dataset_id: string;
  dataset_name: string;
  team_id?: string | null;
  episodes_indexed: number;
  total_frames: number;
  robot_type: string | null;
  message: string;
  warnings?: string[];
}

export type LocalImportMode = "link" | "copy";

export interface LocalImportRequest {
  source_path: string;
  mode: LocalImportMode;
  dataset_name?: string;
  team_id?: string;
}

export interface ImportUploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface ScanResult {
  datasets_scanned: number;
  episodes_indexed: number;
  dataset_ids: string[];
  errors: string[];
}

export interface CompactResolvedClipCamera {
  camera_key: string;
  chunk_index: number;
  file_index: number;
  from_timestamp: number;
  to_timestamp: number;
  source_from_timestamp: number;
  source_to_timestamp: number;
}

export interface CompactResolvedClip {
  clip_index: number;
  source_episode_id: string;
  source_episode_index: number;
  source_total_frames: number;
  start_frame: number;
  end_frame: number;
  frame_count: number;
  timeline_start_frame: number;
  timeline_end_frame: number;
  fps: number;
  chunk_index: number;
  file_index: number;
  from_timestamp: number;
  to_timestamp: number;
  cameras: CompactResolvedClipCamera[];
}

export interface ResolvedDatasetEpisodeItem {
  id: string;
  sort_key?: string;
  version?: number;
  display_order: number;
  episode_index: number;
  length: number;
  duration_s: number;
  task_summary: string;
  is_deleted: boolean;
  clip_count: number;
  is_trimmed: boolean;
  is_merged: boolean;
  is_edited: boolean;
  clip_boundaries: number[];
  clips: CompactResolvedClip[];
}

export interface ResolvedDatasetEpisodesResponse {
  dataset_id: string;
  robot_type: string | null;
  fps: number;
  video_stream_url_template: string;
  cameras: CameraInfo[];
  state_info: AxisGroupInfo | null;
  action_info: AxisGroupInfo | null;
  history: EditHistoryState;
  episodes: ResolvedDatasetEpisodeItem[];
}

export interface PaginatedDatasetEpisodesResponse {
  dataset_id: string;
  robot_type: string | null;
  fps: number;
  video_stream_url_template: string;
  cameras: CameraInfo[];
  state_info: AxisGroupInfo | null;
  action_info: AxisGroupInfo | null;
  history: EditHistoryState;
  total_count: number;
  active_count: number;
  deleted_count: number;
  offset: number;
  limit: number;
  has_more: boolean;
  next_cursor?: string | null;
  episodes: EpisodeSummary[];
  initial_episode_detail: EpisodeDetail | null;
}

export interface WorkspaceBootstrapResponse {
  teams: TeamSummary[];
  selected_team_id: string | null;
  selected_team_role: TeamRole | null;
  selected_team_permissions: TeamPermissions | null;
  datasets: DatasetSummary[];
  selected_dataset_id: string | null;
  initial_page: PaginatedDatasetEpisodesResponse | null;
}

export interface ParquetPreviewResponse {
  episode_id: string;
  parquet_columns: ParquetColumnInfo[];
  preview_rows: ParquetPreviewRow[];
}

export interface EpisodeTelemetryResponse {
  episode_id: string;
  fps: number;
  total_frames: number;
  clip_boundaries: number[];
  state_axis_names: string[];
  action_axis_names: string[];
  state_series: Array<Array<number | null>>;
  action_series: Array<Array<number | null>>;
}

export interface DatasetMutationEvent {
  type: "dataset_mutated";
  dataset_id: string;
  actor_id: string;
  op_type: string;
  action_label: string;
  affected_episode_ids: string[];
  requires_window_sync: boolean;
  changed_fields?: string[];
  timestamp: string;
}

export interface DatasetPresenceEvent {
  type: "presence_changed";
  dataset_id: string;
  actor_id: string | null;
  episode_id: string | null;
  reason: string;
  timestamp: string;
}

export interface PermissionsChangedEvent {
  type: "permissions_changed";
  dataset_id: string;
  can_edit: boolean;
}

export type PresenceMode = "editing" | "viewing";

export interface PresenceParticipant {
  actor_id: string;
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  dataset_id: string;
  episode_id: string | null;
  episode_index: number | null;
  can_edit: boolean;
  mode: PresenceMode;
  has_lock?: boolean;
  acquired_at: string;
  last_heartbeat_at: string;
  expires_at: string;
}

export interface DatasetPresenceResponse {
  dataset_id: string;
  episode_auto_lock?: boolean;
  lease_ttl_s: number;
  participants: PresenceParticipant[];
}

export interface PresenceUpdateResponse extends DatasetPresenceResponse {
  self_presence: PresenceParticipant | null;
}

export interface DatasetActiveUsersSummary {
  dataset_id: string;
  participants: PresenceParticipant[];
}

export interface TeamPresenceResponse {
  team_id: string;
  datasets: DatasetActiveUsersSummary[];
}

export type ExportFormat = "lerobot_v3" | "hdf5";
export type Hdf5ImageCompression = "jpeg" | "uncompressed";

export interface ExportEstimateResponse {
  dataset_id: string;
  export_format: ExportFormat;
  hdf5_compression: Hdf5ImageCompression | null;
  active_episodes: number;
  active_frames: number;
  estimated_bytes: number;
  warning_threshold_bytes: number;
  max_export_bytes: number;
  available_disk_bytes: number | null;
  exceeds_warning: boolean;
  exceeds_limit: boolean;
  exceeds_available_disk: boolean;
  warning_message: string | null;
  limit_error_message: string | null;
}

export interface ExportJobStatus {
  job_id: string;
  dataset_id: string;
  target?: "zip" | "huggingface";
  export_format?: ExportFormat;
  hdf5_compression?: Hdf5ImageCompression | null;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  stage: string;
  progress_percent: number;
  processed_episodes: number;
  total_episodes: number;
  total_shards: number;
  download_url: string | null;
  hf_repo_id?: string | null;
  hf_repo_url?: string | null;
  hf_commit_url?: string | null;
  hf_pr_url?: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface Hdf5ImportOptions {
  fps?: number;
  robot_type?: string;
  default_task?: string;
  swap_bgr_rgb?: boolean;
}

export interface Hdf5UploadSessionResponse {
  session_id: string;
  dataset_name: string;
  file_count: number;
  chunk_size_bytes: number;
  max_upload_bytes: number;
}

export interface Hdf5LocalImportRequest extends Hdf5ImportOptions {
  source_path: string;
  dataset_name?: string;
  team_id?: string;
}

export interface DatasetImportJobStatus {
  job_id: string;
  source_type: "hdf5_files" | "hdf5_zip" | "hdf5_local" | "mcap_files" | "mcap_local";
  dataset_name: string;
  team_id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  stage: string;
  progress_percent: number;
  processed_episodes: number;
  total_episodes: number;
  result: ImportDatasetResult | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export type McapActionMode = "topic" | "none" | "shift_state";

export interface McapTopicSummary {
  topic: string;
  schema_name: string;
  message_encoding: string;
  message_count: number;
  category: "camera" | "vector" | "unsupported";
  supported_fields: string[];
  estimated_hz: number | null;
  duration_s: number | null;
  warning: string | null;
}

export interface McapSuggestedMapping {
  fps: number;
  camera_topics: string[];
  state_topic: string | null;
  state_field: string | null;
  action_mode: McapActionMode;
  action_topic: string | null;
  action_field: string | null;
}

export interface McapInspectResponse {
  filename: string;
  has_summary: boolean;
  duration_s: number | null;
  message_count: number | null;
  topics: McapTopicSummary[];
  suggested_mapping: McapSuggestedMapping | null;
  warnings: string[];
}

export interface McapVectorTopicBinding {
  topic: string;
  field?: string | null;
}

export interface McapCameraBinding {
  topic: string;
  camera_name?: string | null;
}

export interface McapImportOptions {
  fps?: number | null;
  cameras: McapCameraBinding[];
  state_topic?: McapVectorTopicBinding | null;
  action_mode: McapActionMode;
  action_topic?: McapVectorTopicBinding | null;
  include_joint_velocity?: boolean;
  include_joint_effort?: boolean;
  robot_type?: string | null;
  default_task?: string | null;
  swap_bgr_rgb?: boolean;
}

export interface McapLocalImportRequest {
  source_path: string;
  dataset_name?: string;
  team_id?: string;
  options: McapImportOptions;
}

export interface HuggingFaceTokenStatus {
  configured: boolean;
  token_hint: string | null;
  hf_username: string | null;
  updated_at: string | null;
  env_fallback_available: boolean;
  needs_reconfiguration: boolean;
}

export interface HfImportJobCreateRequest {
  repo_id: string;
  revision?: string;
  dataset_name?: string;
  team_id?: string;
  token?: string;
}

export interface HfImportJobStatus {
  job_id: string;
  repo_id: string;
  revision: string | null;
  dataset_name: string | null;
  team_id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  stage: string;
  progress_percent: number;
  downloaded_files: number;
  total_files: number;
  result: ImportDatasetResult | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export type HfExportRepoMode = "existing" | "new";

export interface HfExportJobCreateRequest {
  repo_id: string;
  repo_mode?: HfExportRepoMode;
  overwrite_existing?: boolean;
  private: boolean;
  create_pr: boolean;
  commit_message?: string;
  episodes_per_shard?: number;
  token?: string;
}

export type AuthMode = "password" | "dev";

export interface AuthUser {
  id: string;
  username: string;
  display_name: string;
  email: string | null;
  show_email_to_team: boolean;
  avatar_url: string | null;
  role: string;
  is_dev_account: boolean;
  created_at: string;
  last_login_at: string | null;
}

export interface UpdateProfileRequest {
  display_name: string;
  email: string | null;
  show_email_to_team: boolean;
}

export interface AuthConfig {
  dev_mode_enabled: boolean;
  registration_enabled: boolean;
  invite_links_enabled?: boolean;
  storage_backend?: "local" | "s3";
  supports_local_scan?: boolean;
  supports_local_link?: boolean;
  password_min_length: number;
  password_max_length: number;
  username_min_length: number;
  username_max_length: number;
}

export interface AuthSession {
  user: AuthUser;
  auth_mode: AuthMode;
  expires_at: string;
}

export interface LogoutResponse {
  ok: boolean;
}

export interface DeleteAccountResponse {
  ok: boolean;
  deleted_username: string;
  deleted_personal_datasets: number;
}

export interface ChangeUsernameRequest {
  username: string;
  current_password: string;
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
}

export interface ChangePasswordResponse {
  session: AuthSession;
  revoked_other_sessions: number;
}

export type TeamRole = "owner" | "admin" | "editor" | "viewer" | "custom";
export type AssignableTeamRole = "admin" | "editor" | "viewer" | "custom";

export interface TeamPermissions {
  can_view: boolean;
  can_edit: boolean;
  can_import: boolean;
  can_export: boolean;
  can_delete_dataset: boolean;
  can_move_dataset: boolean;
  can_manage_members: boolean;
  can_manage_team: boolean;
}

export type OverridablePermissionKey =
  | "can_edit"
  | "can_import"
  | "can_export"
  | "can_delete_dataset"
  | "can_move_dataset"
  | "can_manage_members";

export interface TeamSummary {
  id: string;
  slug: string;
  name: string;
  is_personal: boolean;
  is_default: boolean;
  my_role: TeamRole;
  my_permissions: TeamPermissions;
  member_count: number;
  dataset_count: number;
  episode_auto_lock?: boolean;
  allow_invite_links?: boolean;
  created_at: string;
  updated_at: string;
}

export interface TeamMemberSummary {
  user_id: string;
  username: string;
  display_name: string;
  email: string | null;
  avatar_url: string | null;
  role: TeamRole;
  custom_permissions: Partial<Record<OverridablePermissionKey, boolean>>;
  effective_permissions: TeamPermissions;
  joined_at: string;
}

export interface TeamDetailResponse {
  team: TeamSummary;
  members: TeamMemberSummary[];
}

export interface DeleteDatasetResponse {
  ok: boolean;
  dataset_id: string;
  deleted_files: boolean;
}

export interface DeleteTeamResponse {
  ok: boolean;
  deleted_team_id: string;
}

export type CacheClearTarget = "all" | "sprites" | "telemetry" | "objects";

export interface StorageVolumeUsage {
  total_bytes: number;
  used_bytes: number;
  free_bytes: number;
}

export interface TeamStorageBreakdown {
  team_id: string;
  team_name: string;
  is_personal: boolean;
  my_role: TeamRole | string;
  can_clear_cache: boolean;
  dataset_count: number;
  managed_dataset_count: number;
  linked_dataset_count: number;
  unmeasured_dataset_count?: number;
  managed_dataset_bytes: number;
  export_artifact_bytes?: number;
  sprite_cache_bytes: number;
  sprite_cache_files: number;
  telemetry_cache_bytes: number;
  telemetry_cache_files: number;
  total_cache_bytes: number;
}

export interface StorageSummaryResponse {
  storage_backend?: "local" | "s3";
  datasets_volume: StorageVolumeUsage;
  cache_volume: StorageVolumeUsage;
  cache_on_same_volume: boolean;
  total_dataset_count: number;
  managed_dataset_count: number;
  linked_dataset_count: number;
  unmeasured_dataset_count?: number;
  managed_dataset_bytes: number;
  export_artifact_bytes?: number;
  sprite_cache_bytes: number;
  sprite_cache_files: number;
  telemetry_cache_bytes: number;
  telemetry_cache_files: number;
  object_cache_bytes?: number;
  object_cache_files?: number;
  can_clear_object_cache?: boolean;
  total_cache_bytes: number;
  clearable_sprite_cache_bytes: number;
  clearable_sprite_cache_files: number;
  clearable_telemetry_cache_bytes: number;
  clearable_telemetry_cache_files: number;
  clearable_total_cache_bytes: number;
  clearable_team_count: number;
  teams: TeamStorageBreakdown[];
  computed_at: string;
}

export interface ClearPreviewCacheRequest {
  target: CacheClearTarget;
  team_id?: string | null;
}

export interface ClearPreviewCacheResponse {
  target: CacheClearTarget;
  team_id: string | null;
  cleared_team_count: number;
  deleted_bytes: number;
  deleted_files: number;
  sprite_deleted_bytes: number;
  sprite_deleted_files: number;
  telemetry_deleted_bytes: number;
  telemetry_deleted_files: number;
  objects_deleted_bytes?: number;
  objects_deleted_files?: number;
  summary: StorageSummaryResponse;
}

export type TeamAuditCategory = "member" | "dataset" | "team";

export type TeamAuditAction =
  | "dataset.moved"
  | "dataset.deleted"
  | "member.added"
  | "member.role_updated"
  | "member.removed"
  | "member.banned"
  | "member.unbanned"
  | "invite.created"
  | "invite.accepted"
  | "invite.revoked"
  | "team.renamed"
  | "team.settings_updated"
  | "team.ownership_transferred";

export type TeamAuditTargetType = "dataset" | "user" | "team" | "invite";

export interface TeamAuditActor {
  user_id: string | null;
  username: string | null;
  display_name: string | null;
  avatar_url: string | null;
}

export interface DatasetMovedAuditDetails {
  source_team_id: string;
  source_team_name: string;
  target_team_id: string;
  target_team_name: string;
}

export interface DatasetDeletedAuditDetails {
  deleted_files: boolean;
  total_episodes?: number;
}

export type TeamAuditDetails =
  | DatasetMovedAuditDetails
  | DatasetDeletedAuditDetails
  | Record<string, unknown>;

export interface TeamAuditLogEntry {
  id: string;
  team_id: string;
  category: TeamAuditCategory;
  action: TeamAuditAction;
  actor: TeamAuditActor;
  target_type: TeamAuditTargetType;
  target_id: string | null;
  target_name: string;
  details: TeamAuditDetails;
  created_at: string;
}

export interface TeamActivityQueryParams {
  category?: TeamAuditCategory;
  q?: string;
  offset?: number;
  limit?: number;
  cursor?: string;
}

export interface TeamActivityResponse {
  team_id: string;
  items: TeamAuditLogEntry[];
  total_count: number;
  offset: number;
  limit: number;
  has_more: boolean;
  next_cursor?: string | null;
}

export interface RecentEpisodeEditItem {
  episode_id: string;
  dataset_id: string;
  dataset_name: string;
  episode_index: number;
  is_trimmed: boolean;
  is_merged: boolean;
  is_deleted: boolean;
  updated_at: string;
  updated_by_user: EpisodeEditorSummary;
}

export interface TeamRecentEditsResponse {
  team_id: string;
  items: RecentEpisodeEditItem[];
}

export type InviteRole = "viewer" | "editor";
export type InviteExpiryPreset = "1h" | "24h" | "7d" | "30d" | "never";
export type InviteStatus = "active" | "expired" | "exhausted" | "revoked";

export interface TeamInviteSummary {
  id: string;
  team_id: string;
  role: InviteRole;
  label: string | null;
  token_hint: string;
  max_uses: number | null;
  use_count: number;
  status: InviteStatus;
  can_copy: boolean;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_by_username: string | null;
  created_at: string;
}

export interface CreateTeamInvitePayload {
  role: InviteRole;
  expires_in: InviteExpiryPreset;
  max_uses: number | null;
  label?: string | null;
}

export interface CreateTeamInviteResponse {
  invite: TeamInviteSummary;
  token: string;
  invite_path: string;
  invite_url: string | null;
}

export interface InviteLinkResponse {
  invite_id: string;
  token: string;
  invite_path: string;
  invite_url: string | null;
}

export interface RevokeTeamInviteResponse {
  ok: boolean;
  invite: TeamInviteSummary;
}

export interface InvitePreviewResponse {
  team_name: string;
  team_id?: string | null;
  role: InviteRole;
  expires_at: string | null;
  authenticated: boolean;
  already_member: boolean;
  is_dev_account: boolean;
}

export interface AcceptInviteResponse {
  ok: boolean;
  team_id: string;
  team_name: string;
  role: TeamRole;
  already_member: boolean;
}

export interface TeamBanSummary {
  team_id: string;
  user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  reason: string | null;
  banned_by_username: string | null;
  created_at: string;
}

export interface CreateTeamBanPayload {
  user_id?: string;
  username?: string;
  reason?: string | null;
}

export interface RemoveTeamBanResponse {
  ok: boolean;
  team_id: string;
  user_id: string;
}
