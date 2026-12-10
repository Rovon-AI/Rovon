"""LeRobot v3.0+ sharded, memory-bounded dataset exporter reflecting curated edits."""

from __future__ import annotations

import json
import logging
import shutil
import tempfile
import time
import zipfile
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Generic, TypeVar

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, Episode, resolve_dataset_root, session_scope
from .editor import compute_total_frames
from .scanner import (
    DEFAULT_CHUNK_SIZE,
    DEFAULT_DATA_PATH,
    DEFAULT_VIDEO_PATH,
    INFO_REL_PATH,
    TASKS_REL_PATH,
)
from .video_export import (
    VideoClipExtractionError,
    VideoClipSpec,
    probe_video_info,
    rebuild_camera_video,
)

logger = logging.getLogger(__name__)

# Why 4 workers: PyAV decoding/encoding releases the GIL, so independent camera shards scale cleanly.
EXPORT_MAX_PARALLEL_CAMERAS = 4
DEFAULT_EXPORT_FPS = 30.0
DEFAULT_EPISODES_PATH = "meta/episodes/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet"
STATS_REL_PATH = Path("meta") / "stats.json"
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
class _ExportShardSpec:
    """Shard index coordinates and contiguous slice of curated episodes."""

    shard_index: int
    chunk_index: int
    file_index: int
    start_ep_idx: int
    episodes: list[ExportEpisode]


class _BoundedLruDict(Generic[_K, _V]):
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


def _resolve_export_fps(info: dict[str, Any]) -> float:
    """Parse ``info['fps']`` as a positive float without truncating fractional rates like 29.97."""
    raw_fps = info.get("fps")
    try:
        fps = float(raw_fps) if raw_fps is not None else DEFAULT_EXPORT_FPS
    except (TypeError, ValueError):
        fps = DEFAULT_EXPORT_FPS
    return fps if fps > 0 else DEFAULT_EXPORT_FPS


def _resolve_chunks_size(info: dict[str, Any]) -> int:
    try:
        chunks_size = int(info.get("chunks_size", DEFAULT_CHUNK_SIZE))
    except (TypeError, ValueError):
        chunks_size = DEFAULT_CHUNK_SIZE
    return max(1, chunks_size)


def _build_export_shards(
    curated_rows: list[ExportEpisode],
    info: dict[str, Any],
    episodes_per_shard: int | None,
) -> list[_ExportShardSpec]:
    chunks_size = _resolve_chunks_size(info)
    shard_size = max(1, episodes_per_shard or min(chunks_size, DEFAULT_EXPORT_EPISODES_PER_SHARD))
    shards: list[_ExportShardSpec] = []
    for shard_idx, start in enumerate(range(0, len(curated_rows), shard_size)):
        shards.append(
            _ExportShardSpec(
                shard_index=shard_idx,
                chunk_index=shard_idx // chunks_size,
                file_index=shard_idx % chunks_size,
                start_ep_idx=start,
                episodes=curated_rows[start : start + shard_size],
            )
        )
    return shards


def validate_exportable_dataset(
    dataset_id: str,
    session: Session | None = None,
) -> int:
    """Verify ``dataset_id`` exists on disk and has active episodes, returning active count."""
    with session_scope(session) as db:
        ds = db.get(Dataset, dataset_id)
        if ds is None:
            raise ExportNotFoundError(f"Dataset '{dataset_id}' not found.")
        root_path = str(ds.root_path)
        dataset_name = str(ds.name or ds.id)
        active_ids = list(
            db.scalars(
                select(CuratedEpisode.id)
                .where(CuratedEpisode.dataset_id == dataset_id, CuratedEpisode.is_deleted.is_(False))
            ).all()
        )
    if not active_ids:
        raise ExportValidationError(
            "Cannot export dataset because all episodes are marked as deleted."
        )
    try:
        dataset_root = resolve_dataset_root(root_path)
    except ValueError as exc:
        raise ExportValidationError(str(exc)) from exc
    if not (dataset_root / INFO_REL_PATH).is_file():
        raise ExportNotFoundError(f"Dataset metadata not found for '{dataset_id}'.")
    return len(active_ids)


def load_export_snapshot(
    dataset_id: str,
    session: Session | None = None,
) -> ExportSnapshot:
    """Fetch a minimal DB snapshot of active episodes and close the session before heavy I/O."""
    with session_scope(session) as db:
        ds = db.get(Dataset, dataset_id)
        if ds is None:
            raise ExportNotFoundError(f"Dataset '{dataset_id}' not found.")
        root_path = str(ds.root_path)
        dataset_name = str(ds.name or ds.id)

        curated_rows = list(
            db.scalars(
                select(CuratedEpisode)
                .where(CuratedEpisode.dataset_id == dataset_id, CuratedEpisode.is_deleted.is_(False))
                .order_by(CuratedEpisode.sort_key.asc())
            ).all()
        )
        if not curated_rows:
            raise ExportValidationError(
                "Cannot export dataset because all episodes are marked as deleted."
            )

        episodes = [
            ExportEpisode(
                task_text=str(ce.task_text),
                clips=[
                    {
                        "source_episode_id": str(clip["source_episode_id"]),
                        "start_frame": int(clip["start_frame"]),
                        "end_frame": int(clip["end_frame"]),
                    }
                    for clip in ce.clips
                ],
            )
            for ce in curated_rows
        ]
        source_ids = {
            str(clip["source_episode_id"])
            for ep in episodes
            for clip in ep.clips
        }
        sources = {
            str(ep.id): ExportSourceEpisode(
                id=str(ep.id),
                episode_index=int(ep.episode_index),
                data_relative_path=str(ep.data_relative_path),
                video_segments_json=str(ep.video_segments_json),
            )
            for ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all()
        }

    missing_sources = source_ids - set(sources.keys())
    if missing_sources:
        raise ExportValidationError(
            f"Missing source episode records for export: {', '.join(sorted(missing_sources))}"
        )

    try:
        dataset_root = resolve_dataset_root(root_path)
    except ValueError as exc:
        raise ExportValidationError(str(exc)) from exc

    if not (dataset_root / INFO_REL_PATH).is_file():
        raise ExportNotFoundError(f"Dataset metadata not found for '{dataset_id}'.")

    return ExportSnapshot(
        dataset_id=dataset_id,
        dataset_name=dataset_name,
        dataset_root=dataset_root,
        episodes=episodes,
        sources=sources,
    )


def _write_curated_tasks_parquet(
    dst_root: Path,
    curated_rows: list[ExportEpisode],
) -> dict[str, int]:
    """Rebuild ``meta/tasks.parquet`` with contiguous ``0..T-1`` indices for active tasks."""
    ordered_tasks: list[str] = []
    task_to_idx: dict[str, int] = {}
    for ce in curated_rows:
        text = ce.task_text.strip() or "(unlabeled task)"
        if text not in task_to_idx:
            task_to_idx[text] = len(ordered_tasks)
            ordered_tasks.append(text)

    if not ordered_tasks:
        ordered_tasks = ["(unlabeled task)"]
        task_to_idx[ordered_tasks[0]] = 0

    dst_tasks_path = dst_root / TASKS_REL_PATH
    dst_tasks_path.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(
        {"task_index": list(range(len(ordered_tasks)))},
        index=pd.Index(ordered_tasks, name="task"),
    ).to_parquet(dst_tasks_path)
    return task_to_idx


def _replace_column_preserving_type(
    table: pa.Table,
    col_name: str,
    values: list[Any],
) -> pa.Table:
    """Replace an Arrow table column while preserving its exact field type."""
    col_idx = table.schema.get_field_index(col_name)
    if col_idx < 0:
        return table
    field = table.schema.field(col_idx)
    return table.set_column(col_idx, field, pa.array(values, type=field.type))


def _rebuild_data_parquets(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    shards: list[_ExportShardSpec],
    source_by_id: dict[str, ExportSourceEpisode],
    task_to_idx: dict[str, int],
    total_episodes: int,
    on_progress: ExportProgressCallback | None = None,
) -> tuple[dict[int, dict[str, int]], int]:
    """Concatenate curated clip rows into bounded Parquet shards with reindexed timestamps."""
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    fps = _resolve_export_fps(info)
    resolved_src_root = src_root.resolve()

    file_cache: _BoundedLruDict[str, pa.Table] = _BoundedLruDict(EXPORT_SOURCE_PARQUET_CACHE_SIZE)
    ep_table_cache: _BoundedLruDict[tuple[str, int], pa.Table] = _BoundedLruDict(
        EXPORT_EPISODE_TABLE_CACHE_SIZE
    )

    def _get_source_episode_table(src_ep: ExportSourceEpisode) -> pa.Table:
        cache_key = (src_ep.data_relative_path, int(src_ep.episode_index))
        cached = ep_table_cache.get(cache_key)
        if cached is not None:
            return cached

        full_tbl = file_cache.get(src_ep.data_relative_path)
        if full_tbl is None:
            src_path = (resolved_src_root / src_ep.data_relative_path).resolve()
            if not src_path.is_relative_to(resolved_src_root) or not src_path.is_file():
                raise ExportValidationError(
                    f"Missing source Parquet file '{src_ep.data_relative_path}' for episode {src_ep.id}."
                )
            full_tbl = pq.read_table(src_path)
            file_cache.set(src_ep.data_relative_path, full_tbl)

        ep_col_type = full_tbl.schema.field("episode_index").type
        filtered = full_tbl.filter(
            pc.equal(
                full_tbl["episode_index"],
                pa.scalar(int(src_ep.episode_index), type=ep_col_type),
            )
        )
        ep_table_cache.set(cache_key, filtered)
        return filtered

    first_src_ep = source_by_id[str(shards[0].episodes[0].clips[0]["source_episode_id"])]
    output_schema = _get_source_episode_table(first_src_ep).schema

    data_meta: dict[int, dict[str, int]] = {}
    global_frame_idx = 0
    processed_episodes = 0
    num_shards = len(shards)

    for shard in shards:
        dst_path = dst_root / data_template.format(
            chunk_index=shard.chunk_index,
            file_index=shard.file_index,
        )
        dst_path.parent.mkdir(parents=True, exist_ok=True)
        writer = pq.ParquetWriter(
            dst_path, schema=output_schema, compression="snappy", use_dictionary=True
        )
        try:
            for offset_idx, ce in enumerate(shard.episodes):
                new_ep_idx = shard.start_ep_idx + offset_idx
                clip_tables: list[pa.Table] = []
                for clip in ce.clips:
                    src_ep = source_by_id[str(clip["source_episode_id"])]
                    src_table = _get_source_episode_table(src_ep)
                    start_f = int(clip["start_frame"])
                    end_f = int(clip["end_frame"])
                    clip_len = end_f - start_f + 1
                    if start_f < 0 or clip_len <= 0 or start_f + clip_len > src_table.num_rows:
                        raise ExportValidationError(
                            f"Clip [{start_f}..{end_f}] exceeds Parquet rows ({src_table.num_rows}) "
                            f"for source episode {src_ep.id}."
                        )
                    sliced = src_table.slice(start_f, clip_len)
                    if sliced.schema != output_schema:
                        sliced = sliced.cast(output_schema)
                    clip_tables.append(sliced)

                ep_table = clip_tables[0] if len(clip_tables) == 1 else pa.concat_tables(clip_tables)
                num_rows = ep_table.num_rows
                task_idx = task_to_idx[ce.task_text.strip() or "(unlabeled task)"]

                ep_table = _replace_column_preserving_type(
                    ep_table, "episode_index", [new_ep_idx] * num_rows
                )
                ep_table = _replace_column_preserving_type(
                    ep_table, "frame_index", list(range(num_rows))
                )
                ep_table = _replace_column_preserving_type(
                    ep_table, "timestamp", [i / fps for i in range(num_rows)]
                )
                ep_table = _replace_column_preserving_type(
                    ep_table, "index", list(range(global_frame_idx, global_frame_idx + num_rows))
                )
                ep_table = _replace_column_preserving_type(
                    ep_table, "task_index", [task_idx] * num_rows
                )

                writer.write_table(ep_table, row_group_size=max(1, num_rows))
                data_meta[new_ep_idx] = {
                    "data/chunk_index": shard.chunk_index,
                    "data/file_index": shard.file_index,
                    "dataset_from_index": global_frame_idx,
                    "dataset_to_index": global_frame_idx + num_rows,
                }
                global_frame_idx += num_rows
                processed_episodes += 1
        finally:
            writer.close()

        if on_progress is not None:
            on_progress("writing_parquet", processed_episodes, total_episodes, num_shards)

    return data_meta, global_frame_idx


def _rebuild_videos_for_curated(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    shards: list[_ExportShardSpec],
    source_by_id: dict[str, ExportSourceEpisode],
    total_episodes: int,
    on_progress: ExportProgressCallback | None = None,
) -> tuple[dict[int, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Rebuild sharded MP4 files per camera key in parallel following curated clip order."""
    features: dict[str, Any] = info.get("features") or {}
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]
    if not video_keys:
        return {}, {}

    video_template = str(info.get("video_path") or DEFAULT_VIDEO_PATH)
    fps = _resolve_export_fps(info)
    resolved_src_root = src_root.resolve()
    video_meta: dict[int, dict[str, Any]] = {idx: {} for idx in range(total_episodes)}
    jobs: list[tuple[str, int, list[VideoClipSpec], Path]] = []

    for vid_key in video_keys:
        c_col = f"videos/{vid_key}/chunk_index"
        f_col = f"videos/{vid_key}/file_index"
        from_col = f"videos/{vid_key}/from_timestamp"
        to_col = f"videos/{vid_key}/to_timestamp"

        for shard in shards:
            clip_specs: list[VideoClipSpec] = []
            # Each shard MP4 file starts at timestamp 0.0.
            shard_cum_frames = 0

            for offset_idx, ce in enumerate(shard.episodes):
                new_ep_idx = shard.start_ep_idx + offset_idx
                ep_start_frame = shard_cum_frames
                ep_len = compute_total_frames(ce.clips)
                for clip in ce.clips:
                    src_ep = source_by_id[str(clip["source_episode_id"])]
                    segments: list[dict[str, Any]] = json.loads(src_ep.video_segments_json)
                    seg = next((s for s in segments if str(s["camera_key"]) == vid_key), None)
                    if seg is None:
                        raise ExportValidationError(
                            f"Missing camera '{vid_key}' video segment on source episode {src_ep.id}."
                        )
                    src_video = (resolved_src_root / str(seg["relative_path"])).resolve()
                    if not src_video.is_relative_to(resolved_src_root) or not src_video.is_file():
                        raise ExportValidationError(
                            f"Missing or invalid source video '{seg['relative_path']}' on episode {src_ep.id}."
                        )
                    clip_specs.append(
                        VideoClipSpec(
                            source_path=src_video,
                            segment_from_timestamp=float(seg["from_timestamp"]),
                            start_frame=int(clip["start_frame"]),
                            end_frame=int(clip["end_frame"]),
                        )
                    )

                shard_cum_frames += ep_len
                video_meta[new_ep_idx][c_col] = shard.chunk_index
                video_meta[new_ep_idx][f_col] = shard.file_index
                video_meta[new_ep_idx][from_col] = ep_start_frame / fps
                video_meta[new_ep_idx][to_col] = shard_cum_frames / fps

            dst_video = dst_root / video_template.format(
                video_key=vid_key,
                chunk_index=shard.chunk_index,
                file_index=shard.file_index,
            )
            jobs.append((vid_key, shard.shard_index, clip_specs, dst_video))

    def _run_camera_job(
        job: tuple[str, int, list[VideoClipSpec], Path],
    ) -> tuple[str, int, dict[str, Any] | None]:
        vid_key, shard_idx, clip_specs, dst_video = job
        rebuild_camera_video(clip_specs, dst_video, fps)
        cam_info = probe_video_info(dst_video, fps) if shard_idx == 0 else None
        return vid_key, shard_idx, cam_info

    probed_info: dict[str, dict[str, Any]] = {}
    num_shards = len(shards)
    total_jobs = len(jobs)
    completed_jobs = 0
    max_workers = min(total_jobs, EXPORT_MAX_PARALLEL_CAMERAS)

    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = [executor.submit(_run_camera_job, job) for job in jobs]
        for future in as_completed(futures):
            try:
                vid_key, _shard_idx, cam_info = future.result()
            except VideoClipExtractionError as exc:
                raise ExportValidationError(str(exc)) from exc
            if cam_info is not None:
                probed_info[vid_key] = cam_info
            completed_jobs += 1
            if on_progress is not None and total_jobs > 0:
                scaled_eps = int((completed_jobs * total_episodes) / total_jobs)
                on_progress("encoding_videos", scaled_eps, total_episodes, num_shards)

    return video_meta, probed_info


def _compute_dataset_stats(
    dst_root: Path,
    info: dict[str, Any],
    data_meta: dict[int, dict[str, int]],
    src_root: Path,
) -> dict[str, Any]:
    """Compute numeric statistics via streaming Chan's parallel variance across Parquet shards."""
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    features: dict[str, Any] = info.get("features") or {}
    numeric_keys = [
        k
        for k, ft in features.items()
        if isinstance(ft, dict) and ft.get("dtype") in NUMERIC_STAT_DTYPES
    ]

    unique_files = sorted(
        {(m["data/chunk_index"], m["data/file_index"]) for m in data_meta.values()}
    )
    stats_out: dict[str, Any] = {}
    for key in numeric_keys:
        total_count = 0
        agg_mean: np.ndarray | None = None
        agg_m2: np.ndarray | None = None
        agg_min: np.ndarray | None = None
        agg_max: np.ndarray | None = None

        for c_idx, f_idx in unique_files:
            pq_path = dst_root / data_template.format(chunk_index=c_idx, file_index=f_idx)
            pf = pq.ParquetFile(pq_path)
            if key not in pf.schema_arrow.names:
                continue

            for batch in pf.iter_batches(columns=[key], batch_size=STATS_STREAM_BATCH_SIZE):
                col_vals = batch.column(0).to_pylist()
                if not col_vals:
                    continue
                arr = np.asarray(col_vals, dtype=np.float64)
                if arr.ndim == 1:
                    arr = arr.reshape(-1, 1)
                batch_count = int(arr.shape[0])
                if batch_count <= 0:
                    continue

                batch_min = arr.min(axis=0)
                batch_max = arr.max(axis=0)
                batch_mean = arr.mean(axis=0)
                batch_m2 = ((arr - batch_mean) ** 2).sum(axis=0)

                if total_count == 0:
                    total_count = batch_count
                    agg_mean = batch_mean
                    agg_m2 = batch_m2
                    agg_min = batch_min
                    agg_max = batch_max
                else:
                    assert agg_mean is not None and agg_m2 is not None
                    assert agg_min is not None and agg_max is not None
                    new_total = total_count + batch_count
                    delta = batch_mean - agg_mean
                    agg_mean = agg_mean + delta * (batch_count / new_total)
                    agg_m2 = agg_m2 + batch_m2 + (delta ** 2) * (total_count * batch_count / new_total)
                    agg_min = np.minimum(agg_min, batch_min)
                    agg_max = np.maximum(agg_max, batch_max)
                    total_count = new_total

        if total_count > 0 and agg_mean is not None and agg_m2 is not None:
            assert agg_min is not None and agg_max is not None
            std_arr = np.sqrt(np.maximum(0.0, agg_m2 / total_count))
            stats_out[key] = {
                "min": agg_min.tolist(),
                "max": agg_max.tolist(),
                "mean": agg_mean.tolist(),
                "std": std_arr.tolist(),
                "count": [total_count],
            }

    src_stats_path = src_root / STATS_REL_PATH
    if src_stats_path.is_file():
        try:
            src_stats = json.loads(src_stats_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            src_stats = {}
        if isinstance(src_stats, dict):
            for key, ft in features.items():
                if isinstance(ft, dict) and ft.get("dtype") in ("video", "image") and key in src_stats:
                    # Why carry over source visual stats: recomputing pixel stats requires decoding
                    # every frame; preserving source stats approximates the visual distribution.
                    stats_out[key] = src_stats[key]

    return stats_out


def _write_reindexed_metadata(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    shards: list[_ExportShardSpec],
    data_meta: dict[int, dict[str, int]],
    video_meta: dict[int, dict[str, Any]],
    probed_video_info: dict[str, dict[str, Any]],
    total_episodes: int,
    total_frames: int,
    total_tasks: int,
) -> None:
    """Write sharded ``meta/episodes/*/*.parquet``, ``meta/info.json``, and ``meta/stats.json``."""
    features: dict[str, Any] = json.loads(json.dumps(info.get("features") or {}))
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]

    schema_fields: list[pa.Field] = [
        pa.field("episode_index", pa.int64()),
        pa.field("tasks", pa.list_(pa.string())),
        pa.field("length", pa.int64()),
        pa.field("data/chunk_index", pa.int64()),
        pa.field("data/file_index", pa.int64()),
        pa.field("dataset_from_index", pa.int64()),
        pa.field("dataset_to_index", pa.int64()),
        pa.field("meta/episodes/chunk_index", pa.int64()),
        pa.field("meta/episodes/file_index", pa.int64()),
    ]
    for vid_key in video_keys:
        for suffix, arrow_t in (
            ("chunk_index", pa.int64()),
            ("file_index", pa.int64()),
            ("from_timestamp", pa.float64()),
            ("to_timestamp", pa.float64()),
        ):
            schema_fields.append(pa.field(f"videos/{vid_key}/{suffix}", arrow_t))
    ep_schema = pa.schema(schema_fields)

    for shard in shards:
        columns: dict[str, list[Any]] = {field.name: [] for field in schema_fields}
        for offset_idx, ce in enumerate(shard.episodes):
            new_ep_idx = shard.start_ep_idx + offset_idx
            ep_len = compute_total_frames(ce.clips)
            columns["episode_index"].append(new_ep_idx)
            columns["tasks"].append([ce.task_text.strip() or "(unlabeled task)"])
            columns["length"].append(ep_len)
            columns["data/chunk_index"].append(data_meta[new_ep_idx]["data/chunk_index"])
            columns["data/file_index"].append(data_meta[new_ep_idx]["data/file_index"])
            columns["dataset_from_index"].append(data_meta[new_ep_idx]["dataset_from_index"])
            columns["dataset_to_index"].append(data_meta[new_ep_idx]["dataset_to_index"])
            columns["meta/episodes/chunk_index"].append(shard.chunk_index)
            columns["meta/episodes/file_index"].append(shard.file_index)

            for vid_key in video_keys:
                for suffix in ("chunk_index", "file_index", "from_timestamp", "to_timestamp"):
                    col_name = f"videos/{vid_key}/{suffix}"
                    columns[col_name].append(video_meta[new_ep_idx][col_name])

        ep_out_path = dst_root / DEFAULT_EPISODES_PATH.format(
            chunk_index=shard.chunk_index,
            file_index=shard.file_index,
        )
        ep_out_path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(
            pa.Table.from_pydict(columns, schema=ep_schema),
            ep_out_path,
            compression="snappy",
        )

    for vid_key, probed in probed_video_info.items():
        existing_info = dict(features[vid_key].get("info") or {})
        existing_info.update(probed)
        existing_info.setdefault("has_audio", False)
        existing_info.setdefault("is_depth_map", False)
        features[vid_key]["info"] = existing_info

    max_chunk_index = max((shard.chunk_index for shard in shards), default=0)
    updated_info = dict(info)
    updated_info["features"] = features
    updated_info["total_episodes"] = total_episodes
    updated_info["total_frames"] = total_frames
    updated_info["total_tasks"] = total_tasks
    updated_info["splits"] = {"train": f"0:{total_episodes}"}
    if len(shards) > 1 or "total_chunks" in updated_info:
        updated_info["total_chunks"] = max_chunk_index + 1
    if len(shards) > 1 or "total_videos" in updated_info:
        updated_info["total_videos"] = len(video_keys) * len(shards)

    (dst_root / "meta").mkdir(parents=True, exist_ok=True)
    (dst_root / INFO_REL_PATH).write_text(json.dumps(updated_info, indent=2) + "\n", encoding="utf-8")

    stats_payload = _compute_dataset_stats(dst_root, updated_info, data_meta, src_root)
    if stats_payload:
        (dst_root / STATS_REL_PATH).write_text(json.dumps(stats_payload, indent=2) + "\n", encoding="utf-8")


def _zip_directory(src_dir: Path, zip_path: Path, archive_root_name: str) -> None:
    """Package rebuilt dataset directory into a clean ZIP archive."""
    with zipfile.ZipFile(zip_path, "w") as zf:
        for file_path in sorted(src_dir.rglob("*")):
            if not file_path.is_file():
                continue
            rel = file_path.relative_to(src_dir).as_posix()
            arcname = f"{archive_root_name}/{rel}"
            compress_type = (
                zipfile.ZIP_STORED
                if file_path.suffix.lower() in COMPRESSED_MEDIA_EXTENSIONS
                else zipfile.ZIP_DEFLATED
            )
            zf.write(file_path, arcname=arcname, compress_type=compress_type)


def export_dataset_zip(
    dataset_id: str,
    session: Session | None = None,
    *,
    episodes_per_shard: int | None = None,
    on_progress: ExportProgressCallback | None = None,
) -> tuple[Path, Path, str]:
    """Rebuild a clean sharded LeRobot v3.0+ dataset from active ``curated_episodes`` and zip it.

    Returns ``(temp_dir, zip_path, download_filename)``; caller is responsible for
    cleaning up ``temp_dir`` after streaming ``zip_path``.
    """
    started_at = time.perf_counter()
    snapshot = load_export_snapshot(dataset_id, session=session)
    src_root = snapshot.dataset_root
    curated_rows = snapshot.episodes
    source_by_id = snapshot.sources
    info = json.loads((src_root / INFO_REL_PATH).read_text(encoding="utf-8"))

    shards = _build_export_shards(curated_rows, info, episodes_per_shard)
    total_episodes = len(curated_rows)
    num_shards = len(shards)

    if on_progress is not None:
        on_progress("writing_parquet", 0, total_episodes, num_shards)

    temp_dir = Path(tempfile.mkdtemp(prefix="ticklab_export_"))
    try:
        safe_stem = "".join(
            ch if (ch.isalnum() or ch in "._-") else "_"
            for ch in (snapshot.dataset_name or dataset_id).strip()
        ).strip(".") or dataset_id
        export_root_name = f"{safe_stem}_exported"
        dst_root = temp_dir / export_root_name
        dst_root.mkdir(parents=True, exist_ok=True)

        task_to_idx = _write_curated_tasks_parquet(dst_root, curated_rows)
        data_meta, total_frames = _rebuild_data_parquets(
            src_root,
            dst_root,
            info,
            shards,
            source_by_id,
            task_to_idx,
            total_episodes,
            on_progress=on_progress,
        )
        video_meta, probed_video_info = _rebuild_videos_for_curated(
            src_root,
            dst_root,
            info,
            shards,
            source_by_id,
            total_episodes,
            on_progress=on_progress,
        )
        if on_progress is not None:
            on_progress("writing_metadata", total_episodes, total_episodes, num_shards)
        _write_reindexed_metadata(
            src_root=src_root,
            dst_root=dst_root,
            info=info,
            shards=shards,
            data_meta=data_meta,
            video_meta=video_meta,
            probed_video_info=probed_video_info,
            total_episodes=total_episodes,
            total_frames=total_frames,
            total_tasks=len(task_to_idx),
        )

        if on_progress is not None:
            on_progress("packaging_zip", total_episodes, total_episodes, num_shards)
        zip_filename = f"{export_root_name}.zip"
        zip_path = temp_dir / zip_filename
        _zip_directory(dst_root, zip_path, export_root_name)

        elapsed_s = time.perf_counter() - started_at
        logger.info(
            "Exported dataset '%s' (%d episodes, %d shards, %d frames) in %.2fs",
            dataset_id,
            total_episodes,
            num_shards,
            total_frames,
            elapsed_s,
        )
        return temp_dir, zip_path, zip_filename
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
