"""Domain service for user-scoped dataset storage metrics and preview cache cleanup."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path

from .database import get_cache_dir, get_datasets_dir
from .models import (
    CacheClearTarget,
    ClearPreviewCacheResponse,
    StorageSummaryResponse,
    TeamStorageBreakdown,
)
from .storage_backend import get_storage_backend
from .storage_object_cache import clear_object_cache
from .storage_s3 import S3StorageBackend
from .storage_stats import (
    CACHE_TEMP_ENTRY_PREFIX,
    DatasetStorageSnapshot,
    StorageNotFoundError,
    StoragePermissionError,
    StorageValidationError,
    TeamStorageSnapshot,
    classify_dataset_entry,
    clear_cache_namespace_dir,
    compute_directory_stats,
    load_user_storage_snapshots,
    read_volume_info,
    resolve_clear_target_teams,
)
from .telemetry_blocks import get_telemetry_cache_namespace
from .video_sprites import get_sprite_cache_namespace

_classify_dataset_entry = classify_dataset_entry
_compute_directory_stats = compute_directory_stats


def compute_storage_summary(
    snapshots: Sequence[TeamStorageSnapshot],
    *,
    datasets_dir: Path | None = None,
    cache_dir: Path | None = None,
) -> StorageSummaryResponse:
    """Compute volume capacity and per-team dataset/cache breakdowns for ``snapshots``."""
    active_datasets_dir = (datasets_dir or get_datasets_dir()).resolve()
    active_cache_dir = (cache_dir or get_cache_dir()).resolve()
    storage_backend_name = get_storage_backend(datasets_dir=active_datasets_dir).backend_name

    datasets_volume, cache_volume, cache_on_same_volume = read_volume_info(
        active_datasets_dir,
        active_cache_dir,
    )
    sprites_root = active_cache_dir / "sprites"
    telemetry_root = active_cache_dir / "telemetry"
    objects_root = active_cache_dir / "objects"
    object_cache_bytes, object_cache_files = compute_directory_stats(
        objects_root, ignore_tmp_prefix=True
    )

    team_breakdowns: list[TeamStorageBreakdown] = []
    total_dataset_count = 0
    managed_dataset_count = 0
    linked_dataset_count = 0
    unmeasured_dataset_count = 0
    managed_dataset_bytes = 0
    export_artifact_bytes = 0
    sprite_cache_bytes = 0
    sprite_cache_files = 0
    telemetry_cache_bytes = 0
    telemetry_cache_files = 0
    clearable_sprite_cache_bytes = 0
    clearable_sprite_cache_files = 0
    clearable_telemetry_cache_bytes = 0
    clearable_telemetry_cache_files = 0
    clearable_team_count = 0

    for team in snapshots:
        team_managed_count = 0
        team_linked_count = 0
        team_unmeasured_count = 0
        team_managed_bytes = 0
        team_sprite_bytes = 0
        team_sprite_files = 0
        team_telemetry_bytes = 0
        team_telemetry_files = 0

        seen_sprite_dirs: set[Path] = set()
        seen_telemetry_dirs: set[Path] = set()

        for ds in team.datasets:
            if storage_backend_name == "local":
                kind, resolved_dir = classify_dataset_entry(ds.root_path, active_datasets_dir)
                if kind == "managed" and resolved_dir is not None:
                    team_managed_count += 1
                    ds_bytes, _ = compute_directory_stats(resolved_dir)
                    team_managed_bytes += ds_bytes
                elif kind == "linked":
                    team_linked_count += 1
                elif ds.storage_bytes is None:
                    team_unmeasured_count += 1
            else:
                team_managed_count += 1
                if ds.storage_bytes is None:
                    # Keep NULL distinct from 0 bytes so legacy/unmeasured datasets are surfaced clearly.
                    team_unmeasured_count += 1
                else:
                    team_managed_bytes += max(0, int(ds.storage_bytes))

            tel_dir = telemetry_root / get_telemetry_cache_namespace(ds.dataset_id)
            if tel_dir not in seen_telemetry_dirs:
                seen_telemetry_dirs.add(tel_dir)
                t_bytes, t_files = compute_directory_stats(tel_dir, ignore_tmp_prefix=True)
                team_telemetry_bytes += t_bytes
                team_telemetry_files += t_files

            for camera_key in ds.camera_keys:
                spr_dir = sprites_root / get_sprite_cache_namespace(ds.dataset_id, camera_key)
                if spr_dir not in seen_sprite_dirs:
                    seen_sprite_dirs.add(spr_dir)
                    s_bytes, s_files = compute_directory_stats(spr_dir, ignore_tmp_prefix=True)
                    team_sprite_bytes += s_bytes
                    team_sprite_files += s_files

        team_total_cache_bytes = team_sprite_bytes + team_telemetry_bytes
        team_dataset_count = len(team.datasets)

        team_breakdowns.append(
            TeamStorageBreakdown(
                team_id=str(team.team_id),
                team_name=team.team_name,
                is_personal=team.is_personal,
                my_role=team.my_role,
                can_clear_cache=team.can_clear_cache,
                dataset_count=team_dataset_count,
                managed_dataset_count=team_managed_count,
                linked_dataset_count=team_linked_count,
                unmeasured_dataset_count=team_unmeasured_count,
                managed_dataset_bytes=team_managed_bytes,
                export_artifact_bytes=max(0, int(team.export_artifact_bytes)),
                sprite_cache_bytes=team_sprite_bytes,
                sprite_cache_files=team_sprite_files,
                telemetry_cache_bytes=team_telemetry_bytes,
                telemetry_cache_files=team_telemetry_files,
                total_cache_bytes=team_total_cache_bytes,
            )
        )

        total_dataset_count += team_dataset_count
        managed_dataset_count += team_managed_count
        linked_dataset_count += team_linked_count
        unmeasured_dataset_count += team_unmeasured_count
        managed_dataset_bytes += team_managed_bytes
        export_artifact_bytes += max(0, int(team.export_artifact_bytes))
        sprite_cache_bytes += team_sprite_bytes
        sprite_cache_files += team_sprite_files
        telemetry_cache_bytes += team_telemetry_bytes
        telemetry_cache_files += team_telemetry_files

        if team.can_clear_cache:
            clearable_team_count += 1
            clearable_sprite_cache_bytes += team_sprite_bytes
            clearable_sprite_cache_files += team_sprite_files
            clearable_telemetry_cache_bytes += team_telemetry_bytes
            clearable_telemetry_cache_files += team_telemetry_files

    can_clear_object_cache = any(team.is_default and team.can_clear_cache for team in snapshots)

    return StorageSummaryResponse(
        storage_backend=storage_backend_name,
        datasets_volume=datasets_volume,
        cache_volume=cache_volume,
        cache_on_same_volume=cache_on_same_volume,
        total_dataset_count=total_dataset_count,
        managed_dataset_count=managed_dataset_count,
        linked_dataset_count=linked_dataset_count,
        unmeasured_dataset_count=unmeasured_dataset_count,
        managed_dataset_bytes=managed_dataset_bytes,
        export_artifact_bytes=export_artifact_bytes,
        sprite_cache_bytes=sprite_cache_bytes,
        sprite_cache_files=sprite_cache_files,
        telemetry_cache_bytes=telemetry_cache_bytes,
        telemetry_cache_files=telemetry_cache_files,
        object_cache_bytes=object_cache_bytes,
        object_cache_files=object_cache_files,
        can_clear_object_cache=can_clear_object_cache,
        total_cache_bytes=sprite_cache_bytes + telemetry_cache_bytes,
        clearable_sprite_cache_bytes=clearable_sprite_cache_bytes,
        clearable_sprite_cache_files=clearable_sprite_cache_files,
        clearable_telemetry_cache_bytes=clearable_telemetry_cache_bytes,
        clearable_telemetry_cache_files=clearable_telemetry_cache_files,
        clearable_total_cache_bytes=(
            clearable_sprite_cache_bytes + clearable_telemetry_cache_bytes
        ),
        clearable_team_count=clearable_team_count,
        teams=team_breakdowns,
        computed_at=datetime.now(UTC).isoformat(),
    )


def clear_preview_cache(
    snapshots: Sequence[TeamStorageSnapshot],
    *,
    target: CacheClearTarget = "all",
    team_id: str | None = None,
    datasets_dir: Path | None = None,
    cache_dir: Path | None = None,
) -> ClearPreviewCacheResponse:
    """Delete preview cache files for authorized teams and return freed totals plus fresh summary."""
    if target not in ("all", "sprites", "telemetry", "objects"):
        raise StorageValidationError(f"Unsupported cache target '{target}'.")

    scoped_to_team = team_id is not None and bool(team_id.strip())
    if scoped_to_team and target == "objects":
        raise StorageValidationError(
            "Object cache is shared across all teams on this server and cannot be cleared per team; omit team_id."
        )

    if target == "objects":
        if not any(team.is_default and team.can_clear_cache for team in snapshots):
            raise StoragePermissionError(
                "Only Default-team editors/admins can clear the server-wide shared object cache."
            )
        target_teams = []
    else:
        target_teams = resolve_clear_target_teams(snapshots, team_id)

    active_datasets_dir = (datasets_dir or get_datasets_dir()).resolve()
    active_cache_dir = (cache_dir or get_cache_dir()).resolve()
    sprites_root = active_cache_dir / "sprites"
    telemetry_root = active_cache_dir / "telemetry"

    clear_sprites = target in ("all", "sprites")
    clear_telemetry = target in ("all", "telemetry")
    # Shared S3 objects/ cache is cleared only when explicitly requested via target="objects"
    # so routine team or personal "all" preview clears never disrupt other teams.
    clear_objects = target == "objects"

    sprite_deleted_bytes = 0
    sprite_deleted_files = 0
    telemetry_deleted_bytes = 0
    telemetry_deleted_files = 0
    objects_deleted_bytes = 0
    objects_deleted_files = 0

    seen_sprite_dirs: set[Path] = set()
    seen_telemetry_dirs: set[Path] = set()

    for team in target_teams:
        for ds in team.datasets:
            if clear_telemetry:
                tel_dir = telemetry_root / get_telemetry_cache_namespace(ds.dataset_id)
                if tel_dir not in seen_telemetry_dirs:
                    seen_telemetry_dirs.add(tel_dir)
                    d_bytes, d_files = clear_cache_namespace_dir(tel_dir, telemetry_root)
                    telemetry_deleted_bytes += d_bytes
                    telemetry_deleted_files += d_files

            if clear_sprites:
                for camera_key in ds.camera_keys:
                    spr_dir = sprites_root / get_sprite_cache_namespace(ds.dataset_id, camera_key)
                    if spr_dir not in seen_sprite_dirs:
                        seen_sprite_dirs.add(spr_dir)
                        d_bytes, d_files = clear_cache_namespace_dir(spr_dir, sprites_root)
                        sprite_deleted_bytes += d_bytes
                        sprite_deleted_files += d_files

    if clear_objects:
        if cache_dir is not None:
            objects_deleted_bytes, objects_deleted_files = clear_object_cache(cache_dir=active_cache_dir)
        else:
            backend = get_storage_backend(datasets_dir=active_datasets_dir)
            if isinstance(backend, S3StorageBackend):
                # Use the shared backend cache instance so actively pinned files are skipped.
                objects_deleted_bytes, objects_deleted_files = backend.object_cache.clear()
            else:
                objects_deleted_bytes, objects_deleted_files = clear_object_cache(cache_dir=active_cache_dir)

    summary = compute_storage_summary(
        snapshots,
        datasets_dir=active_datasets_dir,
        cache_dir=active_cache_dir,
    )

    normalized_team_id = str(target_teams[0].team_id) if team_id is not None and team_id.strip() else None
    return ClearPreviewCacheResponse(
        target=target,
        team_id=normalized_team_id,
        cleared_team_count=len(target_teams),
        deleted_bytes=sprite_deleted_bytes + telemetry_deleted_bytes + objects_deleted_bytes,
        deleted_files=sprite_deleted_files + telemetry_deleted_files + objects_deleted_files,
        sprite_deleted_bytes=sprite_deleted_bytes,
        sprite_deleted_files=sprite_deleted_files,
        telemetry_deleted_bytes=telemetry_deleted_bytes,
        telemetry_deleted_files=telemetry_deleted_files,
        objects_deleted_bytes=objects_deleted_bytes,
        objects_deleted_files=objects_deleted_files,
        summary=summary,
    )


__all__ = [
    "CACHE_TEMP_ENTRY_PREFIX",
    "DatasetStorageSnapshot",
    "StorageNotFoundError",
    "StoragePermissionError",
    "StorageValidationError",
    "TeamStorageSnapshot",
    "clear_preview_cache",
    "compute_storage_summary",
    "load_user_storage_snapshots",
    "resolve_clear_target_teams",
]
