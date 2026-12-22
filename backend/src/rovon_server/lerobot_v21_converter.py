"""Lossless LeRobot v2.1 -> v3.0 dataset layout and metadata converter.

Places each episode's Parquet and MP4 files directly into LeRobot v3.0 chunk/file paths
without re-encoding (1 episode = 1 shard file) and rebuilds ``meta/`` into v3.0 format.
"""

from __future__ import annotations

import errno
import json
import logging
import os
import shutil
import threading
from pathlib import Path
from typing import Any

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from .export_parquet import (
    build_v3_episode_schema,
    pool_running_stats,
    write_tasks_parquet,
)
from .import_validation import ImportValidationError, check_cancelled
from .scanner import (
    DEFAULT_CHUNK_SIZE,
    DEFAULT_DATA_PATH,
    DEFAULT_VIDEO_PATH,
    INFO_REL_PATH,
)

logger = logging.getLogger(__name__)

V21_EPISODES_REL_PATH = Path("meta") / "episodes.jsonl"
V21_TASKS_REL_PATH = Path("meta") / "tasks.jsonl"
V21_EPISODES_STATS_REL_PATH = Path("meta") / "episodes_stats.jsonl"
V3_EPISODES_PATH_TEMPLATE = "meta/episodes/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet"
V3_STATS_REL_PATH = Path("meta") / "stats.json"

DEFAULT_V21_DATA_PATH = "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet"
DEFAULT_V21_VIDEO_PATH = (
    "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4"
)
V3_CONVERTED_VERSION = "v3.0"
EPISODE_META_SHARD_SIZE = 1000

_PlannedTransfer = tuple[dict[str, Any], Path, dict[str, Path]]


def _load_jsonl(path: Path) -> list[dict[str, Any]]:
    """Read a JSONL metadata file into a list of dict records."""
    rows: list[dict[str, Any]] = []
    try:
        with path.open("r", encoding="utf-8") as fp:
            for line_no, raw_line in enumerate(fp, start=1):
                line = raw_line.strip()
                if not line:
                    continue
                parsed = json.loads(line)
                if not isinstance(parsed, dict):
                    raise ImportValidationError(
                        f"{path.name} line {line_no} must be a JSON object."
                    )
                rows.append(parsed)
    except ImportValidationError:
        raise
    except (OSError, json.JSONDecodeError) as exc:
        raise ImportValidationError(f"Failed to parse {path.name}: {exc}") from exc
    return rows


def _load_v21_tasks(src_root: Path) -> dict[int, str]:
    """Load optional ``meta/tasks.jsonl`` mapping ``task_index`` -> task text."""
    tasks_path = src_root / V21_TASKS_REL_PATH
    if not tasks_path.is_file():
        return {}
    task_map: dict[int, str] = {}
    for row in _load_jsonl(tasks_path):
        idx = row.get("task_index")
        task_text = row.get("task")
        if isinstance(idx, int) and not isinstance(idx, bool) and task_text is not None:
            task_map[idx] = str(task_text)
    return task_map


def _load_v21_episodes(src_root: Path) -> list[dict[str, Any]]:
    """Load and validate required ``meta/episodes.jsonl`` sorted by ``episode_index``."""
    ep_path = src_root / V21_EPISODES_REL_PATH
    if not ep_path.is_file():
        raise ImportValidationError("Missing required LeRobot v2.1 file: meta/episodes.jsonl.")
    raw_rows = _load_jsonl(ep_path)
    if not raw_rows:
        raise ImportValidationError("Dataset contains zero episodes in meta/episodes.jsonl.")

    seen_indices: set[int] = set()
    validated: list[dict[str, Any]] = []
    for row in raw_rows:
        ep_idx = row.get("episode_index")
        ep_len = row.get("length")
        if not isinstance(ep_idx, int) or isinstance(ep_idx, bool) or ep_idx < 0:
            raise ImportValidationError(
                f"meta/episodes.jsonl contains invalid episode_index: {ep_idx!r}"
            )
        if ep_idx in seen_indices:
            raise ImportValidationError(
                f"meta/episodes.jsonl contains duplicate episode_index: {ep_idx}"
            )
        if not isinstance(ep_len, int) or isinstance(ep_len, bool) or ep_len <= 0:
            raise ImportValidationError(
                f"meta/episodes.jsonl episode {ep_idx} has invalid length: {ep_len!r}"
            )
        seen_indices.add(ep_idx)
        validated.append(row)

    validated.sort(key=lambda r: int(r["episode_index"]))
    return validated


def _extract_stat_count(raw_count: Any) -> int | None:
    if isinstance(raw_count, list) and len(raw_count) == 1:
        val = raw_count[0]
        if isinstance(val, (int, float)) and not isinstance(val, bool) and val > 0:
            return int(val)
    if isinstance(raw_count, (int, float)) and not isinstance(raw_count, bool) and raw_count > 0:
        return int(raw_count)
    return None


def _aggregate_v21_episodes_stats(src_root: Path) -> dict[str, Any]:
    """Aggregate optional ``meta/episodes_stats.jsonl`` into v3.0 ``meta/stats.json`` format."""
    stats_path = src_root / V21_EPISODES_STATS_REL_PATH
    if not stats_path.is_file():
        return {}

    per_feature: dict[str, list[dict[str, Any]]] = {}
    for entry in _load_jsonl(stats_path):
        ep_stats = entry.get("stats")
        if not isinstance(ep_stats, dict):
            continue
        for key, stat_dict in ep_stats.items():
            if not isinstance(stat_dict, dict):
                continue
            per_feature.setdefault(str(key), []).append(stat_dict)

    aggregated: dict[str, Any] = {}
    for key, items in per_feature.items():
        try:
            running: tuple[int, np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None = None
            for item in items:
                count = _extract_stat_count(item.get("count"))
                if count is None or not all(k in item for k in ("min", "max", "mean", "std")):
                    continue
                ep_min = np.asarray(item["min"], dtype=np.float64)
                ep_max = np.asarray(item["max"], dtype=np.float64)
                ep_mean = np.asarray(item["mean"], dtype=np.float64)
                ep_std = np.asarray(item["std"], dtype=np.float64)
                if not (ep_min.shape == ep_max.shape == ep_mean.shape == ep_std.shape):
                    continue
                if running is not None and ep_mean.shape != running[3].shape:
                    continue
                ep_m2 = (ep_std ** 2) * count
                running = pool_running_stats(running, (count, ep_min, ep_max, ep_mean, ep_m2))

            if running is not None:
                total_count, agg_min, agg_max, agg_mean, agg_m2 = running
                std_arr = np.sqrt(np.maximum(0.0, agg_m2 / total_count))
                aggregated[key] = {
                    "min": agg_min.tolist(),
                    "max": agg_max.tolist(),
                    "mean": agg_mean.tolist(),
                    "std": std_arr.tolist(),
                    "count": [total_count],
                }
        except (TypeError, ValueError) as exc:
            logger.warning("Skipping invalid v2.1 stats entry for feature '%s': %s", key, exc)

    return aggregated


def _safe_resolve_under(root: Path, rel_path: str, label: str) -> Path:
    """Resolve ``rel_path`` under ``root`` rejecting path traversal and missing files."""
    if not rel_path or Path(rel_path).is_absolute() or ".." in Path(rel_path).parts:
        raise ImportValidationError(f"Unsafe {label} path in LeRobot v2.1 dataset: {rel_path}")
    candidate = (root / rel_path).resolve()
    if not candidate.is_relative_to(root):
        raise ImportValidationError(f"Unsafe {label} path escapes dataset root: {rel_path}")
    if not candidate.is_file():
        raise ImportValidationError(f"Referenced {label} file missing: {rel_path}")
    return candidate


def _validate_v21_parquet_file(parquet_path: Path, expected_length: int, episode_index: int) -> None:
    """Verify Parquet readability, required ``episode_index`` column, and frame count match."""
    try:
        pf = pq.ParquetFile(parquet_path)
    except Exception as exc:
        raise ImportValidationError(
            f"Corrupted data Parquet for episode {episode_index} ({parquet_path.name}): {exc}"
        ) from exc

    if "episode_index" not in pf.schema_arrow.names:
        raise ImportValidationError(
            f"Data Parquet for episode {episode_index} ({parquet_path.name}) missing 'episode_index' column."
        )
    actual_rows = int(pf.metadata.num_rows)
    if actual_rows != expected_length:
        raise ImportValidationError(
            f"Episode {episode_index} frame count mismatch: meta/episodes.jsonl declares "
            f"{expected_length} rows, but {parquet_path.name} has {actual_rows}."
        )


def _place_file(src: Path, dst: Path, *, move_files: bool) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if not move_files:
        shutil.copy2(src, dst)
        return
    try:
        os.replace(src, dst)
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise
        # Why fallback on EXDEV: supports callers moving across distinct volumes if introduced later.
        shutil.move(str(src), str(dst))


def _normalize_v21_episode_tasks(
    raw_tasks: object,
    task_map: dict[int, str],
    row: dict[str, Any],
) -> list[str]:
    if isinstance(raw_tasks, list):
        cleaned = [str(item) for item in raw_tasks if item is not None and str(item).strip()]
        if cleaned:
            return cleaned
    elif isinstance(raw_tasks, str) and raw_tasks.strip():
        return [raw_tasks.strip()]
    raw_task_idx = row.get("task_index")
    if isinstance(raw_task_idx, int) and not isinstance(raw_task_idx, bool):
        mapped = task_map.get(raw_task_idx)
        if mapped and mapped.strip():
            return [mapped.strip()]
    return ["(unlabeled task)"]


def _write_v3_tasks_metadata(
    dst_root: Path,
    task_map: dict[int, str],
    episode_rows: list[dict[str, Any]],
) -> int:
    ordered_tasks: list[str] = []
    seen: set[str] = set()
    for idx in sorted(task_map.keys()):
        text = task_map[idx].strip()
        if text and text not in seen:
            seen.add(text)
            ordered_tasks.append(text)
    for row in episode_rows:
        for text in row["tasks"]:
            cleaned = str(text).strip()
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                ordered_tasks.append(cleaned)
    if not ordered_tasks:
        ordered_tasks = ["(unlabeled task)"]
    write_tasks_parquet(dst_root, ordered_tasks)
    return len(ordered_tasks)


def _write_v3_episode_parquets(
    dst_root: Path,
    episode_rows: list[dict[str, Any]],
    video_keys: list[str],
    chunks_size: int,
) -> None:
    ep_schema = build_v3_episode_schema(video_keys)
    schema_fields = list(ep_schema)

    for shard_idx, start in enumerate(range(0, len(episode_rows), EPISODE_META_SHARD_SIZE)):
        chunk_idx = shard_idx // chunks_size
        file_idx = shard_idx % chunks_size
        shard_rows = episode_rows[start : start + EPISODE_META_SHARD_SIZE]
        columns: dict[str, list[Any]] = {field.name: [] for field in schema_fields}

        for row in shard_rows:
            row["meta/episodes/chunk_index"] = chunk_idx
            row["meta/episodes/file_index"] = file_idx
            for field in schema_fields:
                columns[field.name].append(row[field.name])

        out_path = dst_root / V3_EPISODES_PATH_TEMPLATE.format(
            chunk_index=chunk_idx,
            file_index=file_idx,
        )
        out_path.parent.mkdir(parents=True, exist_ok=True)
        pq.write_table(
            pa.Table.from_pydict(columns, schema=ep_schema),
            out_path,
            compression="snappy",
        )


def _plan_v21_transfers(
    resolved_src: Path,
    raw_episodes: list[dict[str, Any]],
    *,
    chunks_size: int,
    video_keys: list[str],
    data_template: str,
    video_template: str,
    cancel_event: threading.Event | None,
) -> list[_PlannedTransfer]:
    """Validate all source Parquet/MP4 paths and Parquet metadata before moving or copying."""
    planned: list[_PlannedTransfer] = []
    for ep in raw_episodes:
        check_cancelled(cancel_event)
        ep_idx = int(ep["episode_index"])
        ep_len = int(ep["length"])
        ep_chunk = ep_idx // chunks_size
        try:
            data_rel = data_template.format(episode_chunk=ep_chunk, episode_index=ep_idx)
        except (KeyError, ValueError) as exc:
            raise ImportValidationError(f"Unsupported v2.1 data_path template: {exc}") from exc
        src_data_path = _safe_resolve_under(resolved_src, data_rel, "data Parquet")
        _validate_v21_parquet_file(src_data_path, ep_len, ep_idx)

        src_videos: dict[str, Path] = {}
        for vid_key in video_keys:
            try:
                vid_rel = video_template.format(
                    episode_chunk=ep_chunk,
                    video_key=vid_key,
                    episode_index=ep_idx,
                )
            except (KeyError, ValueError) as exc:
                raise ImportValidationError(
                    f"Unsupported v2.1 video_path template: {exc}"
                ) from exc
            src_videos[vid_key] = _safe_resolve_under(
                resolved_src, vid_rel, f"video MP4 ({vid_key})"
            )

        planned.append((ep, src_data_path, src_videos))
    return planned


def _transfer_and_build_episode_rows(
    dst_root: Path,
    planned_transfers: list[_PlannedTransfer],
    task_map: dict[int, str],
    *,
    chunks_size: int,
    fps: float,
    video_keys: list[str],
    move_files: bool,
    cancel_event: threading.Event | None,
) -> tuple[list[dict[str, Any]], int, int]:
    """Place episode files into v3.0 chunk/file paths and build v3.0 episode metadata rows."""
    dst_root.mkdir(parents=True, exist_ok=True)
    episode_rows: list[dict[str, Any]] = []
    total_frames = 0
    max_chunk_index = 0

    for seq_idx, (ep, src_data_path, src_videos) in enumerate(planned_transfers):
        check_cancelled(cancel_event)
        ep_idx = int(ep["episode_index"])
        ep_len = int(ep["length"])
        chunk_idx = seq_idx // chunks_size
        file_idx = seq_idx % chunks_size
        max_chunk_index = max(max_chunk_index, chunk_idx)

        dst_data_rel = DEFAULT_DATA_PATH.format(chunk_index=chunk_idx, file_index=file_idx)
        _place_file(src_data_path, dst_root / dst_data_rel, move_files=move_files)

        row_dict: dict[str, Any] = {
            "episode_index": ep_idx,
            "tasks": _normalize_v21_episode_tasks(ep.get("tasks"), task_map, ep),
            "length": ep_len,
            "data/chunk_index": chunk_idx,
            "data/file_index": file_idx,
            "dataset_from_index": total_frames,
            "dataset_to_index": total_frames + ep_len,
        }
        duration_s = ep_len / fps
        for vid_key in video_keys:
            dst_vid_rel = DEFAULT_VIDEO_PATH.format(
                video_key=vid_key,
                chunk_index=chunk_idx,
                file_index=file_idx,
            )
            _place_file(src_videos[vid_key], dst_root / dst_vid_rel, move_files=move_files)
            row_dict[f"videos/{vid_key}/chunk_index"] = chunk_idx
            row_dict[f"videos/{vid_key}/file_index"] = file_idx
            row_dict[f"videos/{vid_key}/from_timestamp"] = 0.0
            row_dict[f"videos/{vid_key}/to_timestamp"] = duration_s

        total_frames += ep_len
        episode_rows.append(row_dict)

    return episode_rows, total_frames, max_chunk_index


def convert_v21_to_v3(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    *,
    move_files: bool,
    cancel_event: threading.Event | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Validate a LeRobot v2.1 directory and convert it into a lossless v3.0 directory."""
    check_cancelled(cancel_event)
    resolved_src = src_root.resolve()
    raw_episodes = _load_v21_episodes(resolved_src)
    task_map = _load_v21_tasks(resolved_src)

    try:
        chunks_size = max(1, int(info.get("chunks_size", DEFAULT_CHUNK_SIZE)))
    except (TypeError, ValueError):
        chunks_size = DEFAULT_CHUNK_SIZE
    fps = float(info["fps"])
    features: dict[str, Any] = info.get("features") or {}
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]

    planned_transfers = _plan_v21_transfers(
        resolved_src,
        raw_episodes,
        chunks_size=chunks_size,
        video_keys=video_keys,
        data_template=str(info.get("data_path") or DEFAULT_V21_DATA_PATH),
        video_template=str(info.get("video_path") or DEFAULT_V21_VIDEO_PATH),
        cancel_event=cancel_event,
    )
    episode_rows, total_frames, max_chunk_index = _transfer_and_build_episode_rows(
        dst_root,
        planned_transfers,
        task_map,
        chunks_size=chunks_size,
        fps=fps,
        video_keys=video_keys,
        move_files=move_files,
        cancel_event=cancel_event,
    )

    total_tasks = _write_v3_tasks_metadata(dst_root, task_map, episode_rows)
    _write_v3_episode_parquets(dst_root, episode_rows, video_keys, chunks_size)

    updated_info = dict(info)
    updated_info["codebase_version"] = V3_CONVERTED_VERSION
    updated_info["data_path"] = DEFAULT_DATA_PATH
    updated_info["video_path"] = DEFAULT_VIDEO_PATH if video_keys else None
    updated_info["total_episodes"] = len(episode_rows)
    updated_info["total_frames"] = total_frames
    updated_info["total_tasks"] = total_tasks
    updated_info["total_chunks"] = max_chunk_index + 1
    updated_info["total_videos"] = len(video_keys) * len(episode_rows)
    updated_info["chunks_size"] = chunks_size
    updated_info["splits"] = {"train": f"0:{len(episode_rows)}"}

    (dst_root / "meta").mkdir(parents=True, exist_ok=True)
    (dst_root / INFO_REL_PATH).write_text(
        json.dumps(updated_info, indent=2) + "\n", encoding="utf-8"
    )

    stats_payload = _aggregate_v21_episodes_stats(resolved_src)
    if stats_payload:
        (dst_root / V3_STATS_REL_PATH).write_text(
            json.dumps(stats_payload, indent=2) + "\n", encoding="utf-8"
        )

    return updated_info, episode_rows
