"""Pydantic API schemas for TickLab backend responses and curation requests."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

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


class DatasetSummary(BaseModel):
    """Summary representation of an indexed LeRobot v3.0+ dataset."""

    id: str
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
    updated_at: str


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
    """Single-roundtrip initial workspace payload combining datasets and first episode page."""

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
    is_trimmed: bool = False
    is_merged: bool = False
    cameras: list[EpisodeVideoSegment] = Field(default_factory=list)
    state_info: AxisGroupInfo | None = None
    action_info: AxisGroupInfo | None = None
    parquet_columns: list[ParquetColumnInfo] = Field(default_factory=list)
    preview_rows: list[dict[str, object]] = Field(default_factory=list)
    history: EditHistoryState = Field(default_factory=EditHistoryState)


EpisodeDetail = CuratedEpisodeDetail


class EpisodeStatusResult(BaseModel):
    """Response returned when soft-deleting or restoring a curated episode."""

    id: str
    dataset_id: str
    episode_index: int
    version: int = 1
    is_deleted: bool
    history: EditHistoryState | None = None


class TrimEpisodeRequest(BaseModel):
    """Inclusive logical frame range ``[start_frame, end_frame]`` to keep."""

    start_frame: int = Field(ge=0)
    end_frame: int = Field(ge=0)
    expected_version: int | None = Field(default=None, ge=1)


class UpdateTaskRequest(BaseModel):
    """Updated natural-language task instruction for a curated episode."""

    task_text: str
    expected_version: int | None = Field(default=None, ge=1)


class SplitEpisodeRequest(BaseModel):
    """Zero-based logical frame index where the second part begins."""

    split_at_frame: int = Field(ge=1)
    expected_version: int | None = Field(default=None, ge=1)


class MergeEpisodesRequest(BaseModel):
    """Ordered list of 2+ curated episode IDs to concatenate into one episode."""

    episode_ids: list[str] = Field(min_length=2)
    expected_versions: dict[str, int] | None = None


class ReorderClipsRequest(BaseModel):
    """Permutation of current clip indices ``[0..N-1]``."""

    clip_indices: list[int] = Field(min_length=1)
    expected_version: int | None = Field(default=None, ge=1)


class UnmergeClipRequest(BaseModel):
    """Zero-based clip index to extract into its own curated episode."""

    clip_index: int = Field(ge=0)
    expected_version: int | None = Field(default=None, ge=1)


class EditMutationResult(BaseModel):
    """Response returned after any curation mutation, Undo, or Redo."""

    dataset_id: str
    action_label: str
    affected_episode_ids: list[str] = Field(default_factory=list)
    selected_episode_id: str | None = None
    history: EditHistoryState
    episode_detail: CuratedEpisodeDetail | None = None


class LocalImportRequest(BaseModel):
    """Request payload for importing a local LeRobot v3.0+ dataset directory."""

    source_path: str = Field(min_length=1)
    mode: LocalImportMode = "link"
    dataset_name: str | None = None


class ImportDatasetResult(BaseModel):
    """Summary returned after validating, unpacking, and indexing a ZIP dataset."""

    dataset_id: str
    episodes_indexed: int
    total_frames: int
    robot_type: str | None = None
    message: str


class ScanResult(BaseModel):
    """Summary returned by POST /api/scan."""

    datasets_scanned: int
    episodes_indexed: int
    dataset_ids: list[str] = Field(default_factory=list)
    errors: list[str] = Field(default_factory=list)


class ExportJobCreateRequest(BaseModel):
    """Optional configuration for asynchronous sharded dataset export."""

    episodes_per_shard: int | None = Field(default=None, ge=1, le=10000)


class ExportJobStatus(BaseModel):
    """Progress and download status of a background sharded dataset export job."""

    job_id: str
    dataset_id: str
    status: Literal["queued", "running", "completed", "failed"]
    stage: str
    progress_percent: int = Field(ge=0, le=100)
    processed_episodes: int = 0
    total_episodes: int = 0
    total_shards: int = 0
    download_url: str | None = None
    error: str | None = None
    created_at: str
    updated_at: str
