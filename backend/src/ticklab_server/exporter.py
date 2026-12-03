"""LeRobot v3.0+ dataset exporter reflecting curated clips, tasks, and soft deletions."""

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

from .database import CuratedEpisode, Dataset, Episode, resolve_dataset_root, session_scope
from .editor import compute_total_frames
from .scanner import (
    DEFAULT_DATA_PATH,
    DEFAULT_VIDEO_PATH,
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
    """Raised when no active episodes remain or curated clips cannot be exported."""


def _load_curated_export_source(
    dataset_id: str,
    session: Session | None = None,
) -> tuple[Path, list[CuratedEpisode], dict[str, Episode]]:
    """Fetch source dataset root, active curated episodes, and referenced source episodes."""
    with session_scope(session) as db:
        ds = db.get(Dataset, dataset_id)
        if ds is None:
            raise ExportNotFoundError(f"Dataset '{dataset_id}' not found.")
        root_path = ds.root_path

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

        source_ids = {
            str(clip["source_episode_id"])
            for ce in curated_rows
            for clip in ce.clips
        }
        source_by_id = {
            ep.id: ep
            for ep in db.scalars(select(Episode).where(Episode.id.in_(source_ids))).all()
        }

    missing_sources = source_ids - set(source_by_id.keys())
    if missing_sources:
        raise ExportValidationError(
            f"Missing source episode records for export: {', '.join(sorted(missing_sources))}"
        )

    dataset_root = resolve_dataset_root(root_path)
    return dataset_root, curated_rows, source_by_id


def _write_curated_tasks_parquet(
    dst_root: Path,
    curated_rows: list[CuratedEpisode],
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
    curated_rows: list[CuratedEpisode],
    source_by_id: dict[str, Episode],
    task_to_idx: dict[str, int],
) -> tuple[dict[int, dict[str, int]], int]:
    """Concatenate curated clip rows into clean Parquet shards with reindexed timestamps."""
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    fps = int(info.get("fps") or 30)
    safe_fps = float(fps) if fps > 0 else 30.0

    file_cache: dict[str, pa.Table] = {}
    ep_table_cache: dict[tuple[str, int], pa.Table] = {}

    def _get_source_episode_table(src_ep: Episode) -> pa.Table:
        cache_key = (src_ep.data_relative_path, int(src_ep.episode_index))
        cached = ep_table_cache.get(cache_key)
        if cached is not None:
            return cached

        full_tbl = file_cache.get(src_ep.data_relative_path)
        if full_tbl is None:
            src_path = src_root / src_ep.data_relative_path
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
                ep_table, "timestamp", [i / safe_fps for i in range(num_rows)]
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


def _probe_video_info(video_path: Path, default_fps: int) -> dict[str, Any]:
    """Probe an exported MP4 via PyAV to refresh ``meta/info.json`` video metadata."""
    with av.open(str(video_path), mode="r") as container:
        stream = container.streams.video[0]
        rate = float(stream.base_rate) if stream.base_rate else float(default_fps)
        fps_val: int | float = int(rate) if rate.is_integer() else rate
        return {
            "video.height": int(stream.height),
            "video.width": int(stream.width),
            "video.codec": str(stream.codec.canonical_name),
            "video.pix_fmt": str(stream.pix_fmt),
            "video.fps": fps_val,
            "video.channels": 3,
        }


def _rebuild_camera_video_pyav(
    clip_extract_specs: list[tuple[Path, int, int]],
    output_path: Path,
    fps: int,
) -> None:
    """Decode exact ``[start_frame, end_frame_exclusive)`` intervals in clip order via PyAV.

    Why packet-exact decoding instead of byte/keyframe seeking: source clips can start on
    non-keyframe offsets or reorder/merge across different MP4 files, so decoding sequentially
    from frame 0 guarantees zero frame drift between Parquet rows and exported MP4 frames.
    """
    if not clip_extract_specs:
        raise ExportValidationError("No video clips provided for export.")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    first_src = clip_extract_specs[0][0]
    with av.open(str(first_src), mode="r") as probe_container:
        if not probe_container.streams.video:
            raise ExportValidationError(f"No video stream found in {first_src.name}.")
        probe_stream = probe_container.streams.video[0]
        width = int(probe_stream.codec_context.width)
        height = int(probe_stream.codec_context.height)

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

        dst_frame_idx = 0
        for src_path, start_f, end_f in clip_extract_specs:
            expected_frames = end_f - start_f
            if expected_frames <= 0:
                continue

            written_for_clip = 0
            with av.open(str(src_path), mode="r") as in_container:
                if not in_container.streams.video:
                    raise ExportValidationError(f"No video stream found in {src_path.name}.")
                in_stream = in_container.streams.video[0]
                src_frame_idx = 0

                for packet in in_container.demux(in_stream):
                    for frame in packet.decode():
                        if src_frame_idx >= end_f:
                            break
                        if src_frame_idx >= start_f:
                            reformatted = frame.reformat(
                                width=width, height=height, format=EXPORT_PIX_FMT
                            )
                            reformatted.pts = dst_frame_idx
                            reformatted.time_base = Fraction(1, fps)
                            for out_pkt in out_stream.encode(reformatted):
                                out_container.mux(out_pkt)
                            dst_frame_idx += 1
                            written_for_clip += 1
                        src_frame_idx += 1
                    if src_frame_idx >= end_f:
                        break

            if written_for_clip != expected_frames:
                raise ExportValidationError(
                    f"Video clip frame mismatch in {src_path.name}: expected {expected_frames}, "
                    f"decoded {written_for_clip} for [{start_f}, {end_f})."
                )

        for out_pkt in out_stream.encode():
            out_container.mux(out_pkt)
    finally:
        out_container.close()


def _rebuild_videos_for_curated(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    curated_rows: list[CuratedEpisode],
    source_by_id: dict[str, Episode],
) -> tuple[dict[int, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Rebuild concatenated MP4 shards per camera key following curated clip order."""
    features: dict[str, Any] = info.get("features") or {}
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]
    if not video_keys:
        return {}, {}

    video_template = str(info.get("video_path") or DEFAULT_VIDEO_PATH)
    fps = int(info.get("fps") or 30)
    safe_fps = float(fps) if fps > 0 else 30.0
    video_meta: dict[int, dict[str, Any]] = {idx: {} for idx in range(len(curated_rows))}
    probed_info: dict[str, dict[str, Any]] = {}

    for vid_key in video_keys:
        c_col = f"videos/{vid_key}/chunk_index"
        f_col = f"videos/{vid_key}/file_index"
        from_col = f"videos/{vid_key}/from_timestamp"
        to_col = f"videos/{vid_key}/to_timestamp"

        clip_extract_specs: list[tuple[Path, int, int]] = []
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
                src_video = src_root / str(seg["relative_path"])
                base_frame = round(float(seg["from_timestamp"]) * safe_fps)
                clip_start = base_frame + int(clip["start_frame"])
                clip_end_excl = base_frame + int(clip["end_frame"]) + 1
                clip_extract_specs.append((src_video, clip_start, clip_end_excl))

            cum_frames += ep_len
            video_meta[new_ep_idx][c_col] = 0
            video_meta[new_ep_idx][f_col] = 0
            video_meta[new_ep_idx][from_col] = ep_start_frame / safe_fps
            video_meta[new_ep_idx][to_col] = cum_frames / safe_fps

        dst_video = dst_root / video_template.format(video_key=vid_key, chunk_index=0, file_index=0)
        _rebuild_camera_video_pyav(clip_extract_specs, dst_video, fps)
        probed_info[vid_key] = _probe_video_info(dst_video, fps)

    return video_meta, probed_info


def _compute_dataset_stats(
    dst_root: Path,
    info: dict[str, Any],
    data_meta: dict[int, dict[str, int]],
) -> dict[str, Any]:
    """Recompute min/max/mean/std/count statistics across exported Parquet files."""
    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    features: dict[str, Any] = info.get("features") or {}
    vector_keys = [
        k
        for k, ft in features.items()
        if isinstance(ft, dict) and ft.get("dtype") in ("float32", "float64") and k != "timestamp"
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
    dst_root: Path,
    info: dict[str, Any],
    curated_rows: list[CuratedEpisode],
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
    """Rebuild a clean LeRobot v3.0+ dataset from active ``curated_episodes`` and zip it.

    Returns ``(temp_dir, zip_path, download_filename)``; caller is responsible for
    cleaning up ``temp_dir`` after streaming ``zip_path``.
    """
    src_root, curated_rows, source_by_id = _load_curated_export_source(dataset_id, session=session)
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
        return temp_dir, zip_path, zip_filename
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
