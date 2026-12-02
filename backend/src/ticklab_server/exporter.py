"""LeRobot v3.0+ dataset exporter: filters out deleted episodes and rebuilds ZIP."""

from __future__ import annotations

import json
import shutil
import tempfile
import zipfile
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import Dataset, Episode, get_session, resolve_dataset_root
from .scanner import (
    DEFAULT_CHUNK_SIZE,
    DEFAULT_DATA_PATH,
    DEFAULT_VIDEO_PATH,
    EPISODES_REL_DIR,
    INFO_REL_PATH,
    TASKS_REL_PATH,
)

EXPORT_VIDEO_CODEC = "libx264"
EXPORT_PIX_FMT = "yuv420p"
EXPORT_GOP_SIZE = 15
DEFAULT_EPISODES_PATH = "meta/episodes/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet"
STATS_REL_PATH = Path("meta") / "stats.json"
COMPRESSED_MEDIA_EXTENSIONS = {".mp4", ".mkv", ".mov", ".webm", ".png", ".jpg", ".jpeg"}


class ExportNotFoundError(LookupError):
    """Raised when the requested dataset does not exist for export."""


class ExportValidationError(ValueError):
    """Raised when no active (non-deleted) episodes remain to export."""


def _next_chunk_file(chunk_idx: int, file_idx: int, chunks_size: int) -> tuple[int, int]:
    """Advance sequential (chunk_index, file_index) respecting ``chunks_size``."""
    next_file = file_idx + 1
    if next_file >= chunks_size:
        return chunk_idx + 1, 0
    return chunk_idx, next_file


def _load_export_source(
    dataset_id: str,
    session: Session | None = None,
) -> tuple[Path, list[int]]:
    """Fetch source dataset directory and ordered list of active episode indices."""
    def _query(db: Session) -> tuple[str, list[int]]:
        root_path = db.scalar(select(Dataset.root_path).where(Dataset.id == dataset_id))
        if root_path is None:
            raise ExportNotFoundError(f"Dataset '{dataset_id}' not found.")

        ep_indices = db.scalars(
            select(Episode.episode_index)
            .where(Episode.dataset_id == dataset_id, Episode.is_deleted.is_(False))
            .order_by(Episode.episode_index.asc())
        ).all()
        return root_path, [int(idx) for idx in ep_indices]

    if session is not None:
        root_path, kept_indices = _query(session)
    else:
        with get_session() as db:
            root_path, kept_indices = _query(db)

    if not kept_indices:
        raise ExportValidationError(
            "Cannot export dataset because all episodes are marked as deleted."
        )

    dataset_root = resolve_dataset_root(root_path)
    return dataset_root, kept_indices


def _load_source_episode_rows(src_root: Path) -> dict[int, dict[str, Any]]:
    """Load all rows from ``meta/episodes/*/*.parquet`` keyed by ``episode_index``."""
    ep_files = sorted((src_root / EPISODES_REL_DIR).glob("*/*.parquet"))
    rows_by_idx: dict[int, dict[str, Any]] = {}
    for pq_path in ep_files:
        table = pq.read_table(pq_path)
        for row in table.to_pylist():
            rows_by_idx[int(row["episode_index"])] = row
    return rows_by_idx


def _collect_kept_task_mapping(
    src_root: Path,
    dst_root: Path,
    src_episodes: dict[int, dict[str, Any]],
    kept_indices: list[int],
    used_task_indices: set[int],
) -> tuple[dict[int, int], int]:
    """Rebuild ``meta/tasks.parquet`` for active episodes and return old->new task_index map."""
    tasks_src = src_root / TASKS_REL_PATH
    ordered_tasks: list[str] = []
    task_mapping: dict[int, int] = {}

    if tasks_src.is_file():
        src_tasks_df = pd.read_parquet(tasks_src)
        idx_to_name = {int(row["task_index"]): str(task_name) for task_name, row in src_tasks_df.iterrows()}
        for old_task_idx in sorted(used_task_indices):
            name = idx_to_name.get(old_task_idx, f"task_{old_task_idx}")
            if name not in ordered_tasks:
                ordered_tasks.append(name)
            task_mapping[old_task_idx] = ordered_tasks.index(name)
    else:
        for old_ep_idx in kept_indices:
            ep_tasks = src_episodes[old_ep_idx].get("tasks") or []
            for name in ep_tasks:
                name_str = str(name)
                if name_str not in ordered_tasks:
                    ordered_tasks.append(name_str)
        for old_task_idx in sorted(used_task_indices):
            task_mapping[old_task_idx] = old_task_idx if old_task_idx < len(ordered_tasks) else 0

    if not ordered_tasks:
        ordered_tasks = ["default task"]

    dst_tasks_path = dst_root / TASKS_REL_PATH
    dst_tasks_path.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(
        {"task_index": list(range(len(ordered_tasks)))},
        index=pd.Index(ordered_tasks, name="task"),
    ).to_parquet(dst_tasks_path)
    return task_mapping, len(ordered_tasks)


def _replace_int_column(
    table: pa.Table,
    col_name: str,
    values: list[int],
) -> pa.Table:
    """Replace an integer column in an Arrow table while preserving its exact field type."""
    col_idx = table.schema.get_field_index(col_name)
    field = table.schema.field(col_idx)
    return table.set_column(col_idx, field, pa.array(values, type=field.type))


def _reindex_data_parquets(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    src_episodes: dict[int, dict[str, Any]],
    episode_mapping: dict[int, int],
) -> tuple[dict[int, dict[str, int]], int, int]:
    """Filter data Parquets to active episodes and renumber episode_index, index, and task_index.

    Writes one Parquet row group per kept episode so random-access episode reads stay fast
    and ``dataset_from_index`` / ``dataset_to_index`` remain contiguous from ``0``.
    """
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    chunks_size = int(info.get("chunks_size") or DEFAULT_CHUNK_SIZE)
    kept_old_indices = sorted(episode_mapping.keys(), key=lambda old: episode_mapping[old])

    file_to_episodes: dict[tuple[int, int], list[int]] = {}
    for old_idx in kept_old_indices:
        ep = src_episodes[old_idx]
        key = (int(ep["data/chunk_index"]), int(ep["data/file_index"]))
        file_to_episodes.setdefault(key, []).append(old_idx)

    # First pass over data shards to find referenced task_index values.
    used_task_indices: set[int] = set()
    for (src_c, src_f), eps_in_file in file_to_episodes.items():
        src_path = src_root / data_template.format(chunk_index=src_c, file_index=src_f)
        task_tbl = pq.read_table(src_path, columns=["episode_index", "task_index"])
        mask = pc.is_in(task_tbl["episode_index"], value_set=pa.array(eps_in_file, type=task_tbl.schema.field("episode_index").type))
        filtered_tasks = task_tbl.filter(mask)["task_index"].to_pylist()
        used_task_indices.update(int(t) for t in filtered_tasks)

    task_mapping, total_tasks = _collect_kept_task_mapping(
        src_root, dst_root, src_episodes, kept_old_indices, used_task_indices
    )

    data_meta: dict[int, dict[str, int]] = {}
    global_frame_idx = 0
    dst_chunk, dst_file = 0, 0

    for idx_pos, ((src_c, src_f), eps_in_file) in enumerate(sorted(file_to_episodes.items())):
        if idx_pos > 0:
            dst_chunk, dst_file = _next_chunk_file(dst_chunk, dst_file, chunks_size)

        src_path = src_root / data_template.format(chunk_index=src_c, file_index=src_f)
        dst_path = dst_root / data_template.format(chunk_index=dst_chunk, file_index=dst_file)
        dst_path.parent.mkdir(parents=True, exist_ok=True)

        full_table = pq.read_table(src_path)
        ep_col_type = full_table.schema.field("episode_index").type
        writer = pq.ParquetWriter(dst_path, schema=full_table.schema, compression="snappy", use_dictionary=True)
        try:
            for old_idx in eps_in_file:
                new_idx = episode_mapping[old_idx]
                ep_table = full_table.filter(pc.equal(full_table["episode_index"], pa.scalar(old_idx, type=ep_col_type)))
                num_rows = ep_table.num_rows

                ep_table = _replace_int_column(ep_table, "episode_index", [new_idx] * num_rows)
                ep_table = _replace_int_column(ep_table, "index", list(range(global_frame_idx, global_frame_idx + num_rows)))
                old_tasks = ep_table["task_index"].to_pylist()
                ep_table = _replace_int_column(
                    ep_table, "task_index", [task_mapping.get(int(t), 0) for t in old_tasks]
                )
                writer.write_table(ep_table, row_group_size=max(1, num_rows))

                data_meta[new_idx] = {
                    "data/chunk_index": dst_chunk,
                    "data/file_index": dst_file,
                    "dataset_from_index": global_frame_idx,
                    "dataset_to_index": global_frame_idx + num_rows,
                }
                global_frame_idx += num_rows
        finally:
            writer.close()

    return data_meta, global_frame_idx, total_tasks


def _trim_video_frames_pyav(
    input_path: Path,
    output_path: Path,
    keep_frame_ranges: list[tuple[int, int]],
    fps: int,
) -> None:
    """Decode ``input_path`` and re-encode only frames inside ``keep_frame_ranges`` via PyAV.

    Concatenated LeRobot v3 MP4 files mix kept and deleted episodes, so when any episode
    in a file is deleted we extract the kept ``[start_frame, end_frame)`` intervals and
    re-mux them with monotonic PTS starting at 0 and ``movflags=faststart``.
    """
    output_path.parent.mkdir(parents=True, exist_ok=True)
    sorted_ranges = sorted(keep_frame_ranges)

    with av.open(str(input_path), mode="r") as in_container:
        if not in_container.streams.video:
            raise ExportValidationError(f"No video stream found in {input_path.name}.")
        in_stream = in_container.streams.video[0]
        width = int(in_stream.codec_context.width)
        height = int(in_stream.codec_context.height)

        out_container = av.open(str(output_path), mode="w", options={"movflags": "faststart"})
        try:
            out_stream = out_container.add_stream(EXPORT_VIDEO_CODEC, rate=fps)
            out_stream.width = width
            out_stream.height = height
            out_stream.pix_fmt = EXPORT_PIX_FMT
            out_stream.time_base = Fraction(1, fps)
            out_stream.options = {
                "g": str(EXPORT_GOP_SIZE),
                "keyint_min": str(EXPORT_GOP_SIZE),
                "sc_threshold": "0",
                "bf": "0",
                "preset": "fast",
                "crf": "23",
            }

            src_frame_idx = 0
            dst_frame_idx = 0
            range_idx = 0

            for packet in in_container.demux(in_stream):
                for frame in packet.decode():
                    while range_idx < len(sorted_ranges) and src_frame_idx >= sorted_ranges[range_idx][1]:
                        range_idx += 1
                    if range_idx >= len(sorted_ranges):
                        break

                    start_f, _end_f = sorted_ranges[range_idx]
                    if src_frame_idx >= start_f:
                        reformatted = frame.reformat(width=width, height=height, format=EXPORT_PIX_FMT)
                        reformatted.pts = dst_frame_idx
                        reformatted.time_base = Fraction(1, fps)
                        for out_pkt in out_stream.encode(reformatted):
                            out_container.mux(out_pkt)
                        dst_frame_idx += 1
                    src_frame_idx += 1

                if range_idx >= len(sorted_ranges):
                    break

            for out_pkt in out_stream.encode():
                out_container.mux(out_pkt)
        finally:
            out_container.close()


def _reindex_videos(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    src_episodes: dict[int, dict[str, Any]],
    episode_mapping: dict[int, int],
) -> dict[int, dict[str, Any]]:
    """Copy untouched MP4 shards or trim mixed MP4 shards per camera key."""
    features: dict[str, Any] = info.get("features") or {}
    video_keys = [k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"]
    if not video_keys:
        return {}

    video_template = str(info.get("video_path") or DEFAULT_VIDEO_PATH)
    fps = int(info.get("fps") or 30)
    chunks_size = int(info.get("chunks_size") or DEFAULT_CHUNK_SIZE)
    kept_old_indices = sorted(episode_mapping.keys(), key=lambda old: episode_mapping[old])
    video_meta: dict[int, dict[str, Any]] = {new_idx: {} for new_idx in episode_mapping.values()}

    for vid_key in video_keys:
        c_col = f"videos/{vid_key}/chunk_index"
        f_col = f"videos/{vid_key}/file_index"
        from_col = f"videos/{vid_key}/from_timestamp"
        to_col = f"videos/{vid_key}/to_timestamp"

        file_to_kept: dict[tuple[int, int], list[int]] = {}
        for old_idx in kept_old_indices:
            ep = src_episodes[old_idx]
            file_to_kept.setdefault((int(ep[c_col]), int(ep[f_col])), []).append(old_idx)

        dst_chunk, dst_file = 0, 0
        for idx_pos, ((src_c, src_f), eps_in_file) in enumerate(sorted(file_to_kept.items())):
            if idx_pos > 0:
                dst_chunk, dst_file = _next_chunk_file(dst_chunk, dst_file, chunks_size)

            all_in_src_file = {
                old_ep
                for old_ep, ep_row in src_episodes.items()
                if int(ep_row[c_col]) == src_c and int(ep_row[f_col]) == src_f
            }
            src_video = src_root / video_template.format(video_key=vid_key, chunk_index=src_c, file_index=src_f)
            dst_video = dst_root / video_template.format(video_key=vid_key, chunk_index=dst_chunk, file_index=dst_file)
            dst_video.parent.mkdir(parents=True, exist_ok=True)

            if all_in_src_file == set(eps_in_file):
                shutil.copy2(src_video, dst_video)
                for old_idx in eps_in_file:
                    new_idx = episode_mapping[old_idx]
                    ep = src_episodes[old_idx]
                    video_meta[new_idx][c_col] = dst_chunk
                    video_meta[new_idx][f_col] = dst_file
                    video_meta[new_idx][from_col] = float(ep[from_col])
                    video_meta[new_idx][to_col] = float(ep[to_col])
            else:
                frame_ranges: list[tuple[int, int]] = []
                for old_idx in eps_in_file:
                    ep = src_episodes[old_idx]
                    start_frame = round(float(ep[from_col]) * fps)
                    ep_len = int(ep["length"])
                    frame_ranges.append((start_frame, start_frame + ep_len))

                _trim_video_frames_pyav(src_video, dst_video, frame_ranges, fps)

                cum_frames = 0
                for old_idx in eps_in_file:
                    new_idx = episode_mapping[old_idx]
                    ep_len = int(src_episodes[old_idx]["length"])
                    video_meta[new_idx][c_col] = dst_chunk
                    video_meta[new_idx][f_col] = dst_file
                    video_meta[new_idx][from_col] = cum_frames / float(fps)
                    video_meta[new_idx][to_col] = (cum_frames + ep_len) / float(fps)
                    cum_frames += ep_len

    return video_meta


def _compute_dataset_stats(
    dst_root: Path,
    info: dict[str, Any],
    data_meta: dict[int, dict[str, int]],
) -> dict[str, Any]:
    """Recompute min/max/mean/std/count statistics across exported Parquet files."""
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    features: dict[str, Any] = info.get("features") or {}
    vector_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") in ("float32", "float64") and k != "timestamp"
    ]
    if not vector_keys:
        return {}

    unique_files = sorted(
        {(m["data/chunk_index"], m["data/file_index"]) for m in data_meta.values()}
    )
    stats_out: dict[str, Any] = {}
    for key in vector_keys:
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
    return stats_out


def _write_reindexed_metadata(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    src_episodes: dict[int, dict[str, Any]],
    episode_mapping: dict[int, int],
    data_meta: dict[int, dict[str, int]],
    video_meta: dict[int, dict[str, Any]],
    total_frames: int,
    total_tasks: int,
) -> None:
    """Write updated ``meta/episodes/*/*.parquet``, ``meta/info.json``, and ``meta/stats.json``."""
    first_ep_pq = sorted((src_root / EPISODES_REL_DIR).glob("*/*.parquet"))[0]
    ep_schema = pq.read_schema(first_ep_pq)

    kept_old_indices = sorted(episode_mapping.keys(), key=lambda old: episode_mapping[old])
    updated_rows: list[dict[str, Any]] = []
    for old_idx in kept_old_indices:
        new_idx = episode_mapping[old_idx]
        row = dict(src_episodes[old_idx])
        row["episode_index"] = new_idx
        row["meta/episodes/chunk_index"] = 0
        row["meta/episodes/file_index"] = 0
        row.update(data_meta[new_idx])
        if new_idx in video_meta:
            row.update(video_meta[new_idx])
        updated_rows.append(row)

    ep_out_path = dst_root / DEFAULT_EPISODES_PATH.format(chunk_index=0, file_index=0)
    ep_out_path.parent.mkdir(parents=True, exist_ok=True)
    col_dict = {name: [r.get(name) for r in updated_rows] for name in ep_schema.names}
    pq.write_table(pa.Table.from_pydict(col_dict, schema=ep_schema), ep_out_path, compression="snappy")

    updated_info = dict(info)
    updated_info["total_episodes"] = len(kept_old_indices)
    updated_info["total_frames"] = total_frames
    updated_info["total_tasks"] = total_tasks
    updated_info["splits"] = {"train": f"0:{len(kept_old_indices)}"}

    (dst_root / "meta").mkdir(parents=True, exist_ok=True)
    (dst_root / INFO_REL_PATH).write_text(json.dumps(updated_info, indent=2) + "\n", encoding="utf-8")

    stats_payload = _compute_dataset_stats(dst_root, updated_info, data_meta)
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
    """Rebuild a clean LeRobot v3.0+ dataset from non-deleted episodes and zip it.

    Returns ``(temp_dir, zip_path, download_filename)``; caller is responsible for
    cleaning up ``temp_dir`` after streaming ``zip_path``.
    """
    src_root, kept_indices = _load_export_source(dataset_id, session=session)
    info = json.loads((src_root / INFO_REL_PATH).read_text(encoding="utf-8"))
    src_episodes = _load_source_episode_rows(src_root)
    episode_mapping = {old_idx: new_idx for new_idx, old_idx in enumerate(kept_indices)}

    temp_dir = Path(tempfile.mkdtemp(prefix="ticklab_export_"))
    try:
        export_root_name = f"{dataset_id}_exported"
        dst_root = temp_dir / export_root_name
        dst_root.mkdir(parents=True, exist_ok=True)

        data_meta, total_frames, total_tasks = _reindex_data_parquets(
            src_root, dst_root, info, src_episodes, episode_mapping
        )
        video_meta = _reindex_videos(
            src_root, dst_root, info, src_episodes, episode_mapping
        )
        _write_reindexed_metadata(
            src_root, dst_root, info, src_episodes, episode_mapping,
            data_meta, video_meta, total_frames, total_tasks,
        )

        zip_filename = f"{export_root_name}.zip"
        zip_path = temp_dir / zip_filename
        _zip_directory(dst_root, zip_path, export_root_name)
        return temp_dir, zip_path, zip_filename
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
