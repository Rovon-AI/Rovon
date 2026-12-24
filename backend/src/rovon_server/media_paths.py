"""Media, video shard, sprite block, and telemetry block path resolution."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload

from .database import CuratedEpisode, Dataset, Episode, session_scope
from .editor import EditNotFoundError, parse_curated_id
from .models import AxisGroupInfo
from .scanner import resolve_video_rel_path
from .storage_backend import (
    StorageConfigurationError,
    StorageKeyError,
    get_storage_backend,
    join_storage_key,
    resolve_dataset_root_via_backend,
)
from .telemetry_blocks import TELEMETRY_BLOCK_SIZE, TelemetrySlotSpec
from .video_sprites import SPRITE_BLOCK_SIZE, SpriteSlotSpec


def resolve_dataset_video_key(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    session: Session | None = None,
) -> str | None:
    """Resolve the portable relative storage key for a dataset camera MP4 shard."""
    if chunk_index < 0 or file_index < 0:
        return None
    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        root_path = dataset.root_path
        video_path_template = dataset.video_path_template
        cameras_json = dataset.cameras_json

    registered_cameras = json.loads(cameras_json)
    if not any(str(cam.get("key")) == camera_key for cam in registered_cameras):
        return None

    rel_path = resolve_video_rel_path(video_path_template, camera_key, chunk_index, file_index)
    backend = get_storage_backend()
    try:
        root_key = backend.normalize_dataset_root_key(root_path)
        return join_storage_key(root_key, rel_path)
    except StorageKeyError:
        return None


def resolve_episode_video_key(
    episode_id: str,
    camera_key: str,
    session: Session | None = None,
) -> str | None:
    """Resolve the portable relative storage key for a curated or source episode MP4 shard."""
    with session_scope(session) as db:
        source_ep: Episode | None = None
        try:
            curated_uuid = parse_curated_id(episode_id)
            ce = db.get(CuratedEpisode, curated_uuid)
            if ce is not None and ce.clips:
                first_src_id = str(ce.clips[0]["source_episode_id"])
                source_ep = db.scalar(
                    select(Episode)
                    .options(joinedload(Episode.dataset))
                    .where(Episode.id == first_src_id)
                )
        except EditNotFoundError:
            source_ep = db.scalar(
                select(Episode)
                .options(joinedload(Episode.dataset))
                .where(Episode.id == episode_id)
            )

        if source_ep is None:
            return None
        dataset_root_path = source_ep.dataset.root_path
        video_segments_json = source_ep.video_segments_json

    segments: list[dict[str, Any]] = json.loads(video_segments_json)
    matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
    if matched is None:
        return None

    backend = get_storage_backend()
    try:
        root_key = backend.normalize_dataset_root_key(dataset_root_path)
        return join_storage_key(root_key, str(matched["relative_path"]))
    except StorageKeyError:
        return None


def _resolve_root(root_path: str) -> Path:
    return resolve_dataset_root_via_backend(root_path)


def _parse_axis_info(raw_json: str | None) -> AxisGroupInfo | None:
    if not raw_json:
        return None
    return AxisGroupInfo.model_validate_json(raw_json)


def resolve_episode_video_path(
    episode_id: str,
    camera_key: str,
    session: Session | None = None,
) -> Path | None:
    """Resolve the physical MP4 file path for a curated or source episode + camera."""
    with session_scope(session) as db:
        source_ep: Episode | None = None
        try:
            curated_uuid = parse_curated_id(episode_id)
            ce = db.get(CuratedEpisode, curated_uuid)
            if ce is not None and ce.clips:
                first_src_id = str(ce.clips[0]["source_episode_id"])
                source_ep = db.scalar(
                    select(Episode)
                    .options(joinedload(Episode.dataset))
                    .where(Episode.id == first_src_id)
                )
        except EditNotFoundError:
            source_ep = db.scalar(
                select(Episode)
                .options(joinedload(Episode.dataset))
                .where(Episode.id == episode_id)
            )

        if source_ep is None:
            return None
        dataset_root_path = source_ep.dataset.root_path
        video_segments_json = source_ep.video_segments_json

    segments: list[dict[str, Any]] = json.loads(video_segments_json)
    matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
    if matched is None:
        return None

    try:
        dataset_root = _resolve_root(dataset_root_path)
    except (ValueError, StorageConfigurationError):
        return None
    candidate = (dataset_root / str(matched["relative_path"])).resolve()
    if not candidate.is_relative_to(dataset_root) or not candidate.is_file():
        return None
    return candidate


def resolve_dataset_video_path(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    session: Session | None = None,
) -> Path | None:
    """Resolve the physical MP4 file path for ``(dataset_id, camera_key, chunk_index, file_index)``."""
    if chunk_index < 0 or file_index < 0:
        return None

    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        root_path = dataset.root_path
        video_path_template = dataset.video_path_template
        cameras_json = dataset.cameras_json

    registered_cameras = json.loads(cameras_json)
    if not any(str(cam.get("key")) == camera_key for cam in registered_cameras):
        return None

    try:
        dataset_root = _resolve_root(root_path)
    except (ValueError, StorageConfigurationError):
        return None

    rel_path = resolve_video_rel_path(
        video_path_template,
        camera_key,
        chunk_index,
        file_index,
    )
    candidate = (dataset_root / rel_path).resolve()
    if not candidate.is_relative_to(dataset_root) or not candidate.is_file():
        return None
    return candidate


def resolve_episode_first_frame_target(
    episode_id: str,
    camera_key: str,
    session: Session | None = None,
) -> tuple[Path, float] | None:
    """Resolve the physical MP4 shard path and first-frame timestamp for a curated or source episode."""
    with session_scope(session) as db:
        source_ep: Episode | None = None
        start_frame = 0
        try:
            curated_uuid = parse_curated_id(episode_id)
            ce = db.get(CuratedEpisode, curated_uuid)
            if ce is not None and ce.clips:
                first_clip = ce.clips[0]
                start_frame = max(0, int(first_clip["start_frame"]))
                source_ep = db.scalar(
                    select(Episode)
                    .options(joinedload(Episode.dataset))
                    .where(Episode.id == str(first_clip["source_episode_id"]))
                )
        except EditNotFoundError:
            source_ep = db.scalar(
                select(Episode)
                .options(joinedload(Episode.dataset))
                .where(Episode.id == episode_id)
            )

        if source_ep is None:
            return None
        dataset_root_path = source_ep.dataset.root_path
        fps = int(source_ep.dataset.fps) if int(source_ep.dataset.fps) > 0 else 30
        video_segments_json = source_ep.video_segments_json

    segments: list[dict[str, Any]] = json.loads(video_segments_json)
    matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
    if matched is None:
        return None

    try:
        dataset_root = _resolve_root(dataset_root_path)
    except (ValueError, StorageConfigurationError):
        return None

    candidate = (dataset_root / str(matched["relative_path"])).resolve()
    if not candidate.is_relative_to(dataset_root) or not candidate.is_file():
        return None

    target_ts = max(0.0, float(matched["from_timestamp"]) + start_frame / float(fps))
    return candidate, target_ts


def resolve_dataset_sprite_block_specs(
    dataset_id: str,
    camera_key: str,
    block_index: int,
    session: Session | None = None,
) -> list[SpriteSlotSpec] | None:
    """Resolve up to 100 Layer-1 source episode frame targets for one camera sprite sheet block."""
    if block_index < 0:
        return None

    start_ep = block_index * SPRITE_BLOCK_SIZE
    end_ep = start_ep + SPRITE_BLOCK_SIZE

    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        registered_cameras = json.loads(dataset.cameras_json)
        if not any(str(cam.get("key")) == camera_key for cam in registered_cameras):
            return None
        root_path = dataset.root_path
        ep_rows = list(
            db.execute(
                select(Episode.episode_index, Episode.video_segments_json)
                .where(
                    Episode.dataset_id == dataset_id,
                    Episode.episode_index >= start_ep,
                    Episode.episode_index < end_ep,
                )
                .order_by(Episode.episode_index.asc())
            ).all()
        )

    try:
        dataset_root = _resolve_root(root_path)
    except (ValueError, StorageConfigurationError):
        return None

    specs: list[SpriteSlotSpec] = []
    for ep_idx, video_segments_json in ep_rows:
        segments: list[dict[str, Any]] = json.loads(str(video_segments_json))
        matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
        if matched is None:
            continue
        candidate = (dataset_root / str(matched["relative_path"])).resolve()
        if not candidate.is_relative_to(dataset_root):
            continue
        specs.append(
            SpriteSlotSpec(
                slot=int(ep_idx) - start_ep,
                video_path=candidate,
                from_timestamp=max(0.0, float(matched["from_timestamp"])),
            )
        )
    return specs


@dataclass(frozen=True, slots=True)
class ResolvedTelemetryBlockInput:
    """Resolved Layer-1 Parquet shard slots and axis metadata for one telemetry block."""

    slot_specs: list[TelemetrySlotSpec]
    state_names: list[str]
    action_names: list[str]
    fps: int


def resolve_dataset_telemetry_block_specs(
    dataset_id: str,
    block_index: int,
    session: Session | None = None,
) -> ResolvedTelemetryBlockInput | None:
    """Resolve up to 100 Layer-1 source episodes for a dataset's binary telemetry block."""
    if block_index < 0:
        return None

    start_ep = block_index * TELEMETRY_BLOCK_SIZE
    end_ep = start_ep + TELEMETRY_BLOCK_SIZE

    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        root_path = dataset.root_path
        fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        state_info = _parse_axis_info(dataset.state_info_json)
        action_info = _parse_axis_info(dataset.action_info_json)
        ep_rows = list(
            db.execute(
                select(Episode.episode_index, Episode.data_relative_path, Episode.length)
                .where(
                    Episode.dataset_id == dataset_id,
                    Episode.episode_index >= start_ep,
                    Episode.episode_index < end_ep,
                )
                .order_by(Episode.episode_index.asc())
            ).all()
        )

    try:
        dataset_root = _resolve_root(root_path)
    except (ValueError, StorageConfigurationError):
        return None

    slot_specs: list[TelemetrySlotSpec] = []
    for ep_idx, data_rel_path, length in ep_rows:
        candidate = (dataset_root / str(data_rel_path)).resolve()
        if not candidate.is_relative_to(dataset_root):
            continue
        slot_specs.append(
            TelemetrySlotSpec(
                slot=int(ep_idx) - start_ep,
                episode_index=int(ep_idx),
                parquet_path=candidate,
                length=max(0, int(length)),
            )
        )

    state_names = list(state_info.axis_names) if state_info is not None else []
    action_names = list(action_info.axis_names) if action_info is not None else []
    return ResolvedTelemetryBlockInput(
        slot_specs=slot_specs,
        state_names=state_names,
        action_names=action_names,
        fps=fps,
    )


@dataclass(frozen=True, slots=True)
class SpriteKeySlotSpec:
    """One episode slot targeting an S3 object key for sprite generation."""

    slot: int
    key: str
    from_timestamp: float


@dataclass(frozen=True, slots=True)
class TelemetryKeySlotSpec:
    """One Layer-1 source episode slot targeting an S3 Parquet object key."""

    slot: int
    episode_index: int
    key: str
    length: int


@dataclass(frozen=True, slots=True)
class ResolvedTelemetryBlockKeyInput:
    """S3-backed telemetry block slots and axis metadata."""

    slot_specs: list[TelemetryKeySlotSpec]
    state_names: list[str]
    action_names: list[str]
    fps: int


def resolve_episode_first_frame_key_target(
    episode_id: str,
    camera_key: str,
    session: Session | None = None,
) -> tuple[str, float] | None:
    """Resolve the portable relative MP4 storage key and first-frame timestamp for an episode."""
    with session_scope(session) as db:
        source_ep: Episode | None = None
        start_frame = 0
        try:
            curated_uuid = parse_curated_id(episode_id)
            ce = db.get(CuratedEpisode, curated_uuid)
            if ce is not None and ce.clips:
                first_clip = ce.clips[0]
                start_frame = max(0, int(first_clip["start_frame"]))
                source_ep = db.scalar(
                    select(Episode)
                    .options(joinedload(Episode.dataset))
                    .where(Episode.id == str(first_clip["source_episode_id"]))
                )
        except EditNotFoundError:
            source_ep = db.scalar(
                select(Episode)
                .options(joinedload(Episode.dataset))
                .where(Episode.id == episode_id)
            )
        if source_ep is None:
            return None
        dataset_root_path = source_ep.dataset.root_path
        fps = int(source_ep.dataset.fps) if int(source_ep.dataset.fps) > 0 else 30
        video_segments_json = source_ep.video_segments_json

    segments: list[dict[str, Any]] = json.loads(video_segments_json)
    matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
    if matched is None:
        return None
    backend = get_storage_backend()
    try:
        root_key = backend.normalize_dataset_root_key(dataset_root_path)
        obj_key = join_storage_key(root_key, str(matched["relative_path"]))
    except StorageKeyError:
        return None
    target_ts = max(0.0, float(matched["from_timestamp"]) + start_frame / float(fps))
    return obj_key, target_ts


def resolve_dataset_sprite_block_key_specs(
    dataset_id: str,
    camera_key: str,
    block_index: int,
    session: Session | None = None,
) -> list[SpriteKeySlotSpec] | None:
    """Resolve up to 100 S3 MP4 object keys for one camera sprite sheet block."""
    if block_index < 0:
        return None
    start_ep = block_index * SPRITE_BLOCK_SIZE
    end_ep = start_ep + SPRITE_BLOCK_SIZE
    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        registered_cameras = json.loads(dataset.cameras_json)
        if not any(str(cam.get("key")) == camera_key for cam in registered_cameras):
            return None
        root_path = dataset.root_path
        ep_rows = list(
            db.execute(
                select(Episode.episode_index, Episode.video_segments_json)
                .where(
                    Episode.dataset_id == dataset_id,
                    Episode.episode_index >= start_ep,
                    Episode.episode_index < end_ep,
                )
                .order_by(Episode.episode_index.asc())
            ).all()
        )
    backend = get_storage_backend()
    try:
        root_key = backend.normalize_dataset_root_key(root_path)
    except StorageKeyError:
        return None
    specs: list[SpriteKeySlotSpec] = []
    for ep_idx, video_segments_json in ep_rows:
        segments: list[dict[str, Any]] = json.loads(str(video_segments_json))
        matched = next((seg for seg in segments if str(seg["camera_key"]) == camera_key), None)
        if matched is None:
            continue
        try:
            obj_key = join_storage_key(root_key, str(matched["relative_path"]))
        except StorageKeyError:
            continue
        specs.append(
            SpriteKeySlotSpec(
                slot=int(ep_idx) - start_ep,
                key=obj_key,
                from_timestamp=max(0.0, float(matched["from_timestamp"])),
            )
        )
    return specs


def resolve_dataset_telemetry_block_key_specs(
    dataset_id: str,
    block_index: int,
    session: Session | None = None,
) -> ResolvedTelemetryBlockKeyInput | None:
    """Resolve up to 100 S3 Parquet object keys for one dataset telemetry block."""
    if block_index < 0:
        return None
    start_ep = block_index * TELEMETRY_BLOCK_SIZE
    end_ep = start_ep + TELEMETRY_BLOCK_SIZE
    with session_scope(session) as db:
        dataset = db.get(Dataset, dataset_id)
        if dataset is None:
            return None
        root_path = dataset.root_path
        fps = int(dataset.fps) if int(dataset.fps) > 0 else 30
        state_info = _parse_axis_info(dataset.state_info_json)
        action_info = _parse_axis_info(dataset.action_info_json)
        ep_rows = list(
            db.execute(
                select(Episode.episode_index, Episode.data_relative_path, Episode.length)
                .where(
                    Episode.dataset_id == dataset_id,
                    Episode.episode_index >= start_ep,
                    Episode.episode_index < end_ep,
                )
                .order_by(Episode.episode_index.asc())
            ).all()
        )
    backend = get_storage_backend()
    try:
        root_key = backend.normalize_dataset_root_key(root_path)
    except StorageKeyError:
        return None
    slot_specs: list[TelemetryKeySlotSpec] = []
    for ep_idx, data_rel_path, length in ep_rows:
        try:
            obj_key = join_storage_key(root_key, str(data_rel_path))
        except StorageKeyError:
            continue
        slot_specs.append(
            TelemetryKeySlotSpec(
                slot=int(ep_idx) - start_ep,
                episode_index=int(ep_idx),
                key=obj_key,
                length=max(0, int(length)),
            )
        )
    return ResolvedTelemetryBlockKeyInput(
        slot_specs=slot_specs,
        state_names=list(state_info.axis_names) if state_info is not None else [],
        action_names=list(action_info.axis_names) if action_info is not None else [],
        fps=fps,
    )
