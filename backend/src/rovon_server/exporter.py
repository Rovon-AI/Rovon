"""LeRobot v3.0+ sharded, memory-bounded dataset exporter reflecting curated edits."""

from __future__ import annotations

import json
import logging
import shutil
import tempfile
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import CuratedEpisode, Dataset, Episode, session_scope
from .editor import compute_total_frames
from .export_limits import (
    ExportSizeLimitExceededError,
    format_export_limit_message,
    get_max_export_bytes,
)
from .export_parquet import (
    compute_dataset_stats,
    rebuild_data_parquets,
    write_curated_subtasks_parquet,
    write_curated_tasks_parquet,
    write_reindexed_metadata,
)
from .export_types import (
    COMPRESSED_MEDIA_EXTENSIONS,
    DEFAULT_EPISODES_PATH,
    DEFAULT_EXPORT_EPISODES_PER_SHARD,
    DEFAULT_EXPORT_FPS,
    EXPORT_EPISODE_TABLE_CACHE_SIZE,
    EXPORT_MAX_PARALLEL_CAMERAS,
    EXPORT_SOURCE_PARQUET_CACHE_SIZE,
    NUMERIC_STAT_DTYPES,
    STATS_REL_PATH,
    STATS_STREAM_BATCH_SIZE,
    BoundedLruDict,
    ExportEpisode,
    ExportNotFoundError,
    ExportProgressCallback,
    ExportShardSpec,
    ExportSnapshot,
    ExportSourceEpisode,
    ExportValidationError,
    build_export_shards,
    resolve_chunks_size,
    resolve_export_fps,
)
from .scanner import DEFAULT_VIDEO_PATH, INFO_REL_PATH
from .storage_backend import (
    get_storage_backend,
    join_storage_key,
    resolve_dataset_root_via_backend,
)
from .storage_s3 import S3StorageBackend
from .video_export import (
    VideoClipExtractionError,
    VideoClipSpec,
    probe_video_info,
    rebuild_camera_video,
)

logger = logging.getLogger(__name__)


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
    backend = get_storage_backend()
    if isinstance(backend, S3StorageBackend):
        try:
            root_key = backend.normalize_dataset_root_key(root_path)
            info_key = join_storage_key(root_key, INFO_REL_PATH.as_posix())
        except ValueError as exc:
            raise ExportValidationError(str(exc)) from exc
        if not backend.exists(info_key):
            raise ExportNotFoundError(f"Dataset metadata not found for '{dataset_id}'.")
        return len(active_ids)

    try:
        dataset_root = resolve_dataset_root_via_backend(root_path)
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
                subtasks=tuple(
                    {
                        "id": str(sub["id"]),
                        "start_frame": int(sub["start_frame"]),
                        "end_frame": int(sub["end_frame"]),
                        "label": str(sub.get("label", "")),
                    }
                    for sub in (ce.subtasks or [])
                ),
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

    backend = get_storage_backend()
    if isinstance(backend, S3StorageBackend):
        try:
            root_key = backend.normalize_dataset_root_key(root_path)
            info_key = join_storage_key(root_key, INFO_REL_PATH.as_posix())
        except ValueError as exc:
            raise ExportValidationError(str(exc)) from exc
        if not backend.exists(info_key):
            raise ExportNotFoundError(f"Dataset metadata not found for '{dataset_id}'.")
        dataset_root = Path(root_key)
    else:
        try:
            dataset_root = resolve_dataset_root_via_backend(root_path)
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


def _rebuild_videos_for_curated(
    src_root: Path,
    dst_root: Path,
    info: dict[str, Any],
    shards: list[ExportShardSpec],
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
    fps = resolve_export_fps(info)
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


def _zip_directory(
    src_dir: Path,
    zip_path: Path,
    archive_root_name: str,
    *,
    max_export_bytes: int = 0,
) -> None:
    """Package rebuilt dataset directory into a clean ZIP archive with optional byte cap."""
    cumulative_bytes = 0
    with zipfile.ZipFile(zip_path, "w", allowZip64=True) as zf:
        for file_path in sorted(src_dir.rglob("*")):
            if not file_path.is_file():
                continue
            cumulative_bytes += file_path.stat().st_size
            if max_export_bytes > 0 and cumulative_bytes > max_export_bytes:
                raise ExportSizeLimitExceededError(
                    format_export_limit_message(cumulative_bytes, max_export_bytes)
                )
            rel = file_path.relative_to(src_dir).as_posix()
            arcname = f"{archive_root_name}/{rel}"
            compress_type = (
                zipfile.ZIP_STORED
                if file_path.suffix.lower() in COMPRESSED_MEDIA_EXTENSIONS
                else zipfile.ZIP_DEFLATED
            )
            zf.write(file_path, arcname=arcname, compress_type=compress_type)


@dataclass(frozen=True)
class BuiltExportDirectory:
    """Rebuilt LeRobot v3.0+ dataset directory staged inside ``temp_dir``."""

    temp_dir: Path
    dataset_dir: Path
    export_root_name: str
    info: dict[str, Any]
    total_episodes: int
    total_frames: int
    total_tasks: int
    num_shards: int


def export_dataset_directory(
    dataset_id: str,
    session: Session | None = None,
    *,
    episodes_per_shard: int | None = None,
    on_progress: ExportProgressCallback | None = None,
) -> BuiltExportDirectory:
    """Rebuild a clean sharded LeRobot v3.0+ dataset directory from active ``curated_episodes``."""
    snapshot = load_export_snapshot(dataset_id, session=session)
    curated_rows = snapshot.episodes
    source_by_id = snapshot.sources
    backend = get_storage_backend()
    is_s3 = isinstance(backend, S3StorageBackend)

    temp_dir = Path(tempfile.mkdtemp(prefix="rovon_export_"))
    try:
        if is_s3:
            # Download only referenced source files directly into temp_dir (bypassing LRU cache).
            s3_src_root = temp_dir / "_s3_src"
            root_key = snapshot.dataset_root.as_posix()
            backend.download_to_file(
                join_storage_key(root_key, INFO_REL_PATH.as_posix()),
                s3_src_root / INFO_REL_PATH,
            )
            for optional_rel in ("meta/tasks.parquet", STATS_REL_PATH.as_posix()):
                opt_key = join_storage_key(root_key, optional_rel)
                try:
                    backend.download_to_file(opt_key, s3_src_root / optional_rel)
                except FileNotFoundError:
                    pass
            referenced_rels: set[str] = set()
            for ep in source_by_id.values():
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
            src_root = s3_src_root
        else:
            src_root = snapshot.dataset_root

        info = json.loads((src_root / INFO_REL_PATH).read_text(encoding="utf-8"))
        shards = build_export_shards(curated_rows, info, episodes_per_shard)
        total_episodes = len(curated_rows)
        num_shards = len(shards)

        if on_progress is not None:
            on_progress("writing_parquet", 0, total_episodes, num_shards)

        safe_stem = "".join(
            ch if (ch.isalnum() or ch in "._-") else "_"
            for ch in (snapshot.dataset_name or dataset_id).strip()
        ).strip(".") or dataset_id
        export_root_name = f"{safe_stem}_exported"
        dst_root = temp_dir / export_root_name
        dst_root.mkdir(parents=True, exist_ok=True)

        task_to_idx = write_curated_tasks_parquet(dst_root, curated_rows)
        write_curated_subtasks_parquet(dst_root, curated_rows)
        data_meta, total_frames = rebuild_data_parquets(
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
        write_reindexed_metadata(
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
        return BuiltExportDirectory(
            temp_dir=temp_dir,
            dataset_dir=dst_root,
            export_root_name=export_root_name,
            info=info,
            total_episodes=total_episodes,
            total_frames=total_frames,
            total_tasks=len(task_to_idx),
            num_shards=num_shards,
        )
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        raise


def export_dataset_zip(
    dataset_id: str,
    session: Session | None = None,
    *,
    episodes_per_shard: int | None = None,
    on_progress: ExportProgressCallback | None = None,
    max_export_bytes: int | None = None,
) -> tuple[Path, Path, str]:
    """Rebuild a clean sharded LeRobot v3.0+ dataset from active ``curated_episodes`` and zip it.

    Returns ``(temp_dir, zip_path, download_filename)``; caller is responsible for
    cleaning up ``temp_dir`` after streaming ``zip_path``.
    """
    started_at = time.perf_counter()
    eff_max_bytes = get_max_export_bytes() if max_export_bytes is None else max(0, int(max_export_bytes))
    built = export_dataset_directory(
        dataset_id,
        session=session,
        episodes_per_shard=episodes_per_shard,
        on_progress=on_progress,
    )
    try:
        if on_progress is not None:
            on_progress("packaging_zip", built.total_episodes, built.total_episodes, built.num_shards)
        zip_filename = f"{built.export_root_name}.zip"
        zip_path = built.temp_dir / zip_filename
        _zip_directory(
            built.dataset_dir,
            zip_path,
            built.export_root_name,
            max_export_bytes=eff_max_bytes,
        )

        elapsed_s = time.perf_counter() - started_at
        logger.info(
            "Exported dataset '%s' (%d episodes, %d shards, %d frames) in %.2fs",
            dataset_id,
            built.total_episodes,
            built.num_shards,
            built.total_frames,
            elapsed_s,
        )
        return built.temp_dir, zip_path, zip_filename
    except Exception:
        shutil.rmtree(built.temp_dir, ignore_errors=True)
        raise


__all__ = [
    "COMPRESSED_MEDIA_EXTENSIONS",
    "DEFAULT_EPISODES_PATH",
    "DEFAULT_EXPORT_EPISODES_PER_SHARD",
    "DEFAULT_EXPORT_FPS",
    "EXPORT_EPISODE_TABLE_CACHE_SIZE",
    "EXPORT_MAX_PARALLEL_CAMERAS",
    "EXPORT_SOURCE_PARQUET_CACHE_SIZE",
    "NUMERIC_STAT_DTYPES",
    "STATS_REL_PATH",
    "STATS_STREAM_BATCH_SIZE",
    "BoundedLruDict",
    "BuiltExportDirectory",
    "ExportEpisode",
    "ExportNotFoundError",
    "ExportProgressCallback",
    "ExportShardSpec",
    "ExportSnapshot",
    "ExportSourceEpisode",
    "ExportValidationError",
    "build_export_shards",
    "compute_dataset_stats",
    "export_dataset_directory",
    "export_dataset_zip",
    "load_export_snapshot",
    "rebuild_data_parquets",
    "resolve_chunks_size",
    "resolve_export_fps",
    "validate_exportable_dataset",
    "write_curated_tasks_parquet",
    "write_reindexed_metadata",
]
