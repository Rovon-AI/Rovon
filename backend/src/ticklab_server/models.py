"""Pydantic API schemas for TickLab backend responses."""

from __future__ import annotations

from pydantic import BaseModel, Field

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
    """Lightweight episode entry displayed in the navigation sidebar."""

    id: str
    dataset_id: str
    episode_index: int
    length: int
    duration_s: float
    tasks: list[str] = Field(default_factory=list)
    task_summary: str
    is_deleted: bool = False


class ParquetColumnInfo(BaseModel):
    """Column name and Arrow type from the episode data Parquet schema."""

    name: str
    arrow_type: str


class EpisodeDetail(BaseModel):
    """Full episode inspection payload: metadata, video segments, and Parquet preview."""

    id: str
    dataset_id: str
    episode_index: int
    robot_type: str | None = None
    fps: int
    length: int
    duration_s: float
    tasks: list[str] = Field(default_factory=list)
    task_summary: str
    is_deleted: bool = False
    data_chunk_index: int
    data_file_index: int
    data_relative_path: str
    dataset_from_index: int
    dataset_to_index: int
    cameras: list[EpisodeVideoSegment] = Field(default_factory=list)
    state_info: AxisGroupInfo | None = None
    action_info: AxisGroupInfo | None = None
    parquet_columns: list[ParquetColumnInfo] = Field(default_factory=list)
    preview_rows: list[dict[str, object]] = Field(default_factory=list)


class EpisodeStatusResult(BaseModel):
    """Response returned when soft-deleting or restoring an episode."""

    id: str
    dataset_id: str
    episode_index: int
    is_deleted: bool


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
