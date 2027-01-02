"""Decoupled ALOHA / ACT HDF5 exporter with streaming zero-bloat ZIP packaging.

``write_curated_episode_hdf5`` and ``export_dataset_hdf5_directory`` are completely
independent of ZIP packaging so future Hugging Face Hub HDF5 export can reuse them
directly. ``export_dataset_hdf5_zip`` writes one episode at a time, appends it to
the ZIP with ``ZIP_STORED``, and immediately unlinks the temporary ``.hdf5`` file.
"""

from __future__ import annotations

import json
import logging
import shutil
import tempfile
import threading
import time
import zipfile
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import av
import h5py
import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from sqlalchemy.orm import Session

from .export_limits import (
    ExportSizeLimitExceededError,
    Hdf5ImageCompression,
    format_export_limit_message,
    get_max_export_bytes,
)
from .export_types import (
    EXPORT_SOURCE_PARQUET_CACHE_SIZE,
    STATS_REL_PATH,
    BoundedLruDict,
    ExportEpisode,
    ExportProgressCallback,
    ExportSnapshot,
    ExportSourceEpisode,
    ExportValidationError,
    resolve_export_fps,
)
from .exporter import load_export_snapshot
from .hdf5_schema import (
    DEFAULT_HDF5_JPEG_QUALITY,
    LEROBOT_TO_HDF5_VECTOR_KEYS,
    ROVON_HDF5_SCHEMA_VERSION,
    encode_rgb_frame_to_jpeg,
    lerobot_to_hdf5_camera_name,
)
from .scanner_metadata import INFO_REL_PATH
from .storage_backend import get_storage_backend, join_storage_key
from .storage_s3 import S3StorageBackend
from .video_export import (
    MAX_FILLED_FRAMES_PER_CLIP,
    SEEK_PREROLL_FRAMES,
    VideoClipExtractionError,
    VideoClipSpec,
    _open_input_container,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class Hdf5ExportOptions:
    """Options controlling ALOHA / ACT HDF5 export encoding."""

    compression: Hdf5ImageCompression = "jpeg"
    jpeg_quality: int = DEFAULT_HDF5_JPEG_QUALITY
    swap_bgr_rgb: bool = False

    def __post_init__(self) -> None:
        if not (1 <= int(self.jpeg_quality) <= 100):
            raise ValueError(f"jpeg_quality must be between 1 and 100, got {self.jpeg_quality!r}.")
        if self.compression not in ("jpeg", "uncompressed"):
            raise ValueError(f"Unsupported hdf5_compression: {self.compression!r}.")


def _check_cancelled(cancel_event: threading.Event | None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise ExportValidationError("Export job cancelled.")


def _iter_clip_frames_rgb(
    clip: VideoClipSpec,
    fps: float,
    in_containers: dict[Path, Any],
    *,
    swap_bgr_rgb: bool = False,
) -> Iterator[np.ndarray]:
    """Yield exact ``(H, W, 3)`` ``uint8`` RGB frames for ``clip`` using PTS alignment."""
    frame_count = clip.frame_count
    if frame_count <= 0:
        return

    in_container = _open_input_container(clip.source_path, in_containers)
    in_stream = in_container.streams.video[0]
    t0 = clip.segment_from_timestamp + clip.start_frame / fps
    target_ts = max(0.0, t0 - SEEK_PREROLL_FRAMES / fps)
    used_seek = False
    retried_from_start = False

    if in_stream.time_base is not None:
        seek_pts = int(target_ts / float(in_stream.time_base))
        try:
            in_container.seek(seek_pts, stream=in_stream, backward=True, any_frame=False)
            used_seek = True
        except av.FFmpegError:
            in_container.close()
            del in_containers[clip.source_path]
            in_container = _open_input_container(clip.source_path, in_containers)
            in_stream = in_container.streams.video[0]
            retried_from_start = True
    else:
        in_container.close()
        del in_containers[clip.source_path]
        in_container = _open_input_container(clip.source_path, in_containers)
        in_stream = in_container.streams.video[0]

    while True:
        next_local = 0
        filled_count = 0
        last_rgb: np.ndarray | None = None
        need_retry = False
        reached_clip_end = False

        for packet in in_container.demux(in_stream):
            for frame in packet.decode():
                frame_time = frame.time
                if frame_time is None:
                    raise VideoClipExtractionError(
                        f"Decoded frame missing presentation timestamp in {clip.source_path.name}."
                    )
                local = round((float(frame_time) - clip.segment_from_timestamp) * fps) - clip.start_frame
                if used_seek and not retried_from_start and next_local == 0 and local > 0:
                    need_retry = True
                    break
                if local < next_local:
                    continue
                if local >= frame_count:
                    reached_clip_end = True
                    break

                while next_local < local:
                    if last_rgb is None or filled_count >= MAX_FILLED_FRAMES_PER_CLIP:
                        raise VideoClipExtractionError(
                            f"Video clip frame mismatch in {clip.source_path.name}: expected {frame_count}, "
                            f"missing local frame {next_local} (next decoded {local})."
                        )
                    yield last_rgb
                    next_local += 1
                    filled_count += 1

                rgb = np.asarray(frame.to_ndarray(format="rgb24"), dtype=np.uint8)
                if swap_bgr_rgb:
                    rgb = np.ascontiguousarray(rgb[..., ::-1])
                last_rgb = rgb
                yield rgb
                next_local += 1

            if need_retry or reached_clip_end or next_local >= frame_count:
                break

        if need_retry:
            retried_from_start = True
            used_seek = False
            in_container.seek(
                int(in_stream.start_time or 0),
                stream=in_stream,
                backward=True,
                any_frame=False,
            )
            continue

        while next_local < frame_count:
            if last_rgb is None or filled_count >= MAX_FILLED_FRAMES_PER_CLIP:
                raise VideoClipExtractionError(
                    f"Video clip frame mismatch in {clip.source_path.name}: expected {frame_count}, "
                    f"decoded {next_local} (filled {filled_count})."
                )
            yield last_rgb
            next_local += 1
            filled_count += 1
        return


def _extract_episode_numeric_table(
    src_root: Path,
    curated_ep: ExportEpisode,
    source_by_id: dict[str, ExportSourceEpisode],
    file_cache: BoundedLruDict[str, pa.Table],
) -> pa.Table:
    """Slice and concatenate curated clip rows from source Parquet shards for one episode."""
    resolved_src_root = src_root.resolve()
    tables: list[pa.Table] = []

    for clip in curated_ep.clips:
        src_ep = source_by_id[str(clip["source_episode_id"])]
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
        ep_tbl = full_tbl.filter(
            pc.equal(full_tbl["episode_index"], pa.scalar(int(src_ep.episode_index), type=ep_col_type))
        )
        start_f = int(clip["start_frame"])
        end_f = int(clip["end_frame"])
        length = end_f - start_f + 1
        if start_f < 0 or end_f < start_f or start_f + length > ep_tbl.num_rows:
            raise ExportValidationError(
                f"Clip range [{start_f}, {end_f}] out of bounds for episode {src_ep.id} ({ep_tbl.num_rows} rows)."
            )
        tables.append(ep_tbl.slice(start_f, length))

    return pa.concat_tables(tables) if len(tables) > 1 else tables[0]


def _column_to_float32_matrix(table: pa.Table, col_name: str) -> np.ndarray:
    py_vals = table[col_name].to_pylist()
    arr = np.asarray(py_vals, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr.reshape(-1, 1)
    return arr


def _extract_feature_names(info: dict[str, Any], feature_key: str) -> list[str] | None:
    ft = (info.get("features") or {}).get(feature_key)
    if not isinstance(ft, dict):
        return None
    raw_names = ft.get("names")
    if isinstance(raw_names, list) and all(isinstance(n, str) for n in raw_names):
        return list(raw_names)
    if isinstance(raw_names, dict):
        for val in raw_names.values():
            if isinstance(val, list):
                return [str(v) for v in val]
    return None


def _build_clip_specs_for_camera(
    src_root: Path,
    curated_ep: ExportEpisode,
    source_by_id: dict[str, ExportSourceEpisode],
    vid_key: str,
) -> list[VideoClipSpec]:
    resolved_src_root = src_root.resolve()
    specs: list[VideoClipSpec] = []
    for clip in curated_ep.clips:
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
        specs.append(
            VideoClipSpec(
                source_path=src_video,
                segment_from_timestamp=float(seg["from_timestamp"]),
                start_frame=int(clip["start_frame"]),
                end_frame=int(clip["end_frame"]),
            )
        )
    return specs


def write_curated_episode_hdf5(
    src_root: Path,
    ep_idx: int,
    curated_ep: ExportEpisode,
    info: dict[str, Any],
    source_by_id: dict[str, ExportSourceEpisode],
    file_cache: BoundedLruDict[str, pa.Table],
    dst_file: Path,
    options: Hdf5ExportOptions,
    *,
    cancel_event: threading.Event | None = None,
) -> Path:
    """Write one curated episode as an ALOHA / ACT compatible ``.hdf5`` file.

    Independent of ZIP packaging so callers can write directories directly (e.g. future HF push).
    """
    _check_cancelled(cancel_event)
    ep_table = _extract_episode_numeric_table(src_root, curated_ep, source_by_id, file_cache)
    ep_len = ep_table.num_rows
    fps = resolve_export_fps(info)
    features: dict[str, Any] = info.get("features") or {}
    video_keys = sorted(
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    )

    cam_mapping: list[tuple[str, str]] = [
        (lerobot_to_hdf5_camera_name(vid_key), vid_key) for vid_key in video_keys
    ]
    cam_mapping.sort(key=lambda pair: pair[0])
    cam_names_sorted = [pair[0] for pair in cam_mapping]

    dst_file.parent.mkdir(parents=True, exist_ok=True)
    in_containers: dict[Path, Any] = {}
    try:
        with h5py.File(dst_file, "w") as h5f:
            rovon_meta = info.get("rovon_hdf5") or {}
            sim_flag = bool(rovon_meta.get("sim", False)) if isinstance(rovon_meta, dict) else False
            h5f.attrs["sim"] = sim_flag
            h5f.attrs["compress"] = options.compression == "jpeg"
            h5f.attrs["fps"] = int(fps) if float(fps).is_integer() else float(fps)
            if info.get("robot_type"):
                h5f.attrs["robot_type"] = str(info["robot_type"])
            if curated_ep.task_text:
                h5f.attrs["task"] = str(curated_ep.task_text)
            if curated_ep.subtasks:
                subtasks_payload = [
                    {
                        "start_frame": int(s["start_frame"]),
                        "end_frame": int(s["end_frame"]),
                        "label": str(s.get("label", "")),
                    }
                    for s in curated_ep.subtasks
                ]
                h5f.attrs["subtasks"] = json.dumps(subtasks_payload)
            h5f.attrs["rovon_schema_version"] = ROVON_HDF5_SCHEMA_VERSION

            obs_group = h5f.create_group("observations")
            for lr_key, h5_path, attr_name in LEROBOT_TO_HDF5_VECTOR_KEYS:
                if lr_key not in ep_table.schema.names:
                    continue
                arr = _column_to_float32_matrix(ep_table, lr_key)
                h5f.create_dataset(h5_path, data=arr, dtype="float32")
                names = _extract_feature_names(info, lr_key)
                if names and len(names) == arr.shape[1]:
                    h5f.attrs[attr_name] = json.dumps(names)

            if cam_mapping:
                img_group = obs_group.create_group("images")
                if options.compression == "jpeg":
                    compress_len_matrix = np.zeros((len(cam_mapping), ep_len), dtype=np.int64)
                    for cam_idx, (cam_name, vid_key) in enumerate(cam_mapping):
                        clip_specs = _build_clip_specs_for_camera(src_root, curated_ep, source_by_id, vid_key)
                        encoded_frames: list[bytes] = []
                        for clip in clip_specs:
                            for rgb in _iter_clip_frames_rgb(
                                clip, fps, in_containers, swap_bgr_rgb=options.swap_bgr_rgb
                            ):
                                _check_cancelled(cancel_event)
                                jpeg_bytes = encode_rgb_frame_to_jpeg(rgb, quality=options.jpeg_quality)
                                encoded_frames.append(jpeg_bytes)

                        if len(encoded_frames) != ep_len:
                            raise ExportValidationError(
                                f"Episode {ep_idx} camera '{vid_key}' frame count mismatch: "
                                f"expected {ep_len}, decoded {len(encoded_frames)}."
                            )
                        padded_len = max((len(b) for b in encoded_frames), default=1)
                        padded_buf = np.zeros((ep_len, padded_len), dtype=np.uint8)
                        for t, jpeg_bytes in enumerate(encoded_frames):
                            size = len(jpeg_bytes)
                            compress_len_matrix[cam_idx, t] = size
                            padded_buf[t, :size] = np.frombuffer(jpeg_bytes, dtype=np.uint8)
                        img_group.create_dataset(cam_name, data=padded_buf, dtype=np.uint8)

                    h5f.create_dataset("compress_len", data=compress_len_matrix, dtype=np.int64)
                    h5f.attrs["compress_len_cameras"] = json.dumps(cam_names_sorted)
                else:
                    for cam_name, vid_key in cam_mapping:
                        clip_specs = _build_clip_specs_for_camera(src_root, curated_ep, source_by_id, vid_key)
                        cam_ds: h5py.Dataset | None = None
                        written = 0
                        for clip in clip_specs:
                            for rgb in _iter_clip_frames_rgb(
                                clip, fps, in_containers, swap_bgr_rgb=options.swap_bgr_rgb
                            ):
                                _check_cancelled(cancel_event)
                                if cam_ds is None:
                                    h, w = rgb.shape[0], rgb.shape[1]
                                    cam_ds = img_group.create_dataset(
                                        cam_name,
                                        shape=(ep_len, h, w, 3),
                                        dtype=np.uint8,
                                        chunks=(1, h, w, 3),
                                    )
                                cam_ds[written] = rgb
                                written += 1
                        if written != ep_len:
                            raise ExportValidationError(
                                f"Episode {ep_idx} camera '{vid_key}' frame count mismatch: "
                                f"expected {ep_len}, decoded {written}."
                            )
    except VideoClipExtractionError as exc:
        dst_file.unlink(missing_ok=True)
        raise ExportValidationError(str(exc)) from exc
    except BaseException:
        dst_file.unlink(missing_ok=True)
        raise
    finally:
        for container in in_containers.values():
            try:
                container.close()
            except Exception:
                pass
    return dst_file


def _prepare_source_root(snapshot: ExportSnapshot, temp_dir: Path) -> Path:
    """Resolve local dataset root or download only referenced S3 files (bypassing LRU cache)."""
    backend = get_storage_backend()
    if not isinstance(backend, S3StorageBackend):
        return snapshot.dataset_root

    s3_src_root = temp_dir / "_s3_src"
    root_key = snapshot.dataset_root.as_posix()
    backend.download_to_file(
        join_storage_key(root_key, INFO_REL_PATH.as_posix()),
        s3_src_root / INFO_REL_PATH,
    )
    for optional_rel in ("meta/tasks.parquet", STATS_REL_PATH.as_posix()):
        try:
            backend.download_to_file(
                join_storage_key(root_key, optional_rel),
                s3_src_root / optional_rel,
            )
        except FileNotFoundError:
            pass
    referenced_rels: set[str] = set()
    for ep in snapshot.sources.values():
        if ep.data_relative_path:
            referenced_rels.add(ep.data_relative_path)
        try:
            for seg in json.loads(ep.video_segments_json):
                rel_v = seg.get("relative_path")
                if rel_v:
                    referenced_rels.add(str(rel_v))
        except json.JSONDecodeError:
            continue
    for rel in sorted(referenced_rels):
        backend.download_to_file(join_storage_key(root_key, rel), s3_src_root / rel)
    return s3_src_root


def export_dataset_hdf5_directory(
    snapshot: ExportSnapshot,
    dst_dir: Path,
    options: Hdf5ExportOptions | None = None,
    *,
    src_root: Path | None = None,
    on_progress: ExportProgressCallback | None = None,
    cancel_event: threading.Event | None = None,
    max_total_bytes: int = 0,
) -> list[Path]:
    """Write all active curated episodes as ``episode_0.hdf5, ...`` inside ``dst_dir``.

    Decoupled from ZIP archiving so future HF Hub HDF5 export can reuse this directly.
    """
    eff_options = options or Hdf5ExportOptions()
    dst_dir.mkdir(parents=True, exist_ok=True)
    owned_tmp: Path | None = None
    try:
        if src_root is None:
            owned_tmp = Path(tempfile.mkdtemp(prefix="rovon_h5src_"))
            eff_src_root = _prepare_source_root(snapshot, owned_tmp)
        else:
            eff_src_root = src_root

        info = json.loads((eff_src_root / INFO_REL_PATH).read_text(encoding="utf-8"))
        file_cache: BoundedLruDict[str, pa.Table] = BoundedLruDict(EXPORT_SOURCE_PARQUET_CACHE_SIZE)
        total_eps = len(snapshot.episodes)
        written_files: list[Path] = []
        cumulative_bytes = 0

        for ep_idx, curated_ep in enumerate(snapshot.episodes):
            _check_cancelled(cancel_event)
            ep_path = dst_dir / f"episode_{ep_idx}.hdf5"
            write_curated_episode_hdf5(
                eff_src_root,
                ep_idx,
                curated_ep,
                info,
                snapshot.sources,
                file_cache,
                ep_path,
                eff_options,
                cancel_event=cancel_event,
            )
            ep_size = ep_path.stat().st_size
            cumulative_bytes += ep_size
            if max_total_bytes > 0 and cumulative_bytes > max_total_bytes:
                raise ExportSizeLimitExceededError(
                    format_export_limit_message(cumulative_bytes, max_total_bytes)
                )
            written_files.append(ep_path)
            if on_progress is not None:
                on_progress("writing_hdf5", ep_idx + 1, total_eps, total_eps)

        return written_files
    finally:
        if owned_tmp is not None:
            shutil.rmtree(owned_tmp, ignore_errors=True)


def export_dataset_hdf5_zip(
    dataset_id: str,
    *,
    options: Hdf5ExportOptions | None = None,
    session: Session | None = None,
    on_progress: ExportProgressCallback | None = None,
    cancel_event: threading.Event | None = None,
    max_export_bytes: int | None = None,
) -> tuple[Path, Path, str]:
    """Stream curated episodes into an ALOHA HDF5 ZIP using ``ZIP_STORED`` with zero 2x disk bloat."""
    started_at = time.perf_counter()
    eff_options = options or Hdf5ExportOptions()
    eff_max_bytes = get_max_export_bytes() if max_export_bytes is None else max(0, int(max_export_bytes))
    snapshot = load_export_snapshot(dataset_id, session=session)

    safe_stem = "".join(
        ch if (ch.isalnum() or ch in "._-") else "_"
        for ch in (snapshot.dataset_name or dataset_id).strip()
    ).strip(".") or dataset_id
    archive_root = f"{safe_stem}_hdf5"
    zip_filename = f"{archive_root}_exported.zip"

    temp_dir = Path(tempfile.mkdtemp(prefix="rovon_h5exp_"))
    try:
        src_root = _prepare_source_root(snapshot, temp_dir)
        info = json.loads((src_root / INFO_REL_PATH).read_text(encoding="utf-8"))
        file_cache: BoundedLruDict[str, pa.Table] = BoundedLruDict(EXPORT_SOURCE_PARQUET_CACHE_SIZE)
        total_eps = len(snapshot.episodes)
        zip_path = temp_dir / zip_filename
        cumulative_bytes = 0

        if on_progress is not None:
            on_progress("writing_hdf5", 0, total_eps, total_eps)

        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as zf:
            for ep_idx, curated_ep in enumerate(snapshot.episodes):
                _check_cancelled(cancel_event)
                tmp_ep = temp_dir / f"episode_{ep_idx}.hdf5"
                try:
                    write_curated_episode_hdf5(
                        src_root,
                        ep_idx,
                        curated_ep,
                        info,
                        snapshot.sources,
                        file_cache,
                        tmp_ep,
                        eff_options,
                        cancel_event=cancel_event,
                    )
                    ep_size = tmp_ep.stat().st_size
                    cumulative_bytes += ep_size
                    if eff_max_bytes > 0 and cumulative_bytes > eff_max_bytes:
                        raise ExportSizeLimitExceededError(
                            format_export_limit_message(cumulative_bytes, eff_max_bytes)
                        )
                    zf.write(
                        tmp_ep,
                        arcname=f"{archive_root}/episode_{ep_idx}.hdf5",
                        compress_type=zipfile.ZIP_STORED,
                    )
                finally:
                    # Delete immediately after adding to ZIP to prevent 2x disk bloat.
                    tmp_ep.unlink(missing_ok=True)

                if on_progress is not None:
                    on_progress("writing_hdf5", ep_idx + 1, total_eps, total_eps)

        if on_progress is not None:
            on_progress("packaging_zip", total_eps, total_eps, total_eps)

        elapsed = time.perf_counter() - started_at
        logger.info(
            "Exported HDF5 dataset '%s' (%d episodes, compression=%s, quality=%d) in %.2fs",
            dataset_id,
            total_eps,
            eff_options.compression,
            eff_options.jpeg_quality,
            elapsed,
        )
        return temp_dir, zip_path, zip_filename
    except BaseException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise
