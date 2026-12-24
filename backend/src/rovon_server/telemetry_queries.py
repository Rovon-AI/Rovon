"""Parquet telemetry extraction, LRU caching, and episode telemetry queries."""

from __future__ import annotations

import json
import math
import threading
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Generic, TypeVar

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload

from .database import CuratedEpisode, Episode, session_scope
from .editor import EditNotFoundError, parse_curated_id
from .models import AxisGroupInfo, EpisodeTelemetryResponse
from .s3_virtual_root import materialize_s3_virtual_root
from .storage_backend import StorageKeyError, get_storage_backend, resolve_dataset_root_via_backend
from .storage_s3 import S3StorageBackend

TELEMETRY_CACHE_CAPACITY = 128
EPISODE_TELEMETRY_CACHE_CAPACITY = 256
TELEMETRY_ROUND_DECIMALS = 6
EPISODE_INDEX_COLUMN = "episode_index"
STATE_FEATURE_KEY = "observation.state"
ACTION_FEATURE_KEY = "action"

_K = TypeVar("_K")
_V = TypeVar("_V")


@dataclass(frozen=True)
class _CachedEpisodeTelemetry:
    """In-memory transposed state/action sequences for one source episode."""

    state_series: list[list[float | None]]
    action_series: list[list[float | None]]
    frame_count: int


class _BoundedLruCache(Generic[_K, _V]):
    """Thread-safe bounded LRU cache for parsed Parquet previews and telemetry series."""

    def __init__(self, max_entries: int) -> None:
        self._max_entries = max_entries
        self._lock = threading.Lock()
        self._entries: OrderedDict[_K, _V] = OrderedDict()

    def get(self, key: _K) -> _V | None:
        with self._lock:
            value = self._entries.get(key)
            if value is None:
                return None
            self._entries.move_to_end(key)
            return value

    def set(self, key: _K, value: _V) -> None:
        with self._lock:
            if key in self._entries:
                self._entries.move_to_end(key)
            self._entries[key] = value
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)


_telemetry_cache: _BoundedLruCache[tuple[str, str, int], EpisodeTelemetryResponse] = _BoundedLruCache(
    TELEMETRY_CACHE_CAPACITY
)
_episode_telemetry_cache: _BoundedLruCache[tuple[str, int, int, int], _CachedEpisodeTelemetry] = _BoundedLruCache(
    EPISODE_TELEMETRY_CACHE_CAPACITY
)


def _parse_axis_info(raw_json: str | None) -> AxisGroupInfo | None:
    if not raw_json:
        return None
    return AxisGroupInfo.model_validate_json(raw_json)


def _clips_fingerprint(raw_clips: Sequence[dict[str, Any]]) -> str:
    """Compute a stable serialized fingerprint of inclusive clip bounds for cache invalidation."""
    return json.dumps(list(raw_clips), sort_keys=True, separators=(",", ":"))


def _normalize_telemetry_float(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float, np.integer, np.floating)):
        as_float = float(value)
        if math.isnan(as_float) or math.isinf(as_float):
            return None
        return round(as_float, TELEMETRY_ROUND_DECIMALS)
    return None


def _extract_numeric_vector(raw_val: object) -> list[float | None]:
    if raw_val is None:
        return []
    if isinstance(raw_val, np.ndarray):
        return [_normalize_telemetry_float(item) for item in raw_val.tolist()]
    if isinstance(raw_val, (list, tuple)):
        return [_normalize_telemetry_float(item) for item in raw_val]
    scalar = _normalize_telemetry_float(raw_val)
    return [scalar] if scalar is not None else []


def _transpose_series(rows: list[list[float | None]], dimension: int) -> list[list[float | None]]:
    if dimension <= 0 or not rows:
        return []
    return [
        [row[dim_idx] if dim_idx < len(row) else None for row in rows]
        for dim_idx in range(dimension)
    ]


def _build_axis_names(axis_info: AxisGroupInfo | None, dimension: int, prefix: str) -> list[str]:
    names = list(axis_info.axis_names) if axis_info is not None else []
    if len(names) >= dimension:
        return names[:dimension]
    return names + [f"{prefix}_{idx}" for idx in range(len(names), dimension)]


def _arrow_column_to_series(
    col: pa.ChunkedArray,
    expected_rows: int,
) -> list[list[float | None]]:
    """Convert an Arrow state/action column to ``[dim][frame]`` series via vectorized NumPy."""
    if expected_rows <= 0:
        return []

    if (
        pa.types.is_fixed_size_list(col.type)
        and col.null_count == 0
        and (pa.types.is_integer(col.type.value_type) or pa.types.is_floating(col.type.value_type))
    ):
        dim = int(col.type.list_size)
        if dim <= 0:
            return []
        combined = col.combine_chunks()
        if combined.values.null_count == 0:
            arr = (
                combined.values.to_numpy(zero_copy_only=False)
                .astype(np.float64, copy=False)
                .reshape(expected_rows, dim)
            )
            transposed = np.round(arr, TELEMETRY_ROUND_DECIMALS).T
            if np.isfinite(transposed).all():
                return transposed.tolist()
            return [
                [None if not math.isfinite(val) else float(val) for val in row]
                for row in transposed.tolist()
            ]

    if (
        (pa.types.is_integer(col.type) or pa.types.is_floating(col.type))
        and col.null_count == 0
    ):
        arr = col.combine_chunks().to_numpy(zero_copy_only=False).astype(np.float64, copy=False)
        rounded = np.round(arr, TELEMETRY_ROUND_DECIMALS)
        if np.isfinite(rounded).all():
            return [rounded.tolist()]
        return [[None if not math.isfinite(val) else float(val) for val in rounded.tolist()]]

    rows = [_extract_numeric_vector(raw_val) for raw_val in col.to_pylist()]
    dim = max((len(row) for row in rows), default=0)
    return _transpose_series(rows, dim)


def _get_or_load_episode_telemetry(
    parquet_path: Path,
    episode_index: int,
) -> _CachedEpisodeTelemetry:
    """Read and LRU-cache state/action series for one source ``episode_index`` via Arrow filter."""
    if not parquet_path.is_file():
        return _CachedEpisodeTelemetry(state_series=[], action_series=[], frame_count=0)

    stat_res = parquet_path.stat()
    cache_key = (str(parquet_path), stat_res.st_mtime_ns, stat_res.st_size, int(episode_index))
    cached = _episode_telemetry_cache.get(cache_key)
    if cached is not None:
        return cached

    schema_names = set(pq.read_schema(parquet_path).names)
    has_state = STATE_FEATURE_KEY in schema_names
    has_action = ACTION_FEATURE_KEY in schema_names
    if EPISODE_INDEX_COLUMN not in schema_names or (not has_state and not has_action):
        empty_ep = _CachedEpisodeTelemetry(state_series=[], action_series=[], frame_count=0)
        _episode_telemetry_cache.set(cache_key, empty_ep)
        return empty_ep

    read_cols: list[str] = []
    if has_state:
        read_cols.append(STATE_FEATURE_KEY)
    if has_action:
        read_cols.append(ACTION_FEATURE_KEY)

    table = pq.read_table(
        parquet_path,
        columns=read_cols,
        filters=[(EPISODE_INDEX_COLUMN, "==", int(episode_index))],
    )
    frame_count = table.num_rows
    state_series = (
        _arrow_column_to_series(table.column(STATE_FEATURE_KEY), frame_count) if has_state else []
    )
    action_series = (
        _arrow_column_to_series(table.column(ACTION_FEATURE_KEY), frame_count) if has_action else []
    )
    ep_telemetry = _CachedEpisodeTelemetry(
        state_series=state_series,
        action_series=action_series,
        frame_count=frame_count,
    )
    _episode_telemetry_cache.set(cache_key, ep_telemetry)
    return ep_telemetry


def _append_clip_series(
    target_series: list[list[float | None]],
    clip_src_series: list[list[float | None]],
    start_frame: int,
    stop_frame: int,
    clip_len: int,
    prev_cursor: int,
) -> None:
    """Append one clip's sliced channels to ``target_series``, padding missing dimensions/tail."""
    if len(clip_src_series) > len(target_series):
        extra_dims = len(clip_src_series) - len(target_series)
        target_series.extend([[None] * prev_cursor for _ in range(extra_dims)])

    take_len = max(0, stop_frame - start_frame)
    missing_tail = clip_len - take_len
    for dim_idx in range(len(target_series)):
        if dim_idx < len(clip_src_series) and take_len > 0:
            target_series[dim_idx].extend(clip_src_series[dim_idx][start_frame:stop_frame])
        elif take_len > 0:
            target_series[dim_idx].extend([None] * take_len)
        if missing_tail > 0:
            target_series[dim_idx].extend([None] * missing_tail)


def _load_curated_telemetry(
    dataset_root: Path,
    episode_id: str,
    raw_clips: Sequence[dict[str, Any]],
    source_by_id: dict[str, Episode],
    fps: int,
    state_info: AxisGroupInfo | None,
    action_info: AxisGroupInfo | None,
) -> EpisodeTelemetryResponse:
    """Slice concatenated ``observation.state`` / ``action`` series from episode LRU caches."""
    state_series: list[list[float | None]] = []
    action_series: list[list[float | None]] = []
    clip_boundaries: list[int] = []
    local_episodes: dict[tuple[str, int], _CachedEpisodeTelemetry] = {}
    cursor = 0

    for clip_idx, clip in enumerate(raw_clips):
        src_id = str(clip["source_episode_id"])
        src_ep = source_by_id.get(src_id)
        if src_ep is None:
            continue

        start_frame = max(0, int(clip["start_frame"]))
        end_frame = int(clip["end_frame"])
        clip_len = max(0, end_frame - start_frame + 1)
        if clip_len <= 0:
            continue
        if clip_idx > 0:
            clip_boundaries.append(cursor)

        rel_path = src_ep.data_relative_path
        src_ep_idx = int(src_ep.episode_index)
        cache_key = (rel_path, src_ep_idx)
        ep_tel = local_episodes.get(cache_key)
        if ep_tel is None:
            ep_tel = _get_or_load_episode_telemetry(dataset_root / rel_path, src_ep_idx)
            local_episodes[cache_key] = ep_tel

        stop_frame = min(ep_tel.frame_count, start_frame + clip_len)
        if stop_frame < start_frame:
            stop_frame = start_frame

        _append_clip_series(state_series, ep_tel.state_series, start_frame, stop_frame, clip_len, cursor)
        _append_clip_series(action_series, ep_tel.action_series, start_frame, stop_frame, clip_len, cursor)
        cursor += clip_len

    if cursor > 0:
        resolved_state_dim = max(len(state_series), state_info.dimension if state_info else 0)
        if resolved_state_dim > len(state_series):
            state_series.extend([[None] * cursor for _ in range(resolved_state_dim - len(state_series))])
        resolved_action_dim = max(len(action_series), action_info.dimension if action_info else 0)
        if resolved_action_dim > len(action_series):
            action_series.extend([[None] * cursor for _ in range(resolved_action_dim - len(action_series))])
    else:
        resolved_state_dim = 0
        resolved_action_dim = 0
        state_series = []
        action_series = []

    return EpisodeTelemetryResponse(
        episode_id=episode_id,
        fps=fps,
        total_frames=cursor,
        clip_boundaries=clip_boundaries,
        state_axis_names=_build_axis_names(state_info, resolved_state_dim, "state"),
        action_axis_names=_build_axis_names(action_info, resolved_action_dim, "action"),
        state_series=state_series,
        action_series=action_series,
    )


@dataclass(frozen=True)
class _CuratedEpisodeSourceSnapshot:
    """Short-lived DB snapshot of a curated episode, its source episodes, and dataset root."""

    episode_id: str
    dataset_root: Path
    fps: int
    raw_clips: list[dict[str, Any]]
    source_by_id: dict[str, Episode]
    state_info: AxisGroupInfo | None
    action_info: AxisGroupInfo | None


def _load_curated_episode_source_snapshot(
    episode_id: str,
    session: Session | None = None,
) -> _CuratedEpisodeSourceSnapshot | None:
    """Fetch a curated episode, its source episodes, and validated dataset root, then close DB."""
    try:
        curated_uuid = parse_curated_id(episode_id)
    except EditNotFoundError:
        return None

    with session_scope(session) as db:
        ce = db.scalar(
            select(CuratedEpisode)
            .options(joinedload(CuratedEpisode.dataset))
            .where(CuratedEpisode.id == curated_uuid)
        )
        if ce is None:
            return None

        source_ids = [str(c["source_episode_id"]) for c in ce.clips]
        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all()
        }
        dataset = ce.dataset
        dataset_root_path = dataset.root_path
        dataset_fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        state_info = _parse_axis_info(dataset.state_info_json)
        action_info = _parse_axis_info(dataset.action_info_json)
        ce_id_str = str(ce.id)
        raw_clips = list(ce.clips)

    backend = get_storage_backend()
    if isinstance(backend, S3StorageBackend):
        try:
            root_key = backend.normalize_dataset_root_key(dataset_root_path)
        except StorageKeyError:
            return None
        dataset_root = Path(root_key)
    else:
        try:
            dataset_root = resolve_dataset_root_via_backend(dataset_root_path)
        except ValueError:
            return None

    return _CuratedEpisodeSourceSnapshot(
        episode_id=ce_id_str,
        dataset_root=dataset_root,
        fps=dataset_fps,
        raw_clips=raw_clips,
        source_by_id=source_by_id,
        state_info=state_info,
        action_info=action_info,
    )


def get_episode_telemetry(
    episode_id: str,
    session: Session | None = None,
) -> EpisodeTelemetryResponse | None:
    """Return LRU-cached ``observation.state`` / ``action`` arrays for a curated episode."""
    snapshot = _load_curated_episode_source_snapshot(episode_id, session=session)
    if snapshot is None:
        return None

    backend = get_storage_backend()
    is_s3 = isinstance(backend, S3StorageBackend)
    cache_prefix = f"s3:{snapshot.dataset_root.as_posix()}" if is_s3 else str(snapshot.dataset_root)
    cache_key = (
        snapshot.episode_id,
        f"{cache_prefix}:{_clips_fingerprint(snapshot.raw_clips)}",
        snapshot.fps,
    )
    cached = _telemetry_cache.get(cache_key)
    if cached is not None:
        return cached

    if is_s3:
        rel_paths = [
            str(snapshot.source_by_id[str(c["source_episode_id"])].data_relative_path)
            for c in snapshot.raw_clips
            if str(c["source_episode_id"]) in snapshot.source_by_id
        ]
        with materialize_s3_virtual_root(
            backend, snapshot.dataset_root.as_posix(), rel_paths
        ) as view_root:
            telemetry = _load_curated_telemetry(
                dataset_root=view_root,
                episode_id=snapshot.episode_id,
                raw_clips=snapshot.raw_clips,
                source_by_id=snapshot.source_by_id,
                fps=snapshot.fps,
                state_info=snapshot.state_info,
                action_info=snapshot.action_info,
            )
    else:
        telemetry = _load_curated_telemetry(
            dataset_root=snapshot.dataset_root,
            episode_id=snapshot.episode_id,
            raw_clips=snapshot.raw_clips,
            source_by_id=snapshot.source_by_id,
            fps=snapshot.fps,
            state_info=snapshot.state_info,
            action_info=snapshot.action_info,
        )
    _telemetry_cache.set(cache_key, telemetry)
    return telemetry
