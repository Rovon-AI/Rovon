"""Pydantic API schemas for Rovon backend responses and curation requests."""

from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, Field, StrictBool, field_validator, model_validator

LocalImportMode = Literal["link", "copy"]

ParquetCellValue = str | int | float | bool | None | list[object]


class CameraInfo(BaseModel):
    """Metadata describing a camera stream declared in meta/info.json."""

    key: str
    label: str
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    codec: str | None = None
    pix_fmt: str | None = None
    is_depth_map: bool = False


class AxisGroupInfo(BaseModel):
    """Vector modality metadata (e.g., observation.state or action)."""

    feature_key: str
    dtype: str
    dimension: int
    axis_names: list[str] = Field(default_factory=list)


class EpisodeVideoSegment(BaseModel):
    """MP4 file location and timestamp interval for one camera within an episode."""

    camera_key: str
    label: str
    chunk_index: int
    file_index: int
    relative_path: str
    from_timestamp: float
    to_timestamp: float
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    codec: str | None = None
    stream_url: str


class ClipItem(BaseModel):
    """Inclusive closed frame range ``[start_frame, end_frame]`` inside one source episode."""

    source_episode_id: str
    start_frame: int
    end_frame: int


class ResolvedClipCamera(BaseModel):
    """Resolved physical MP4 shard and clamped timestamps for one camera inside a clip."""

    camera_key: str
    label: str
    chunk_index: int
    file_index: int
    relative_path: str
    from_timestamp: float
    to_timestamp: float
    source_from_timestamp: float
    source_to_timestamp: float
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    codec: str | None = None
    stream_url: str


class ResolvedClipItem(BaseModel):
    """Curated clip resolved with global timeline offsets and per-camera stream URLs."""

    clip_index: int
    source_episode_id: str
    source_episode_index: int
    source_total_frames: int
    start_frame: int
    end_frame: int
    frame_count: int
    timeline_start_frame: int
    timeline_end_frame: int
    fps: int
    chunk_index: int
    file_index: int
    from_timestamp: float
    to_timestamp: float
    cameras: list[ResolvedClipCamera] = Field(default_factory=list)


class EditHistoryState(BaseModel):
    """Current Undo/Redo availability and step metadata for a dataset."""

    can_undo: bool = False
    can_redo: bool = False
    current_step: int = 0
    total_steps: int = 0
    current_action_label: str | None = None
    undo_label: str | None = None
    redo_label: str | None = None


TeamRole = Literal["owner", "admin", "editor", "viewer", "custom"]
AssignableTeamRole = Literal["admin", "editor", "viewer", "custom"]
TEAM_NAME_MAX_LENGTH = 80


def validate_team_name(value: str) -> str:
    """Validate and normalize a workspace/team display name."""
    if not isinstance(value, str):
        raise ValueError("Team name must be a string.")
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Team name is required.")
    if len(cleaned) > TEAM_NAME_MAX_LENGTH:
        raise ValueError(f"Team name must be at most {TEAM_NAME_MAX_LENGTH} characters.")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("Team name contains invalid control characters.")
    return cleaned


class TeamPermissions(BaseModel):
    """Effective capability flags computed for a member within a team."""

    can_view: bool = True
    can_edit: bool = False
    can_import: bool = False
    can_export: bool = False
    can_delete_dataset: bool = False
    can_move_dataset: bool = False
    can_manage_members: bool = False
    can_manage_team: bool = False


class TeamSummary(BaseModel):
    """Summary of a team workspace visible to the authenticated user."""

    id: str
    slug: str
    name: str
    is_personal: bool
    is_default: bool
    my_role: TeamRole
    my_permissions: TeamPermissions
    member_count: int
    dataset_count: int
    episode_auto_lock: bool = False
    allow_invite_links: bool = True
    created_at: str
    updated_at: str


class DatasetSummary(BaseModel):
    """Summary representation of an indexed LeRobot v3.0+ dataset."""

    id: str
    name: str
    team_id: str
    team_name: str | None = None
    created_by: str | None = None
    codebase_version: str
    robot_type: str | None = None
    fps: int
    total_episodes: int
    active_episodes: int = 0
    deleted_episodes: int = 0
    total_frames: int
    total_tasks: int
    cameras: list[CameraInfo] = Field(default_factory=list)
    state_info: AxisGroupInfo | None = None
    action_info: AxisGroupInfo | None = None
    hf_repo_id: str | None = None
    hf_revision: str | None = None
    updated_at: str


class EpisodeEditorSummary(BaseModel):
    """Lightweight user summary for episode attribution (Updated by)."""

    user_id: str
    username: str
    display_name: str
    avatar_url: str | None = None


class EpisodeSummary(BaseModel):
    """Lightweight curated episode entry displayed in the navigation sidebar."""

    id: str
    dataset_id: str
    sort_key: str = ""
    version: int = 1
    display_order: int
    episode_index: int
    length: int
    duration_s: float
    tasks: list[str] = Field(default_factory=list)
    task_summary: str
    is_deleted: bool = False
    clip_count: int = 1
    is_trimmed: bool = False
    is_merged: bool = False
    is_edited: bool = False
    preview_source_episode_index: int | None = None
    preview_start_frame: int = 0
    updated_at: str | None = None
    updated_by_user: EpisodeEditorSummary | None = None


class ParquetColumnInfo(BaseModel):
    """Column name and Arrow type from the episode data Parquet schema."""

    name: str
    arrow_type: str


class CompactResolvedClipCamera(BaseModel):
    """Lightweight camera shard coordinates inside bulk dataset metadata responses."""

    camera_key: str
    chunk_index: int
    file_index: int
    from_timestamp: float
    to_timestamp: float
    source_from_timestamp: float
    source_to_timestamp: float


class CompactResolvedClip(BaseModel):
    """Curated clip timeline segment using top-level camera metadata & URL template."""

    clip_index: int
    source_episode_id: str
    source_episode_index: int
    source_total_frames: int
    start_frame: int
    end_frame: int
    frame_count: int
    timeline_start_frame: int
    timeline_end_frame: int
    fps: int
    chunk_index: int
    file_index: int
    from_timestamp: float
    to_timestamp: float
    cameras: list[CompactResolvedClipCamera] = Field(default_factory=list)


class ResolvedDatasetEpisodeItem(BaseModel):
    """Pre-resolved curated episode entry returned in bulk for instant UI switching."""

    id: str
    sort_key: str = ""
    version: int = 1
    display_order: int
    episode_index: int
    length: int
    duration_s: float
    task_summary: str
    is_deleted: bool = False
    clip_count: int = 1
    is_trimmed: bool = False
    is_merged: bool = False
    is_edited: bool = False
    clip_boundaries: list[int] = Field(default_factory=list)
    clips: list[CompactResolvedClip] = Field(default_factory=list)


class ResolvedDatasetEpisodesResponse(BaseModel):
    """Bulk dataset payload eliminating per-episode detail fetches during navigation."""

    dataset_id: str
    robot_type: str | None = None
    fps: int
    video_stream_url_template: str
    cameras: list[CameraInfo] = Field(default_factory=list)
    state_info: AxisGroupInfo | None = None
    action_info: AxisGroupInfo | None = None
    history: EditHistoryState = Field(default_factory=EditHistoryState)
    episodes: list[ResolvedDatasetEpisodeItem] = Field(default_factory=list)


class PaginatedDatasetEpisodesResponse(BaseModel):
    """Paginated curated episode page with dataset metadata and optional initial episode detail."""

    dataset_id: str
    robot_type: str | None = None
    fps: int
    video_stream_url_template: str
    cameras: list[CameraInfo] = Field(default_factory=list)
    state_info: AxisGroupInfo | None = None
    action_info: AxisGroupInfo | None = None
    history: EditHistoryState = Field(default_factory=EditHistoryState)
    total_count: int
    active_count: int
    deleted_count: int
    offset: int
    limit: int
    has_more: bool
    next_cursor: str | None = None
    episodes: list[EpisodeSummary] = Field(default_factory=list)
    initial_episode_detail: CuratedEpisodeDetail | None = None


class WorkspaceBootstrapResponse(BaseModel):
    """Single-roundtrip initial workspace payload combining teams, datasets, and first episode page."""

    teams: list[TeamSummary] = Field(default_factory=list)
    selected_team_id: str | None = None
    selected_team_role: TeamRole | None = None
    selected_team_permissions: TeamPermissions | None = None
    datasets: list[DatasetSummary] = Field(default_factory=list)
    selected_dataset_id: str | None = None
    initial_page: PaginatedDatasetEpisodesResponse | None = None


class ParquetPreviewResponse(BaseModel):
    """On-demand Parquet table preview returned when inspecting the Data tab."""

    episode_id: str
    parquet_columns: list[ParquetColumnInfo] = Field(default_factory=list)
    preview_rows: list[dict[str, object]] = Field(default_factory=list)


class EpisodeTelemetryResponse(BaseModel):
    """Concatenated observation.state / action timeseries for uPlot canvas waveforms."""

    episode_id: str
    fps: int
    total_frames: int
    clip_boundaries: list[int] = Field(default_factory=list)
    state_axis_names: list[str] = Field(default_factory=list)
    action_axis_names: list[str] = Field(default_factory=list)
    state_series: list[list[float | None]] = Field(default_factory=list)
    action_series: list[list[float | None]] = Field(default_factory=list)


class SubtaskItem(BaseModel):
    """Half-open ``[start_frame, end_frame)`` subtask segment within a curated episode."""

    id: str = Field(min_length=1, max_length=64)
    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=1)
    label: str = Field(default="", max_length=256)


class CuratedEpisodeDetail(BaseModel):
    """Full curated episode payload: resolved clips, camera segments, Parquet preview & history."""

    id: str
    dataset_id: str
    sort_key: str = ""
    version: int = 1
    display_order: int
    episode_index: int
    robot_type: str | None = None
    fps: int
    length: int
    duration_s: float
    tasks: list[str] = Field(default_factory=list)
    task_summary: str
    is_deleted: bool = False
    clips: list[ResolvedClipItem] = Field(default_factory=list)
    clip_boundaries: list[int] = Field(default_factory=list)
    subtasks: list[SubtaskItem] = Field(default_factory=list)
    is_trimmed: bool = False
    is_merged: bool = False
    cameras: list[EpisodeVideoSegment] = Field(default_factory=list)
    state_info: AxisGroupInfo | None = None
    action_info: AxisGroupInfo | None = None
    parquet_columns: list[ParquetColumnInfo] = Field(default_factory=list)
    preview_rows: list[dict[str, object]] = Field(default_factory=list)
    history: EditHistoryState = Field(default_factory=EditHistoryState)
    updated_at: str | None = None
    updated_by_user: EpisodeEditorSummary | None = None


EpisodeDetail = CuratedEpisodeDetail


EditConflictReason = Literal["deleted", "structure_changed", "field_conflict", "history_conflict"]


class EpisodeStatusResult(BaseModel):
    """Response returned when soft-deleting or restoring a curated episode."""

    id: str
    dataset_id: str
    episode_index: int
    version: int = 1
    is_deleted: bool
    history: EditHistoryState | None = None
    auto_merged: bool = False
    merged_fields: list[str] = Field(default_factory=list)
    updated_versions: dict[str, int] = Field(default_factory=dict)


class TrimEpisodeRequest(BaseModel):
    """Inclusive logical frame range ``[start_frame, end_frame]`` to keep."""

    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)
    expected_version: int = Field(ge=1)


class UpdateTaskRequest(BaseModel):
    """Updated natural-language task instruction for a curated episode."""

    task_text: str
    expected_version: int = Field(ge=1)


class UpdateSubtasksRequest(BaseModel):
    """Full replacement of contiguous half-open subtask segments for a curated episode."""

    subtasks: list[SubtaskItem] = Field(default_factory=list)
    expected_version: int = Field(ge=1)


class SplitEpisodeRequest(BaseModel):
    """Zero-based logical frame index where the second part begins."""

    split_at_frame: int = Field(ge=1)
    expected_version: int = Field(ge=1)


class MergeEpisodesRequest(BaseModel):
    """Ordered list of 2+ curated episode IDs to concatenate into one episode."""

    episode_ids: list[str] = Field(min_length=2)
    expected_versions: dict[str, int]


class BulkDeleteEpisodesRequest(BaseModel):
    """List of 1+ curated episode IDs to mark as deleted in a single operation."""

    episode_ids: list[str] = Field(min_length=1)
    expected_versions: dict[str, int]


class BulkRestoreEpisodesRequest(BaseModel):
    """List of 1+ curated episode IDs to restore from deletion in a single operation."""

    episode_ids: list[str] = Field(min_length=1)
    expected_versions: dict[str, int]


class ResetFieldsSelection(BaseModel):
    """Selective reset field flags (all enabled by default for full import-state reset)."""

    reset_structure: bool = True
    reset_trim: bool = True
    reset_task: bool = True
    reset_subtasks: bool = True
    reset_deleted: bool = True


class ResetEpisodesPreviewRequest(ResetFieldsSelection):
    """Request payload to preview the scope and side effects of an episode-level reset."""

    episode_ids: list[str] = Field(min_length=1)


class ResetEpisodesPreviewResponse(BaseModel):
    """Impact preview returned before executing an episode-level reset."""

    dataset_id: str
    requested_episode_ids: list[str] = Field(default_factory=list)
    affected_episode_ids: list[str] = Field(default_factory=list)
    extra_episode_ids: list[str] = Field(default_factory=list)
    extra_episode_indices: list[int] = Field(default_factory=list)
    affected_versions: dict[str, int] = Field(default_factory=dict)
    affected_episode_count: int = Field(ge=0)
    resulting_episode_count: int = Field(ge=0)
    deleted_affected_count: int = Field(ge=0)
    auto_cleared_subtasks_count: int = Field(ge=0)


class ResetEpisodesRequest(ResetFieldsSelection):
    """Request payload to reset 1+ curated episodes back toward their import state."""

    episode_ids: list[str] = Field(min_length=1)
    expected_versions: dict[str, int]


class ResetDatasetRequest(ResetFieldsSelection):
    """Request payload to reset an entire dataset back toward its import state."""


class ResetDatasetPreviewResponse(BaseModel):
    """Impact preview returned before executing a dataset-wide reset."""

    dataset_id: str
    total_curated_episodes: int = Field(ge=0)
    total_source_episodes: int = Field(ge=0)
    affected_episode_count: int = Field(ge=0)
    resulting_episode_count: int = Field(ge=0)
    split_or_merged_episode_count: int = Field(ge=0)
    trimmed_episode_count: int = Field(ge=0)
    modified_task_count: int = Field(ge=0)
    subtask_episode_count: int = Field(ge=0)
    deleted_episode_count: int = Field(ge=0)
    auto_cleared_subtasks_count: int = Field(ge=0)
    history_operations_count: int = Field(ge=0)


class ResetDatasetResult(BaseModel):
    """Response returned after completing a non-undoable dataset-wide reset."""

    dataset_id: str
    action_label: str
    affected_episode_count: int = Field(ge=0)
    resulting_episode_count: int = Field(ge=0)
    cleared_history_operations: int = Field(ge=0)
    history: EditHistoryState


class ReorderClipsRequest(BaseModel):
    """Permutation of current clip indices ``[0..N-1]``."""

    clip_indices: list[int] = Field(min_length=1)
    expected_version: int = Field(ge=1)


class UnmergeClipRequest(BaseModel):
    """Zero-based clip index to extract into its own curated episode."""

    clip_index: int = Field(ge=0)
    expected_version: int = Field(ge=1)


class EditMutationResult(BaseModel):
    """Response returned after any curation mutation, Undo, or Redo."""

    dataset_id: str
    action_label: str
    affected_episode_ids: list[str] = Field(default_factory=list)
    selected_episode_id: str | None = None
    history: EditHistoryState
    episode_detail: CuratedEpisodeDetail | None = None
    auto_merged: bool = False
    merged_fields: list[str] = Field(default_factory=list)
    updated_versions: dict[str, int] = Field(default_factory=dict)


class LocalImportRequest(BaseModel):
    """Request payload for importing a local LeRobot v3.0+ dataset directory."""

    source_path: str = Field(min_length=1)
    mode: LocalImportMode = "link"
    dataset_name: str | None = None
    team_id: str | None = None


class ImportDatasetResult(BaseModel):
    """Summary returned after validating, unpacking, and indexing a ZIP dataset."""

    dataset_id: str
    dataset_name: str
    team_id: str | None = None
    episodes_indexed: int
    total_frames: int
    robot_type: str | None = None
    message: str
    warnings: list[str] = Field(default_factory=list)


class ScanResult(BaseModel):
    """Summary returned by POST /api/scan."""

    datasets_scanned: int
    episodes_indexed: int
    dataset_ids: list[str] = Field(default_factory=list)
    errors: list[str] = Field(default_factory=list)


ExportFormat = Literal["lerobot_v3", "hdf5"]
Hdf5ImageCompression = Literal["jpeg", "uncompressed"]


class ExportJobCreateRequest(BaseModel):
    """Optional configuration for asynchronous sharded dataset export."""

    episodes_per_shard: int | None = Field(default=None, ge=1, le=10000)
    export_format: ExportFormat = "lerobot_v3"
    hdf5_compression: Hdf5ImageCompression = "jpeg"
    jpeg_quality: int = Field(default=90, ge=1, le=100)


class ExportEstimateResponse(BaseModel):
    """Pre-export size estimate, warning flags, and server/disk limit check."""

    dataset_id: str
    export_format: ExportFormat = "lerobot_v3"
    hdf5_compression: Hdf5ImageCompression | None = None
    active_episodes: int = Field(ge=0)
    active_frames: int = Field(ge=0)
    estimated_bytes: int = Field(ge=0)
    warning_threshold_bytes: int = Field(ge=0)
    max_export_bytes: int = Field(ge=0)
    available_disk_bytes: int | None = None
    exceeds_warning: bool = False
    exceeds_limit: bool = False
    exceeds_available_disk: bool = False
    warning_message: str | None = None
    limit_error_message: str | None = None


class ExportJobStatus(BaseModel):
    """Progress and download/publish status of a background dataset export job."""

    job_id: str
    dataset_id: str
    target: Literal["zip", "huggingface"] = "zip"
    export_format: ExportFormat = "lerobot_v3"
    hdf5_compression: Hdf5ImageCompression | None = None
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    stage: str
    progress_percent: int = Field(ge=0, le=100)
    processed_episodes: int = 0
    total_episodes: int = 0
    total_shards: int = 0
    download_url: str | None = None
    hf_repo_id: str | None = None
    hf_repo_url: str | None = None
    hf_commit_url: str | None = None
    hf_pr_url: str | None = None
    error: str | None = None
    created_at: str
    updated_at: str


class Hdf5UploadSessionFileSpec(BaseModel):
    """Declared file metadata for chunked multi-file HDF5 browser upload sessions."""

    filename: str = Field(min_length=1, max_length=255)
    size_bytes: int = Field(gt=0)


class Hdf5UploadSessionCreateRequest(BaseModel):
    """Request to create a staged chunked HDF5 upload session."""

    dataset_name: str | None = Field(default=None, max_length=128)
    team_id: str | None = None
    files: list[Hdf5UploadSessionFileSpec] = Field(min_length=1)
    fps: float = Field(default=50.0, gt=0, le=1000.0)
    robot_type: str | None = Field(default=None, max_length=128)
    default_task: str | None = Field(default=None, max_length=500)
    swap_bgr_rgb: StrictBool = False


class Hdf5UploadSessionResponse(BaseModel):
    """Allocated chunked HDF5 upload session metadata."""

    session_id: str
    dataset_name: str
    file_count: int = Field(ge=1)
    chunk_size_bytes: int = Field(ge=1)
    max_upload_bytes: int = Field(ge=0)


class Hdf5LocalImportJobRequest(BaseModel):
    """Request to start an async ALOHA/ACT HDF5 import from a local folder or file."""

    source_path: str = Field(min_length=1)
    dataset_name: str | None = Field(default=None, max_length=128)
    team_id: str | None = None
    fps: float = Field(default=50.0, gt=0, le=1000.0)
    robot_type: str | None = Field(default=None, max_length=128)
    default_task: str | None = Field(default=None, max_length=500)
    swap_bgr_rgb: StrictBool = False


class DatasetImportJobStatus(BaseModel):
    """Progress and outcome of an asynchronous HDF5 or MCAP dataset import job."""

    job_id: str
    source_type: Literal["hdf5_files", "hdf5_zip", "hdf5_local", "mcap_files", "mcap_local"]
    dataset_name: str
    team_id: str
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    stage: str
    progress_percent: int = Field(ge=0, le=100)
    processed_episodes: int = 0
    total_episodes: int = 0
    result: ImportDatasetResult | None = None
    error: str | None = None
    created_at: str
    updated_at: str


McapActionMode = Literal["topic", "none", "shift_state"]


class McapTopicSummary(BaseModel):
    """Inspected topic entry from an MCAP Summary or message scan."""

    topic: str
    schema_name: str
    message_encoding: str
    message_count: int = 0
    category: Literal["camera", "vector", "unsupported"]
    supported_fields: list[str] = Field(default_factory=list)
    estimated_hz: float | None = None
    duration_s: float | None = None
    warning: str | None = None


class McapSuggestedMapping(BaseModel):
    """Auto-suggested topic-to-LeRobot mapping derived from inspected MCAP topics."""

    fps: float = Field(default=30.0, gt=0, le=1000.0)
    camera_topics: list[str] = Field(default_factory=list)
    state_topic: str | None = None
    state_field: str | None = None
    action_mode: McapActionMode = "none"
    action_topic: str | None = None
    action_field: str | None = None


class McapInspectResponse(BaseModel):
    """Inspection result for MCAP summary slice, uploaded session, or local path."""

    filename: str
    has_summary: bool
    duration_s: float | None = None
    message_count: int | None = None
    topics: list[McapTopicSummary] = Field(default_factory=list)
    suggested_mapping: McapSuggestedMapping | None = None
    warnings: list[str] = Field(default_factory=list)


class McapVectorTopicBindingModel(BaseModel):
    """Explicit binding of one ROS 2 numeric vector topic (and field) to state/action."""

    topic: str = Field(min_length=1, max_length=512)
    field: str | None = Field(default=None, max_length=64)


class McapCameraBindingModel(BaseModel):
    """Explicit binding of one ROS 2 color image topic to a LeRobot camera key."""

    topic: str = Field(min_length=1, max_length=512)
    camera_name: str | None = Field(default=None, max_length=128)


class McapImportOptionsModel(BaseModel):
    """Topic mapping and conversion options for ROS 2 CDR MCAP imports."""

    fps: float | None = Field(default=None, gt=0, le=1000.0)
    cameras: list[McapCameraBindingModel] = Field(default_factory=list)
    state_topic: McapVectorTopicBindingModel | None = None
    action_mode: McapActionMode = "none"
    action_topic: McapVectorTopicBindingModel | None = None
    include_joint_velocity: StrictBool = False
    include_joint_effort: StrictBool = False
    robot_type: str | None = Field(default=None, max_length=128)
    default_task: str | None = Field(default=None, max_length=500)
    swap_bgr_rgb: StrictBool = False


class McapUploadSessionCreateRequest(BaseModel):
    """Request to create a staged chunked MCAP upload session."""

    dataset_name: str | None = Field(default=None, max_length=128)
    team_id: str | None = None
    files: list[Hdf5UploadSessionFileSpec] = Field(min_length=1)
    options: McapImportOptionsModel = Field(default_factory=McapImportOptionsModel)


class McapUploadSessionCommitRequest(BaseModel):
    """Optional override payload when committing a chunked MCAP upload session."""

    options: McapImportOptionsModel | None = None


class McapLocalInspectRequest(BaseModel):
    """Request to inspect topics from a local MCAP file or dataset folder."""

    source_path: str = Field(min_length=1)
    team_id: str | None = None


class McapLocalImportJobRequest(BaseModel):
    """Request to start an async ROS 2 CDR MCAP import from a local folder or file."""

    source_path: str = Field(min_length=1)
    dataset_name: str | None = Field(default=None, max_length=128)
    team_id: str | None = None
    options: McapImportOptionsModel = Field(default_factory=McapImportOptionsModel)


class HuggingFaceTokenStatusResponse(BaseModel):
    """Masked Hugging Face integration status for the authenticated user."""

    configured: bool
    token_hint: str | None = None
    hf_username: str | None = None
    updated_at: str | None = None
    env_fallback_available: bool = False
    needs_reconfiguration: bool = False


class SetHuggingFaceTokenRequest(BaseModel):
    """Payload to validate and securely store a per-user Hugging Face access token."""

    token: str = Field(min_length=1, max_length=512)

    @field_validator("token")
    @classmethod
    def _strip_token(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Hugging Face token is required.")
        if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in cleaned):
            raise ValueError("Hugging Face token contains invalid whitespace or control characters.")
        return cleaned


class HfImportJobCreateRequest(BaseModel):
    """Request to start an asynchronous LeRobot v3.0+ dataset import from Hugging Face Hub."""

    repo_id: str = Field(min_length=1, max_length=200)
    revision: str | None = Field(default=None, max_length=200)
    dataset_name: str | None = Field(default=None, max_length=128)
    team_id: str | None = None
    token: str | None = Field(default=None, max_length=512)


class HfImportJobStatus(BaseModel):
    """Progress and outcome of an asynchronous Hugging Face dataset import job."""

    job_id: str
    repo_id: str
    revision: str | None = None
    dataset_name: str | None = None
    team_id: str
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    stage: str
    progress_percent: int = Field(ge=0, le=100)
    downloaded_files: int = 0
    total_files: int = 0
    result: ImportDatasetResult | None = None
    error: str | None = None
    created_at: str
    updated_at: str


class HfExportJobCreateRequest(BaseModel):
    """Request to push curated LeRobot v3.0+ dataset shards to Hugging Face Hub."""

    repo_id: str = Field(min_length=1, max_length=200)
    repo_mode: Literal["existing", "new"] = "existing"
    overwrite_existing: StrictBool = False
    private: StrictBool = True
    create_pr: StrictBool = False
    commit_message: str | None = Field(default=None, max_length=500)
    episodes_per_shard: int | None = Field(default=None, ge=1, le=10000)
    token: str | None = Field(default=None, max_length=512)


PASSWORD_MIN_LENGTH = 5
PASSWORD_MAX_LENGTH = 20
USERNAME_MIN_LENGTH = 3
USERNAME_MAX_LENGTH = 32
DISPLAY_NAME_MAX_LENGTH = 64
EMAIL_MAX_LENGTH = 254

_PASSWORD_PATTERN = re.compile(r"[A-Za-z0-9]{5,20}")
_USERNAME_PATTERN = re.compile(r"[A-Za-z0-9]{3,32}")
_EMAIL_PATTERN = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@"
    r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)


def validate_password_format(value: str) -> str:
    """Require strict ASCII alphanumeric passwords of 5 to 20 characters (no symbols)."""
    if not isinstance(value, str) or not _PASSWORD_PATTERN.fullmatch(value):
        raise ValueError(
            "Password must be 5 to 20 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed)."
        )
    return value


def validate_username_format(value: str) -> str:
    """Require strict ASCII alphanumeric usernames of 3 to 32 characters (no symbols)."""
    if not isinstance(value, str) or not _USERNAME_PATTERN.fullmatch(value):
        raise ValueError(
            "Username must be 3 to 32 half-width alphanumeric characters (A-Z, a-z, 0-9; symbols are not allowed)."
        )
    return value


def validate_display_name(value: str | None) -> str | None:
    """Normalize optional display name and reject control characters or excessive length."""
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > DISPLAY_NAME_MAX_LENGTH:
        raise ValueError(f"Display name must be at most {DISPLAY_NAME_MAX_LENGTH} characters.")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("Display name contains invalid control characters.")
    return cleaned


def validate_required_display_name(value: str) -> str:
    """Require a non-empty display name within length and character bounds."""
    if not isinstance(value, str):
        raise ValueError("Display name must be a string.")
    cleaned = validate_display_name(value)
    if cleaned is None:
        raise ValueError("Display name is required.")
    return cleaned


def validate_optional_email(value: str | None) -> str | None:
    """Normalize optional email address and validate RFC-like structure without whitespace/control chars."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("Email must be a string.")
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > EMAIL_MAX_LENGTH:
        raise ValueError(f"Email must be at most {EMAIL_MAX_LENGTH} characters.")
    if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in cleaned):
        raise ValueError("Email contains invalid whitespace or control characters.")
    if ".." in cleaned:
        raise ValueError("Email format is invalid.")
    if not _EMAIL_PATTERN.fullmatch(cleaned):
        raise ValueError("Email format is invalid.")
    return cleaned.lower()


class AuthConfigResponse(BaseModel):
    """Public authentication configuration flags and input constraints."""

    dev_mode_enabled: bool
    registration_enabled: bool
    invite_links_enabled: bool = True
    storage_backend: Literal["local", "s3"] = "local"
    supports_local_scan: bool = True
    supports_local_link: bool = True
    password_min_length: int = PASSWORD_MIN_LENGTH
    password_max_length: int = PASSWORD_MAX_LENGTH
    username_min_length: int = USERNAME_MIN_LENGTH
    username_max_length: int = USERNAME_MAX_LENGTH


class RegisterRequest(BaseModel):
    """Account registration payload."""

    username: str
    password: str
    display_name: str | None = None

    @field_validator("username")
    @classmethod
    def _validate_username(cls, value: str) -> str:
        return validate_username_format(value)

    @field_validator("password")
    @classmethod
    def _validate_password(cls, value: str) -> str:
        return validate_password_format(value)

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        return validate_display_name(value)


class LoginRequest(BaseModel):
    """Password login payload."""

    username: str
    password: str

    @field_validator("username")
    @classmethod
    def _validate_username(cls, value: str) -> str:
        return validate_username_format(value)

    @field_validator("password")
    @classmethod
    def _validate_password(cls, value: str) -> str:
        return validate_password_format(value)


class UpdateProfileRequest(BaseModel):
    """Payload for updating the authenticated user's public profile."""

    display_name: str
    email: str | None = None
    show_email_to_team: StrictBool = False

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str) -> str:
        return validate_required_display_name(value)

    @field_validator("email")
    @classmethod
    def _validate_email(cls, value: str | None) -> str | None:
        return validate_optional_email(value)


class AuthUserResponse(BaseModel):
    """Authenticated user profile returned to the frontend."""

    id: str
    username: str
    display_name: str
    email: str | None = None
    show_email_to_team: bool = False
    avatar_url: str | None = None
    role: str
    is_dev_account: bool
    created_at: str
    last_login_at: str | None = None


class AuthSessionResponse(BaseModel):
    """Active authenticated session descriptor."""

    user: AuthUserResponse
    auth_mode: str
    expires_at: str


class LogoutResponse(BaseModel):
    """Confirmation returned after session revocation."""

    ok: bool = True


class DeleteAccountRequest(BaseModel):
    """Payload for permanently deleting the authenticated user's account."""

    password: str = Field(min_length=1, max_length=128)


class DeleteAccountResponse(BaseModel):
    """Confirmation returned after physically deleting a user account."""

    ok: bool = True
    deleted_username: str
    deleted_personal_datasets: int = 0


class ChangeUsernameRequest(BaseModel):
    """Payload for changing the authenticated user's login username with password confirmation."""

    username: str
    current_password: str = Field(min_length=1, max_length=128)

    @field_validator("username")
    @classmethod
    def _validate_username(cls, value: str) -> str:
        return validate_username_format(value)


class ChangePasswordRequest(BaseModel):
    """Payload for changing the authenticated user's password."""

    current_password: str = Field(min_length=1, max_length=128)
    new_password: str

    @field_validator("new_password")
    @classmethod
    def _validate_new_password(cls, value: str) -> str:
        return validate_password_format(value)


class ChangePasswordResponse(BaseModel):
    """Updated rotated session and revoked sibling session count after password change."""

    session: AuthSessionResponse
    revoked_other_sessions: int = Field(ge=0)


class TeamMemberSummary(BaseModel):
    """Team member record with explicit overrides and resolved effective permissions."""

    user_id: str
    username: str
    display_name: str
    email: str | None = None
    avatar_url: str | None = None
    role: TeamRole
    custom_permissions: dict[str, bool] = Field(default_factory=dict)
    effective_permissions: TeamPermissions
    joined_at: str


class TeamDetailResponse(BaseModel):
    """Full team workspace details including member roster."""

    team: TeamSummary
    members: list[TeamMemberSummary] = Field(default_factory=list)


class CreateTeamRequest(BaseModel):
    """Payload for creating a new shared team workspace."""

    name: str

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str) -> str:
        return validate_team_name(value)


class UpdateTeamRequest(BaseModel):
    """Payload for updating an existing shared team workspace."""

    name: str | None = None
    allow_invite_links: StrictBool | None = None

    @field_validator("name")
    @classmethod
    def _validate_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return validate_team_name(value)

    @model_validator(mode="after")
    def _require_at_least_one_field(self) -> UpdateTeamRequest:
        if self.name is None and self.allow_invite_links is None:
            raise ValueError("At least one of 'name' or 'allow_invite_links' must be provided.")
        return self


BAN_REASON_MAX_LENGTH = 200


def validate_optional_ban_reason(value: str | None) -> str | None:
    """Normalize an optional team ban reason and reject control characters or excess length."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("Reason must be a string.")
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > BAN_REASON_MAX_LENGTH:
        raise ValueError(f"Reason must be at most {BAN_REASON_MAX_LENGTH} characters.")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("Reason contains invalid control characters.")
    return cleaned


class CreateTeamBanRequest(BaseModel):
    """Payload for banning a user from a shared team by user ID or username."""

    user_id: str | None = None
    username: str | None = Field(default=None, max_length=64)
    reason: str | None = None

    @field_validator("user_id")
    @classmethod
    def _strip_user_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("username")
    @classmethod
    def _strip_username(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None

    @field_validator("reason")
    @classmethod
    def _validate_reason(cls, value: str | None) -> str | None:
        return validate_optional_ban_reason(value)

    @model_validator(mode="after")
    def _require_target(self) -> CreateTeamBanRequest:
        if self.user_id is None and self.username is None:
            raise ValueError("Either 'user_id' or 'username' is required.")
        return self


class TeamBanSummary(BaseModel):
    """Blacklisted user record for a shared team workspace."""

    team_id: str
    user_id: str
    username: str
    display_name: str
    avatar_url: str | None = None
    reason: str | None = None
    banned_by_username: str | None = None
    created_at: str


class RemoveTeamBanResponse(BaseModel):
    """Confirmation returned after removing a user from a team blacklist."""

    ok: bool = True
    team_id: str
    user_id: str


InviteRole = Literal["viewer", "editor"]
InviteExpiryPreset = Literal["1h", "24h", "7d", "30d", "never"]
InviteStatus = Literal["active", "expired", "exhausted", "revoked"]

INVITE_LABEL_MAX_LENGTH = 64
INVITE_MAX_USES_LIMIT = 1000
INVITE_TOKEN_MIN_LENGTH = 32
INVITE_TOKEN_MAX_LENGTH = 128


def validate_optional_invite_label(value: str | None) -> str | None:
    """Normalize an optional invite label and reject control characters or excess length."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("Label must be a string.")
    cleaned = value.strip()
    if not cleaned:
        return None
    if len(cleaned) > INVITE_LABEL_MAX_LENGTH:
        raise ValueError(f"Label must be at most {INVITE_LABEL_MAX_LENGTH} characters.")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("Label contains invalid control characters.")
    return cleaned


class CreateTeamInviteRequest(BaseModel):
    """Payload for creating a shareable low-privilege team invite link."""

    role: InviteRole = "viewer"
    expires_in: InviteExpiryPreset = "7d"
    max_uses: int | None = Field(default=1, ge=1, le=INVITE_MAX_USES_LIMIT)
    label: str | None = None

    @field_validator("label")
    @classmethod
    def _validate_label(cls, value: str | None) -> str | None:
        return validate_optional_invite_label(value)


class TeamInviteSummary(BaseModel):
    """Non-sensitive metadata describing a team invite link (no plaintext, hash, or ciphertext)."""

    id: str
    team_id: str
    role: InviteRole
    label: str | None = None
    token_hint: str
    max_uses: int | None = None
    use_count: int = Field(ge=0)
    status: InviteStatus
    can_copy: bool = False
    expires_at: str | None = None
    last_used_at: str | None = None
    revoked_at: str | None = None
    created_by_username: str | None = None
    created_at: str


class CreateTeamInviteResponse(BaseModel):
    """Newly created invite link summary alongside the decrypted invite URL payload."""

    invite: TeamInviteSummary
    token: str
    invite_path: str
    invite_url: str | None = None


class InviteLinkResponse(BaseModel):
    """On-demand decrypted invite link payload for authorized managers."""

    invite_id: str
    token: str
    invite_path: str
    invite_url: str | None = None


class RevokeTeamInviteResponse(BaseModel):
    """Confirmation returned after revoking a team invite link."""

    ok: bool = True
    invite: TeamInviteSummary


class InviteTokenRequest(BaseModel):
    """POST body carrying an invite token so secrets never appear in URL query strings."""

    token: str = Field(max_length=256)


class InvitePreviewResponse(BaseModel):
    """Minimal preview returned for a valid invite link (omits internal IDs unless already a member)."""

    team_name: str
    team_id: str | None = None
    role: InviteRole
    expires_at: str | None = None
    authenticated: bool
    already_member: bool = False
    is_dev_account: bool = False


class AcceptInviteResponse(BaseModel):
    """Result of explicitly accepting a team invite link via POST."""

    ok: bool = True
    team_id: str
    team_name: str
    role: TeamRole
    already_member: bool = False


def _validate_strict_custom_permissions_input(value: object) -> object:
    """Reject non-boolean override values (such as 'false' or 1) before Pydantic coercion."""
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ValueError("custom_permissions must be a JSON object.")
    for key, raw_val in value.items():
        if not isinstance(key, str):
            raise ValueError("custom_permissions keys must be strings.")
        if not isinstance(raw_val, bool):
            raise ValueError(f"Permission '{key}' must be a strict boolean (true or false).")
    return value


class AddTeamMemberRequest(BaseModel):
    """Payload for adding an existing Rovon user to a team by username."""

    username: str = Field(min_length=1, max_length=64)
    role: AssignableTeamRole = "viewer"
    custom_permissions: dict[str, StrictBool] | None = None

    @field_validator("username")
    @classmethod
    def _strip_username(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Username is required.")
        return cleaned

    @field_validator("custom_permissions", mode="before")
    @classmethod
    def _strict_custom_permissions(cls, value: object) -> object:
        return _validate_strict_custom_permissions_input(value)


class UpdateTeamMemberRequest(BaseModel):
    """Payload for updating a team member's role and/or partial permission overrides."""

    role: AssignableTeamRole
    custom_permissions: dict[str, StrictBool] | None = None

    @field_validator("custom_permissions", mode="before")
    @classmethod
    def _strict_custom_permissions(cls, value: object) -> object:
        return _validate_strict_custom_permissions_input(value)


class TransferOwnershipRequest(BaseModel):
    """Payload for transferring team ownership to another existing team member."""

    target_user_id: str = Field(min_length=1)


class DeleteTeamResponse(BaseModel):
    """Confirmation returned after deleting an empty team."""

    ok: bool = True
    deleted_team_id: str


class RemoveTeamMemberResponse(BaseModel):
    """Confirmation returned after removing a member or leaving a team."""

    ok: bool = True
    team_id: str
    user_id: str


class MoveDatasetRequest(BaseModel):
    """Payload for moving a dataset to another team."""

    target_team_id: str = Field(min_length=1)


class DeleteDatasetResponse(BaseModel):
    """Confirmation returned after deleting a dataset from a team."""

    ok: bool = True
    dataset_id: str
    deleted_files: bool


CacheClearTarget = Literal["all", "sprites", "telemetry", "objects"]


class StorageVolumeUsage(BaseModel):
    """Disk space usage summary for a storage volume."""

    total_bytes: int = Field(ge=0)
    used_bytes: int = Field(ge=0)
    free_bytes: int = Field(ge=0)


class TeamStorageBreakdown(BaseModel):
    """Per-team dataset storage and preview cache usage summary.

    Note: ``managed_dataset_bytes`` reflects recorded/measured dataset file bytes and
    may differ from cloud bucket billing (incomplete multipart uploads, versioning)
    or per-server local preview caches (``ROVON_CACHE_DIR``).
    """

    team_id: str
    team_name: str
    is_personal: bool
    my_role: str
    can_clear_cache: bool
    dataset_count: int = Field(ge=0)
    managed_dataset_count: int = Field(ge=0)
    linked_dataset_count: int = Field(ge=0)
    unmeasured_dataset_count: int = Field(default=0, ge=0)
    managed_dataset_bytes: int = Field(ge=0)
    export_artifact_bytes: int = Field(default=0, ge=0)
    sprite_cache_bytes: int = Field(ge=0)
    sprite_cache_files: int = Field(ge=0)
    telemetry_cache_bytes: int = Field(ge=0)
    telemetry_cache_files: int = Field(ge=0)
    total_cache_bytes: int = Field(ge=0)


class StorageSummaryResponse(BaseModel):
    """User-scoped dataset volume capacity and preview cache breakdown.

    Note: ``managed_dataset_bytes`` reflects recorded/measured dataset file bytes and
    may differ from cloud bucket billing (incomplete multipart uploads, versioning)
    or per-server local preview caches (``ROVON_CACHE_DIR``).
    """

    storage_backend: Literal["local", "s3"] = "local"
    datasets_volume: StorageVolumeUsage
    cache_volume: StorageVolumeUsage
    cache_on_same_volume: bool
    total_dataset_count: int = Field(ge=0)
    managed_dataset_count: int = Field(ge=0)
    linked_dataset_count: int = Field(ge=0)
    unmeasured_dataset_count: int = Field(default=0, ge=0)
    managed_dataset_bytes: int = Field(ge=0)
    export_artifact_bytes: int = Field(default=0, ge=0)
    sprite_cache_bytes: int = Field(ge=0)
    sprite_cache_files: int = Field(ge=0)
    telemetry_cache_bytes: int = Field(ge=0)
    telemetry_cache_files: int = Field(ge=0)
    object_cache_bytes: int = Field(default=0, ge=0)
    object_cache_files: int = Field(default=0, ge=0)
    can_clear_object_cache: bool = False
    total_cache_bytes: int = Field(ge=0)
    clearable_sprite_cache_bytes: int = Field(ge=0)
    clearable_sprite_cache_files: int = Field(ge=0)
    clearable_telemetry_cache_bytes: int = Field(ge=0)
    clearable_telemetry_cache_files: int = Field(ge=0)
    clearable_total_cache_bytes: int = Field(ge=0)
    clearable_team_count: int = Field(ge=0)
    teams: list[TeamStorageBreakdown]
    computed_at: str


class ClearPreviewCacheRequest(BaseModel):
    """Payload for clearing generated preview caches for authorized teams."""

    target: CacheClearTarget = "all"
    team_id: str | None = None

    @field_validator("team_id")
    @classmethod
    def _normalize_team_id(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None


class ClearPreviewCacheResponse(BaseModel):
    """Result of clearing preview caches along with updated storage summary."""

    target: CacheClearTarget
    team_id: str | None = None
    cleared_team_count: int = Field(ge=0)
    deleted_bytes: int = Field(ge=0)
    deleted_files: int = Field(ge=0)
    sprite_deleted_bytes: int = Field(ge=0)
    sprite_deleted_files: int = Field(ge=0)
    telemetry_deleted_bytes: int = Field(ge=0)
    telemetry_deleted_files: int = Field(ge=0)
    objects_deleted_bytes: int = Field(default=0, ge=0)
    objects_deleted_files: int = Field(default=0, ge=0)
    summary: StorageSummaryResponse


PresenceMode = Literal["editing", "viewing"]


class PresenceParticipant(BaseModel):
    """Active user/tab session viewing or editing within a dataset."""

    actor_id: str
    user_id: str
    username: str
    display_name: str
    avatar_url: str | None = None
    dataset_id: str
    episode_id: str | None = None
    episode_index: int | None = None
    can_edit: bool
    mode: PresenceMode
    has_lock: bool = False
    acquired_at: str
    last_heartbeat_at: str
    expires_at: str


class PresenceUpsertRequest(BaseModel):
    """Heartbeat or episode-switch soft presence payload."""

    episode_id: str | None = None


class DatasetPresenceResponse(BaseModel):
    """Active presence roster for one dataset."""

    dataset_id: str
    episode_auto_lock: bool = False
    lease_ttl_s: int
    participants: list[PresenceParticipant] = Field(default_factory=list)


class PresenceUpdateResponse(DatasetPresenceResponse):
    """Response to a presence heartbeat or episode switch."""

    self_presence: PresenceParticipant | None = None


class DatasetActiveUsersSummary(BaseModel):
    """Active participants grouped per dataset for team-level dataset lists."""

    dataset_id: str
    participants: list[PresenceParticipant] = Field(default_factory=list)


class TeamPresenceResponse(BaseModel):
    """Active presence across all datasets belonging to a team."""

    team_id: str
    datasets: list[DatasetActiveUsersSummary] = Field(default_factory=list)


class SkipHistoryConflictRequest(BaseModel):
    """Request to discard the top conflicting Undo or Redo operation for the caller."""

    direction: Literal["undo", "redo"]


TeamAuditCategory = Literal["member", "dataset", "team"]

TeamAuditAction = Literal[
    "dataset.moved",
    "dataset.deleted",
    "member.added",
    "member.role_updated",
    "member.removed",
    "member.banned",
    "member.unbanned",
    "invite.created",
    "invite.accepted",
    "invite.revoked",
    "team.renamed",
    "team.settings_updated",
    "team.ownership_transferred",
]

TeamAuditTargetType = Literal["dataset", "user", "team", "invite"]


class TeamAuditActor(BaseModel):
    """Actor metadata for a team audit log entry, preserved across user deletion."""

    user_id: str | None = None
    username: str | None = None
    display_name: str | None = None
    avatar_url: str | None = None


class TeamAuditLogEntry(BaseModel):
    """Single audit log entry returned by the team activity endpoint."""

    id: str
    team_id: str
    category: TeamAuditCategory
    action: TeamAuditAction
    actor: TeamAuditActor
    target_type: TeamAuditTargetType
    target_id: str | None = None
    target_name: str
    details: dict[str, object] = Field(default_factory=dict)
    created_at: str


class TeamActivityResponse(BaseModel):
    """Paginated team audit activity log response."""

    team_id: str
    items: list[TeamAuditLogEntry] = Field(default_factory=list)
    total_count: int = Field(ge=0)
    offset: int = Field(ge=0)
    limit: int = Field(ge=1)
    has_more: bool
    next_cursor: str | None = None


class RecentEpisodeEditItem(BaseModel):
    """Compact summary of a recently edited curated episode within a team."""

    episode_id: str
    dataset_id: str
    dataset_name: str
    episode_index: int = Field(ge=0)
    is_trimmed: bool = False
    is_merged: bool = False
    is_deleted: bool = False
    updated_at: str
    updated_by_user: EpisodeEditorSummary


class TeamRecentEditsResponse(BaseModel):
    """Recent curated episode edits across all datasets in a team workspace."""

    team_id: str
    items: list[RecentEpisodeEditItem] = Field(default_factory=list)
