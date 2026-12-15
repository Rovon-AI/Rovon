"""Dataset ownership transfer (team move) and physical/cache storage cleanup."""

from __future__ import annotations

import json
import os
import shutil
import uuid
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .authorization import AuthorizedDatasetContext, authorize_team_access, parse_team_uuid
from .database import CuratedEpisode, Dataset, Team, get_cache_dir, get_datasets_dir
from .models import CameraInfo, DatasetSummary, DeleteDatasetResponse
from .realtime import emit_access_change_in_tx
from .team_common import TeamConflictError, TeamValidationError
from .telemetry_blocks import get_telemetry_cache_namespace
from .video_sprites import get_sprite_cache_namespace


def _dataset_to_summary(ds: Dataset, team: Team, db: Session) -> DatasetSummary:
    """Build a DatasetSummary after moving a dataset between teams."""
    from .services import _parse_axis_info

    active_eps, deleted_eps, total_tasks, total_frames = db.execute(
        select(
            func.count().filter(CuratedEpisode.is_deleted.is_(False)),
            func.count().filter(CuratedEpisode.is_deleted.is_(True)),
            func.count(func.distinct(CuratedEpisode.task_text)).filter(
                CuratedEpisode.is_deleted.is_(False)
            ),
            func.coalesce(
                func.sum(CuratedEpisode.frame_count).filter(CuratedEpisode.is_deleted.is_(False)),
                0,
            ),
        ).where(CuratedEpisode.dataset_id == ds.id)
    ).one()

    total_eps = int(active_eps or 0) + int(deleted_eps or 0)
    return DatasetSummary(
        id=ds.id,
        name=ds.name,
        team_id=str(ds.team_id),
        team_name=team.name,
        created_by=str(ds.created_by) if ds.created_by else None,
        codebase_version=ds.codebase_version,
        robot_type=ds.robot_type,
        fps=int(ds.fps),
        total_episodes=total_eps if total_eps > 0 else int(ds.total_episodes),
        active_episodes=int(active_eps or 0),
        deleted_episodes=int(deleted_eps or 0),
        total_frames=int(total_frames or 0) if total_eps > 0 else int(ds.total_frames),
        total_tasks=int(total_tasks or 0) if total_eps > 0 else int(ds.total_tasks),
        cameras=[CameraInfo.model_validate(c) for c in json.loads(ds.cameras_json)],
        state_info=_parse_axis_info(ds.state_info_json),
        action_info=_parse_axis_info(ds.action_info_json),
        updated_at=ds.updated_at,
    )


def _resolve_existing_dataset_entry_path(stored_root_path: str) -> Path | None:
    """Locate an existing lexical dataset directory or symlink inside ``datasets_dir``."""
    base_dir = get_datasets_dir().resolve()
    stored = Path(stored_root_path)
    if stored.is_absolute():
        lexical = Path(os.path.normpath(stored))
        if not lexical.is_relative_to(base_dir):
            lexical = Path(os.path.normpath(base_dir / stored.name))
    else:
        lexical = Path(os.path.normpath(base_dir / stored))

    if not lexical.is_relative_to(base_dir) or lexical == base_dir:
        return None
    if not lexical.parent.resolve().is_relative_to(base_dir):
        return None
    if lexical.is_symlink() or lexical.is_dir():
        return lexical
    return None


def move_dataset_to_team(
    db: Session,
    auth_ctx: AuthorizedDatasetContext,
    target_team_id: str,
) -> DatasetSummary:
    """Move ``auth_ctx.dataset`` to ``target_team_id`` on both PostgreSQL and disk."""
    target_uuid = parse_team_uuid(target_team_id)
    if target_uuid == auth_ctx.dataset.team_id:
        raise TeamValidationError("Dataset is already in the selected team.")

    target_ctx = authorize_team_access(db, auth_ctx.user, target_uuid, "can_import")
    name_conflict = db.scalar(
        select(Dataset.id).where(
            Dataset.team_id == target_ctx.team.id,
            Dataset.name == auth_ctx.dataset.name,
            Dataset.id != auth_ctx.dataset.id,
        )
    )
    if name_conflict is not None:
        raise TeamConflictError(
            f"A dataset named '{auth_ctx.dataset.name}' already exists in '{target_ctx.team.name}'."
        )

    base_dir = get_datasets_dir().resolve()
    src_entry = _resolve_existing_dataset_entry_path(auth_ctx.dataset.root_path)
    dest_entry: Path | None = None
    new_root_path = auth_ctx.dataset.root_path
    if src_entry is not None:
        target_team_dir = Path(os.path.normpath(base_dir / str(target_ctx.team.id)))
        if not target_team_dir.is_relative_to(base_dir) or target_team_dir == base_dir:
            raise TeamValidationError("Invalid destination team directory.")
        dest_entry = Path(os.path.normpath(target_team_dir / auth_ctx.dataset.id))
        if not dest_entry.is_relative_to(target_team_dir):
            raise TeamValidationError("Invalid destination dataset path.")
        if dest_entry != src_entry and (dest_entry.exists() or dest_entry.is_symlink()):
            raise TeamConflictError(
                f"Destination path already exists for dataset '{auth_ctx.dataset.id}'."
            )
        new_root_path = f"{target_ctx.team.id}/{auth_ctx.dataset.id}"

    old_team_id = auth_ctx.dataset.team_id
    auth_ctx.dataset.team_id = target_ctx.team.id
    auth_ctx.dataset.root_path = new_root_path
    auth_ctx.dataset.updated_at = datetime.now(UTC).isoformat()
    emit_access_change_in_tx(
        db,
        team_id=old_team_id,
        dataset_id=auth_ctx.dataset.id,
        reason="dataset_moved",
    )
    db.flush()

    if src_entry is not None and dest_entry is not None and src_entry != dest_entry:
        dest_entry.parent.mkdir(parents=True, exist_ok=True)
        os.replace(src_entry, dest_entry)

    return _dataset_to_summary(auth_ctx.dataset, target_ctx.team, db)


def _cleanup_dataset_caches(dataset_id: str, cameras_json: str) -> None:
    """Best-effort cleanup of sprite and telemetry block disk caches for ``dataset_id``."""
    cache_root = get_cache_dir()
    telemetry_ns = get_telemetry_cache_namespace(dataset_id)
    shutil.rmtree(cache_root / "telemetry" / telemetry_ns, ignore_errors=True)

    try:
        cameras = json.loads(cameras_json)
    except json.JSONDecodeError:
        cameras = []
    for cam in cameras:
        cam_key = cam.get("key") if isinstance(cam, dict) else None
        if not cam_key:
            continue
        sprite_ns = get_sprite_cache_namespace(dataset_id, cam_key)
        shutil.rmtree(cache_root / "sprites" / sprite_ns, ignore_errors=True)


def _remove_dataset_entry_safely(stored_root_path: str) -> bool:
    """Remove a dataset directory or unlink a symlink inside ``datasets_dir`` without deleting link targets."""
    base_dir = get_datasets_dir().resolve()
    stored = Path(stored_root_path)
    if stored.is_absolute():
        lexical = Path(os.path.normpath(stored))
        if not lexical.is_relative_to(base_dir):
            lexical = Path(os.path.normpath(base_dir / stored.name))
    else:
        lexical = Path(os.path.normpath(base_dir / stored))

    if not lexical.is_relative_to(base_dir) or lexical == base_dir:
        return False

    if lexical.is_symlink():
        lexical.unlink(missing_ok=True)
        return True

    if lexical.is_dir():
        resolved = lexical.resolve()
        if resolved.is_relative_to(base_dir) and resolved != base_dir:
            shutil.rmtree(resolved, ignore_errors=True)
            return True

    return False


def cleanup_dataset_storage(
    dataset_id: str,
    cameras_json: str,
    stored_root_path: str,
    *,
    delete_files: bool = True,
) -> bool:
    """Clean up disk caches and safely remove/unlink the dataset entry if requested."""
    _cleanup_dataset_caches(dataset_id, cameras_json)
    return _remove_dataset_entry_safely(stored_root_path) if delete_files else False


def remove_empty_team_dir_safely(team_id: uuid.UUID) -> None:
    """Remove an empty team directory strictly inside ``datasets_dir`` without following symlinks."""
    base_dir = get_datasets_dir().resolve()
    team_dir = Path(os.path.normpath(base_dir / str(team_id)))
    if not team_dir.is_relative_to(base_dir) or team_dir == base_dir:
        return
    if team_dir.is_symlink() or not team_dir.is_dir():
        return
    try:
        team_dir.rmdir()
    except OSError:
        pass


def delete_dataset(
    db: Session,
    auth_ctx: AuthorizedDatasetContext,
    *,
    delete_files: bool = True,
) -> DeleteDatasetResponse:
    """Delete a dataset's database records (and optionally local files/symlink)."""
    dataset_id = auth_ctx.dataset.id
    team_id = auth_ctx.team.id
    stored_root_path = auth_ctx.dataset.root_path
    cameras_json = auth_ctx.dataset.cameras_json

    db.delete(auth_ctx.dataset)
    emit_access_change_in_tx(
        db,
        team_id=team_id,
        dataset_id=dataset_id,
        reason="dataset_deleted",
    )
    db.flush()

    deleted_files = cleanup_dataset_storage(
        dataset_id,
        cameras_json,
        stored_root_path,
        delete_files=delete_files,
    )
    return DeleteDatasetResponse(
        ok=True,
        dataset_id=dataset_id,
        deleted_files=deleted_files,
    )
