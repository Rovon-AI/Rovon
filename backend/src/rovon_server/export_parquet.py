"""Parquet data/metadata reconstruction and streaming stats computation for LeRobot v3.0+ export."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from .editor import compute_total_frames
from .export_types import (
    DEFAULT_EPISODES_PATH,
    EXPORT_EPISODE_TABLE_CACHE_SIZE,
    EXPORT_SOURCE_PARQUET_CACHE_SIZE,
    NUMERIC_STAT_DTYPES,
    STATS_REL_PATH,
    STATS_STREAM_BATCH_SIZE,
    SUBTASKS_REL_PATH,
    BoundedLruDict,
    ExportEpisode,
    ExportProgressCallback,
    ExportShardSpec,
    ExportSourceEpisode,
    ExportValidationError,
    resolve_export_fps,
)
from .scanner import DEFAULT_DATA_PATH, INFO_REL_PATH, TASKS_REL_PATH


def write_tasks_parquet(dst_root: Path, ordered_tasks: list[str]) -> Path:
    """Write ``meta/tasks.parquet`` with contiguous ``0..T-1`` indices."""
    tasks = ordered_tasks or ["(unlabeled task)"]
    dst_tasks_path = dst_root / TASKS_REL_PATH
    dst_tasks_path.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(
        {"task_index": list(range(len(tasks)))},
        index=pd.Index(tasks, name="task"),
    ).to_parquet(dst_tasks_path)
    return dst_tasks_path


def write_curated_tasks_parquet(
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

    write_tasks_parquet(dst_root, ordered_tasks)
    return task_to_idx


def build_v3_episode_schema(video_keys: list[str]) -> pa.Schema:
    """Build the canonical Arrow schema for LeRobot v3.0 ``meta/episodes/*/*.parquet``."""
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
    return pa.schema(schema_fields)


def pool_running_stats(
    current: tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None,
    addition: tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray],
) -> tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Merge ``(count, min, max, mean, m2)`` using Chan's parallel variance formula."""
    add_count, add_min, add_max, add_mean, add_m2 = addition
    if current is None:
        return add_count, add_min, add_max, add_mean, add_m2
    cur_count, cur_min, cur_max, cur_mean, cur_m2 = current
    new_total = cur_count + add_count
    delta = add_mean - cur_mean
    new_mean = cur_mean + delta * (add_count / new_total)
    new_m2 = cur_m2 + add_m2 + (delta ** 2) * (cur_count * add_count / new_total)
    return new_total, np.minimum(cur_min, add_min), np.maximum(cur_max, add_max), new_mean, new_m2


def write_curated_subtasks_parquet(
    dst_root: Path,
    curated_rows: list[ExportEpisode],
) -> int:
    """Write ``meta/subtasks.parquet`` with episode/subtask indices and half-open frame bounds.

    Returns the total number of exported subtask rows. Existing ``data/*.parquet`` schemas
    remain untouched for LeRobot v3.0+ compatibility. Only written when at least one
    episode defines subtasks.
    """
    rows: list[dict[str, Any]] = []
    for ep_idx, ce in enumerate(curated_rows):
        if not ce.subtasks:
            continue
        for sub_idx, sub in enumerate(ce.subtasks):
            rows.append(
                {
                    "episode_index": ep_idx,
                    "subtask_index": sub_idx,
                    "start_frame": int(sub["start_frame"]),
                    "end_frame": int(sub["end_frame"]),
                    "label": str(sub.get("label", "")),
                }
            )
    if not rows:
        return 0

    dst_subtasks_path = dst_root / SUBTASKS_REL_PATH
    dst_subtasks_path.parent.mkdir(parents=True, exist_ok=True)
    table = pa.table(
        {
            "episode_index": pa.array([r["episode_index"] for r in rows], type=pa.int64()),
            "subtask_index": pa.array([r["subtask_index"] for r in rows], type=pa.int64()),
            "start_frame": pa.array([r["start_frame"] for r in rows], type=pa.int64()),
            "end_frame": pa.array([r["end_frame"] for r in rows], type=pa.int64()),
            "label": pa.array([r["label"] for r in rows], type=pa.string()),
        }
    )
    pq.write_table(table, dst_subtasks_path)
    return len(rows)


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


def rebuild_data_parquets(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    shards: list[ExportShardSpec],
    source_by_id: dict[str, ExportSourceEpisode],
    task_to_idx: dict[str, int],
    total_episodes: int,
    on_progress: ExportProgressCallback | None = None,
) -> tuple[dict[int, dict[str, int]], int]:
    """Concatenate curated clip rows into bounded Parquet shards with reindexed timestamps."""
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    fps = resolve_export_fps(info)
    resolved_src_root = src_root.resolve()

    file_cache: BoundedLruDict[str, pa.Table] = BoundedLruDict(EXPORT_SOURCE_PARQUET_CACHE_SIZE)
    ep_table_cache: BoundedLruDict[tuple[str, int], pa.Table] = BoundedLruDict(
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


def compute_dataset_stats(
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
        running: tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None = None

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
                running = pool_running_stats(
                    running, (batch_count, batch_min, batch_max, batch_mean, batch_m2)
                )

        if running is not None:
            total_count, agg_min, agg_max, agg_mean, agg_m2 = running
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


def write_reindexed_metadata(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    shards: list[ExportShardSpec],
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

    ep_schema = build_v3_episode_schema(video_keys)
    schema_fields = list(ep_schema)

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

    stats_payload = compute_dataset_stats(dst_root, updated_info, data_meta, src_root)
    if stats_payload:
        (dst_root / STATS_REL_PATH).write_text(json.dumps(stats_payload, indent=2) + "\n", encoding="utf-8")
