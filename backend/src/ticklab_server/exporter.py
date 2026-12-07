"""LeRobot v3.0+ dataset exporter reflecting curated clips, tasks, and soft deletions."""

from __future__ import annotations

import json
import logging
import shutil
import tempfile
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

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
    dataset_root: Path
    episodes: list[ExportEpisode]
    sources: dict[str, ExportSourceEpisode]


def _resolve_export_fps(info: dict[str, Any]) -> float:
    """Parse ``info['fps']`` as a positive float without truncating fractional rates like 29.97."""
    raw_fps = info.get("fps")
    try:
        fps = float(raw_fps) if raw_fps is not None else DEFAULT_EXPORT_FPS
    except (TypeError, ValueError):
        fps = DEFAULT_EXPORT_FPS
    return fps if fps > 0 else DEFAULT_EXPORT_FPS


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

        curated_rows = list(
            db.scalars(
                select(CuratedEpisode)
                .where(CuratedEpisode.dataset_id == dataset_id, CuratedEpisode.is_deleted.is_(False))
                .order_by(CuratedEpisode.display_order.asc())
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
    curated_rows: list[ExportEpisode],
    source_by_id: dict[str, ExportSourceEpisode],
    task_to_idx: dict[str, int],
) -> tuple[dict[int, dict[str, int]], int]:
    """Concatenate curated clip rows into clean Parquet shards with reindexed timestamps."""
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    fps = _resolve_export_fps(info)
    resolved_src_root = src_root.resolve()

    file_cache: dict[str, pa.Table] = {}
    ep_table_cache: dict[tuple[str, int], pa.Table] = {}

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
            file_cache[src_ep.data_relative_path] = full_tbl

        ep_col_type = full_tbl.schema.field("episode_index").type
        filtered = full_tbl.filter(
            pc.equal(
                full_tbl["episode_index"],
                pa.scalar(int(src_ep.episode_index), type=ep_col_type),
            )
        )
        ep_table_cache[cache_key] = filtered
        return filtered

    dst_path = dst_root / data_template.format(chunk_index=0, file_index=0)
    dst_path.parent.mkdir(parents=True, exist_ok=True)

    first_src_ep = source_by_id[str(curated_rows[0].clips[0]["source_episode_id"])]
    output_schema = _get_source_episode_table(first_src_ep).schema

    data_meta: dict[int, dict[str, int]] = {}
    global_frame_idx = 0

    writer = pq.ParquetWriter(dst_path, schema=output_schema, compression="snappy", use_dictionary=True)
    try:
        for new_ep_idx, ce in enumerate(curated_rows):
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

            ep_table = _replace_column_preserving_type(ep_table, "episode_index", [new_ep_idx] * num_rows)
            ep_table = _replace_column_preserving_type(ep_table, "frame_index", list(range(num_rows)))
            ep_table = _replace_column_preserving_type(
                ep_table, "timestamp", [i / fps for i in range(num_rows)]
            )
            ep_table = _replace_column_preserving_type(
                ep_table, "index", list(range(global_frame_idx, global_frame_idx + num_rows))
            )
            ep_table = _replace_column_preserving_type(ep_table, "task_index", [task_idx] * num_rows)

            writer.write_table(ep_table, row_group_size=max(1, num_rows))
            data_meta[new_ep_idx] = {
                "data/chunk_index": 0,
                "data/file_index": 0,
                "dataset_from_index": global_frame_idx,
                "dataset_to_index": global_frame_idx + num_rows,
            }
            global_frame_idx += num_rows
    finally:
        writer.close()

    return data_meta, global_frame_idx


def _rebuild_videos_for_curated(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    curated_rows: list[ExportEpisode],
    source_by_id: dict[str, ExportSourceEpisode],
) -> tuple[dict[int, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Rebuild concatenated MP4 shards per camera key in parallel following curated clip order."""
    features: dict[str, Any] = info.get("features") or {}
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]
    if not video_keys:
        return {}, {}

    video_template = str(info.get("video_path") or DEFAULT_VIDEO_PATH)
    fps = _resolve_export_fps(info)
    resolved_src_root = src_root.resolve()
    video_meta: dict[int, dict[str, Any]] = {idx: {} for idx in range(len(curated_rows))}
    jobs: list[tuple[str, list[VideoClipSpec], Path]] = []

    for vid_key in video_keys:
        c_col = f"videos/{vid_key}/chunk_index"
        f_col = f"videos/{vid_key}/file_index"
        from_col = f"videos/{vid_key}/from_timestamp"
        to_col = f"videos/{vid_key}/to_timestamp"

        clip_specs: list[VideoClipSpec] = []
        cum_frames = 0

        for new_ep_idx, ce in enumerate(curated_rows):
            ep_start_frame = cum_frames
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

            cum_frames += ep_len
            video_meta[new_ep_idx][c_col] = 0
            video_meta[new_ep_idx][f_col] = 0
            video_meta[new_ep_idx][from_col] = ep_start_frame / fps
            video_meta[new_ep_idx][to_col] = cum_frames / fps

        dst_video = dst_root / video_template.format(video_key=vid_key, chunk_index=0, file_index=0)
        jobs.append((vid_key, clip_specs, dst_video))

    def _run_camera_job(job: tuple[str, list[VideoClipSpec], Path]) -> tuple[str, dict[str, Any]]:
        vid_key, clip_specs, dst_video = job
        rebuild_camera_video(clip_specs, dst_video, fps)
        return vid_key, probe_video_info(dst_video, fps)

    probed_info: dict[str, dict[str, Any]] = {}
    max_workers = min(len(jobs), EXPORT_MAX_PARALLEL_CAMERAS)
    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = [executor.submit(_run_camera_job, job) for job in jobs]
        for future in futures:
            try:
                vid_key, cam_info = future.result()
            except VideoClipExtractionError as exc:
                raise ExportValidationError(str(exc)) from exc
            probed_info[vid_key] = cam_info

    return video_meta, probed_info


def _compute_dataset_stats(
    dst_root: Path,
    info: dict[str, Any],
    data_meta: dict[int, dict[str, int]],
    src_root: Path,
) -> dict[str, Any]:
    """Recompute numeric statistics across exported Parquets and carry over visual stats."""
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
        chunks: list[np.ndarray] = []
        for c_idx, f_idx in unique_files:
            pq_path = dst_root / data_template.format(chunk_index=c_idx, file_index=f_idx)
            schema = pq.read_schema(pq_path)
            if key not in schema.names:
                continue
            col_vals = pq.read_table(pq_path, columns=[key])[key].to_pylist()
            arr = np.asarray(col_vals, dtype=np.float64)
            if arr.ndim == 1:
                arr = arr.reshape(-1, 1)
            chunks.append(arr)
        if chunks:
            joined = np.concatenate(chunks, axis=0)
            stats_out[key] = {
                "min": joined.min(axis=0).tolist(),
                "max": joined.max(axis=0).tolist(),
                "mean": joined.mean(axis=0).tolist(),
                "std": joined.std(axis=0).tolist(),
                "count": [int(joined.shape[0])],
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
    curated_rows: list[ExportEpisode],
    data_meta: dict[int, dict[str, int]],
    video_meta: dict[int, dict[str, Any]],
    probed_video_info: dict[str, dict[str, Any]],
    total_frames: int,
    total_tasks: int,
) -> None:
    """Write clean ``meta/episodes/*/*.parquet``, ``meta/info.json``, and ``meta/stats.json``."""
    features: dict[str, Any] = json.loads(json.dumps(info.get("features") or {}))
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]

    columns: dict[str, list[Any]] = {
        "episode_index": [],
        "tasks": [],
        "length": [],
        "data/chunk_index": [],
        "data/file_index": [],
        "dataset_from_index": [],
        "dataset_to_index": [],
        "meta/episodes/chunk_index": [],
        "meta/episodes/file_index": [],
    }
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
            col_name = f"videos/{vid_key}/{suffix}"
            columns[col_name] = []
            schema_fields.append(pa.field(col_name, arrow_t))

    for new_ep_idx, ce in enumerate(curated_rows):
        ep_len = compute_total_frames(ce.clips)
        columns["episode_index"].append(new_ep_idx)
        columns["tasks"].append([ce.task_text.strip() or "(unlabeled task)"])
        columns["length"].append(ep_len)
        columns["data/chunk_index"].append(data_meta[new_ep_idx]["data/chunk_index"])
        columns["data/file_index"].append(data_meta[new_ep_idx]["data/file_index"])
        columns["dataset_from_index"].append(data_meta[new_ep_idx]["dataset_from_index"])
        columns["dataset_to_index"].append(data_meta[new_ep_idx]["dataset_to_index"])
        columns["meta/episodes/chunk_index"].append(0)
        columns["meta/episodes/file_index"].append(0)

        for vid_key in video_keys:
            for suffix in ("chunk_index", "file_index", "from_timestamp", "to_timestamp"):
                col_name = f"videos/{vid_key}/{suffix}"
                columns[col_name].append(video_meta[new_ep_idx][col_name])

    ep_out_path = dst_root / DEFAULT_EPISODES_PATH.format(chunk_index=0, file_index=0)
    ep_out_path.parent.mkdir(parents=True, exist_ok=True)
    ep_schema = pa.schema(schema_fields)
    pq.write_table(pa.Table.from_pydict(columns, schema=ep_schema), ep_out_path, compression="snappy")

    for vid_key, probed in probed_video_info.items():
        existing_info = dict(features[vid_key].get("info") or {})
        existing_info.update(probed)
        existing_info.setdefault("has_audio", False)
        existing_info.setdefault("is_depth_map", False)
        features[vid_key]["info"] = existing_info

    updated_info = dict(info)
    updated_info["features"] = features
    updated_info["total_episodes"] = len(curated_rows)
    updated_info["total_frames"] = total_frames
    updated_info["total_tasks"] = total_tasks
    updated_info["splits"] = {"train": f"0:{len(curated_rows)}"}
    if "total_chunks" in updated_info:
        updated_info["total_chunks"] = 1
    if "total_videos" in updated_info:
        updated_info["total_videos"] = len(video_keys)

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
) -> tuple[Path, Path, str]:
    """Rebuild a clean LeRobot v3.0+ dataset from active ``curated_episodes`` and zip it.

    Returns ``(temp_dir, zip_path, download_filename)``; caller is responsible for
    cleaning up ``temp_dir`` after streaming ``zip_path``.
    """
    started_at = time.perf_counter()
    snapshot = load_export_snapshot(dataset_id, session=session)
    src_root = snapshot.dataset_root
    curated_rows = snapshot.episodes
    source_by_id = snapshot.sources
    info = json.loads((src_root / INFO_REL_PATH).read_text(encoding="utf-8"))

    temp_dir = Path(tempfile.mkdtemp(prefix="ticklab_export_"))
    try:
        export_root_name = f"{dataset_id}_exported"
        dst_root = temp_dir / export_root_name
        dst_root.mkdir(parents=True, exist_ok=True)

        task_to_idx = _write_curated_tasks_parquet(dst_root, curated_rows)
        data_meta, total_frames = _rebuild_data_parquets(
            src_root, dst_root, info, curated_rows, source_by_id, task_to_idx
        )
        video_meta, probed_video_info = _rebuild_videos_for_curated(
            src_root, dst_root, info, curated_rows, source_by_id
        )
        _write_reindexed_metadata(
            src_root=src_root,
            dst_root=dst_root,
            info=info,
            curated_rows=curated_rows,
            data_meta=data_meta,
            video_meta=video_meta,
            probed_video_info=probed_video_info,
            total_frames=total_frames,
            total_tasks=len(task_to_idx),
        )

        zip_filename = f"{export_root_name}.zip"
        zip_path = temp_dir / zip_filename
        _zip_directory(dst_root, zip_path, export_root_name)

        elapsed_s = time.perf_counter() - started_at
        logger.info(
            "Exported dataset '%s' (%d episodes, %d frames) in %.2fs",
            dataset_id,
            len(curated_rows),
            total_frames,
            elapsed_s,
        )
        return temp_dir, zip_path, zip_filename
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
