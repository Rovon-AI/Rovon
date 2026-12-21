"""Types, constants, shard builders, and bounded cache helpers for dataset export."""

from __future__ import annotations

from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Generic, TypeVar

from .scanner import DEFAULT_CHUNK_SIZE

EXPORT_MAX_PARALLEL_CAMERAS = 4
DEFAULT_EXPORT_FPS = 30.0
DEFAULT_EPISODES_PATH = "meta/episodes/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet"
STATS_REL_PATH = Path("meta") / "stats.json"
SUBTASKS_REL_PATH = Path("meta") / "subtasks.parquet"
COMPRESSED_MEDIA_EXTENSIONS = {".mp4", ".mkv", ".mov", ".webm", ".png", ".jpg", ".jpeg"}
NUMERIC_STAT_DTYPES = {"float32", "float64", "int64", "int32", "int16", "int8", "uint8"}

DEFAULT_EXPORT_EPISODES_PER_SHARD = 500
EXPORT_SOURCE_PARQUET_CACHE_SIZE = 4
EXPORT_EPISODE_TABLE_CACHE_SIZE = 32
STATS_STREAM_BATCH_SIZE = 65536

ExportProgressCallback = Callable[[str, int, int, int], None]

_K = TypeVar("_K")
_V = TypeVar("_V")


class ExportNotFoundError(LookupError):
    """Raised when the requested dataset does not exist for export."""


class ExportValidationError(ValueError):
    """Raised when no active episodes remain or curated clips cannot be exported."""


@dataclass(frozen=True, slots=True)
class ExportEpisode:
    """Detached snapshot of one active curated episode for lock-free export processing."""

    task_text: str
    clips: list[dict[str, Any]]
    subtasks: tuple[dict[str, Any], ...] = ()


@dataclass(frozen=True, slots=True)
class ExportSourceEpisode:
    """Detached snapshot of physical source episode pointers for lock-free export processing."""

    id: str
    episode_index: int
    data_relative_path: str
    video_segments_json: str


@dataclass(frozen=True, slots=True)
class ExportSnapshot:
    """Complete DB-free input snapshot required to rebuild and package an exported dataset."""

    dataset_id: str
    dataset_name: str
    dataset_root: Path
    episodes: list[ExportEpisode]
    sources: dict[str, ExportSourceEpisode]


@dataclass(frozen=True, slots=True)
class ExportShardSpec:
    """Shard index coordinates and contiguous slice of curated episodes."""

    shard_index: int
    chunk_index: int
    file_index: int
    start_ep_idx: int
    episodes: list[ExportEpisode]


class BoundedLruDict(Generic[_K, _V]):
    """Small bounded LRU dictionary to cap Arrow table memory during 100k-episode export."""

    def __init__(self, max_entries: int) -> None:
        self._max_entries = max(1, max_entries)
        self._entries: OrderedDict[_K, _V] = OrderedDict()

    def get(self, key: _K) -> _V | None:
        val = self._entries.get(key)
        if val is not None:
            self._entries.move_to_end(key)
        return val

    def set(self, key: _K, value: _V) -> None:
        if key in self._entries:
            self._entries.move_to_end(key)
        self._entries[key] = value
        while len(self._entries) > self._max_entries:
            self._entries.popitem(last=False)


def resolve_export_fps(info: dict[str, Any]) -> float:
    """Parse ``info['fps']`` as a positive float without truncating fractional rates like 29.97."""
    raw_fps = info.get("fps")
    try:
        fps = float(raw_fps) if raw_fps is not None else DEFAULT_EXPORT_FPS
    except (TypeError, ValueError):
        fps = DEFAULT_EXPORT_FPS
    return fps if fps > 0 else DEFAULT_EXPORT_FPS


def resolve_chunks_size(info: dict[str, Any]) -> int:
    """Parse ``info['chunks_size']`` with fallback to ``DEFAULT_CHUNK_SIZE``."""
    try:
        chunks_size = int(info.get("chunks_size", DEFAULT_CHUNK_SIZE))
    except (TypeError, ValueError):
        chunks_size = DEFAULT_CHUNK_SIZE
    return max(1, chunks_size)


def build_export_shards(
    curated_rows: list[ExportEpisode],
    info: dict[str, Any],
    episodes_per_shard: int | None,
) -> list[ExportShardSpec]:
    """Partition active curated episodes into contiguous LeRobot export shards."""
    chunks_size = resolve_chunks_size(info)
    shard_size = max(1, episodes_per_shard or min(chunks_size, DEFAULT_EXPORT_EPISODES_PER_SHARD))
    shards: list[ExportShardSpec] = []
    for shard_idx, start in enumerate(range(0, len(curated_rows), shard_size)):
        shards.append(
            ExportShardSpec(
                shard_index=shard_idx,
                chunk_index=shard_idx // chunks_size,
                file_index=shard_idx % chunks_size,
                start_ep_idx=start,
                episodes=curated_rows[start : start + shard_size],
            )
        )
    return shards
