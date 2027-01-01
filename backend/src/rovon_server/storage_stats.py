"""Storage snapshot loaders, permission checks, and low-level directory/cache stat helpers."""

from __future__ import annotations

import json
import os
import shutil
import uuid
from collections import defaultdict
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .authorization import resolve_member_permissions
from .database import Dataset, ExportJob, Team, TeamMember
from .models import StorageVolumeUsage

CACHE_TEMP_ENTRY_PREFIX = ".tmp_"


class StorageNotFoundError(LookupError):
    """Raised when a requested storage target team is missing or invisible to the caller."""


class StoragePermissionError(PermissionError):
    """Raised when the caller lacks permission to clear caches for a target team."""


class StorageValidationError(ValueError):
    """Raised when a storage operation receives invalid parameters."""


@dataclass(frozen=True, slots=True)
class DatasetStorageSnapshot:
    """Read-only database snapshot of a dataset's storage path and camera keys."""

    dataset_id: str
    team_id: uuid.UUID
    root_path: str
    camera_keys: tuple[str, ...]
    storage_bytes: int | None = None


@dataclass(frozen=True, slots=True)
class TeamStorageSnapshot:
    """Read-only database snapshot of one team and its datasets for the current user."""

    team_id: uuid.UUID
    team_name: str
    is_personal: bool
    my_role: str
    can_clear_cache: bool
    datasets: tuple[DatasetStorageSnapshot, ...]
    export_artifact_bytes: int = 0
    is_default: bool = False


def _parse_camera_keys(cameras_json: str) -> tuple[str, ...]:
    """Extract unique non-empty camera keys from serialized dataset camera metadata."""
    try:
        parsed = json.loads(cameras_json)
    except (json.JSONDecodeError, TypeError):
        return ()
    if not isinstance(parsed, list):
        return ()

    keys: list[str] = []
    seen: set[str] = set()
    for item in parsed:
        if not isinstance(item, dict):
            continue
        raw_key = item.get("key")
        if not isinstance(raw_key, str):
            continue
        key = raw_key.strip()
        if key and key not in seen:
            seen.add(key)
            keys.append(key)
    return tuple(keys)


def load_user_storage_snapshots(db: Session, user_id: uuid.UUID) -> list[TeamStorageSnapshot]:
    """Load team membership, edit permissions, and dataset metadata for ``user_id``."""
    team_rows = db.execute(
        select(Team, TeamMember)
        .join(TeamMember, TeamMember.team_id == Team.id)
        .where(TeamMember.user_id == user_id)
        .order_by(Team.is_personal.desc(), Team.name.asc(), Team.created_at.asc())
    ).all()
    if not team_rows:
        return []

    team_ids = [team.id for team, _ in team_rows]
    dataset_rows = db.scalars(
        select(Dataset)
        .where(Dataset.team_id.in_(team_ids))
        .order_by(Dataset.name.asc(), Dataset.id.asc())
    ).all()

    datasets_by_team: dict[uuid.UUID, list[DatasetStorageSnapshot]] = defaultdict(list)
    for ds in dataset_rows:
        datasets_by_team[ds.team_id].append(
            DatasetStorageSnapshot(
                dataset_id=str(ds.id),
                team_id=ds.team_id,
                root_path=str(ds.root_path),
                camera_keys=_parse_camera_keys(ds.cameras_json),
                storage_bytes=int(ds.storage_bytes) if ds.storage_bytes is not None else None,
            )
        )

    export_bytes_by_team: dict[uuid.UUID, int] = {
        row[0]: max(0, int(row[1] or 0))
        for row in db.execute(
            select(ExportJob.team_id, func.coalesce(func.sum(ExportJob.artifact_size), 0))
            .where(
                ExportJob.team_id.in_(team_ids),
                ExportJob.artifact_key.is_not(None),
                ExportJob.artifact_size.is_not(None),
            )
            .group_by(ExportJob.team_id)
        ).all()
    }

    snapshots: list[TeamStorageSnapshot] = []
    for team, member in team_rows:
        perms = resolve_member_permissions(member.role, member.permissions_json)
        snapshots.append(
            TeamStorageSnapshot(
                team_id=team.id,
                team_name=team.name,
                is_personal=bool(team.is_personal),
                my_role=str(member.role),
                can_clear_cache=bool(perms.can_edit),
                datasets=tuple(datasets_by_team.get(team.id, ())),
                export_artifact_bytes=export_bytes_by_team.get(team.id, 0),
                is_default=bool(team.is_default),
            )
        )
    return snapshots


def resolve_clear_target_teams(
    snapshots: Sequence[TeamStorageSnapshot],
    team_id: str | None,
) -> list[TeamStorageSnapshot]:
    """Resolve and authorize target teams for preview cache clearing."""
    if team_id is not None and team_id.strip():
        raw_id = team_id.strip()
        try:
            parsed_uuid = uuid.UUID(raw_id)
        except (ValueError, AttributeError) as exc:
            raise StorageNotFoundError(f"Team '{raw_id}' not found") from exc

        matched = next((item for item in snapshots if item.team_id == parsed_uuid), None)
        if matched is None:
            raise StorageNotFoundError(f"Team '{raw_id}' not found")
        if not matched.can_clear_cache:
            raise StoragePermissionError(
                "Edit permission is required to clear preview cache for this team."
            )
        return [matched]

    editable = [item for item in snapshots if item.can_clear_cache]
    if not editable:
        raise StoragePermissionError(
            "Edit permission on at least one team is required to clear preview cache."
        )
    return editable


def _nearest_existing_path(path: Path) -> Path:
    """Return ``path`` or its nearest existing ancestor so ``disk_usage`` works before dirs exist."""
    for candidate in (path, *path.parents):
        if candidate.exists():
            return candidate
    return Path("/")


def read_volume_info(
    datasets_dir: Path,
    cache_dir: Path,
) -> tuple[StorageVolumeUsage, StorageVolumeUsage, bool]:
    """Read disk capacity for datasets and cache volumes without exposing host paths."""
    ds_probe = _nearest_existing_path(datasets_dir)
    cache_probe = _nearest_existing_path(cache_dir)

    ds_usage = shutil.disk_usage(ds_probe)
    cache_usage = shutil.disk_usage(cache_probe)

    same_volume = False
    try:
        same_volume = os.stat(ds_probe).st_dev == os.stat(cache_probe).st_dev
    except OSError:
        same_volume = ds_probe.resolve() == cache_probe.resolve()

    return (
        StorageVolumeUsage(
            total_bytes=max(0, int(ds_usage.total)),
            used_bytes=max(0, int(ds_usage.used)),
            free_bytes=max(0, int(ds_usage.free)),
        ),
        StorageVolumeUsage(
            total_bytes=max(0, int(cache_usage.total)),
            used_bytes=max(0, int(cache_usage.used)),
            free_bytes=max(0, int(cache_usage.free)),
        ),
        same_volume,
    )


def classify_dataset_entry(
    stored_root_path: str,
    datasets_dir: Path,
) -> tuple[Literal["managed", "linked", "missing"], Path | None]:
    """Classify a stored dataset path as managed directory, linked symlink, or missing/escaping."""
    base_dir = datasets_dir.resolve()
    stored = Path(stored_root_path)
    if stored.is_absolute():
        lexical = Path(os.path.normpath(stored))
        if not lexical.is_relative_to(base_dir):
            lexical = Path(os.path.normpath(base_dir / stored.name))
    else:
        lexical = Path(os.path.normpath(base_dir / stored))

    if not lexical.is_relative_to(base_dir) or lexical == base_dir:
        return "missing", None

    # Ensure intermediate parent directory (e.g. <datasets_dir>/<team_id>) stays inside base_dir.
    if lexical.parent != base_dir:
        if lexical.parent.is_symlink():
            return "missing", None
        try:
            if not lexical.parent.resolve().is_relative_to(base_dir):
                return "missing", None
        except OSError:
            return "missing", None

    if lexical.is_symlink():
        return "linked", None

    if lexical.is_dir():
        try:
            resolved = lexical.resolve()
        except OSError:
            return "missing", None
        if resolved.is_relative_to(base_dir) and resolved != base_dir:
            return "managed", resolved

    return "missing", None


def compute_directory_stats(
    root_dir: Path,
    *,
    ignore_tmp_prefix: bool = False,
) -> tuple[int, int]:
    """Return ``(total_bytes, file_count)`` for regular files strictly inside ``root_dir``."""
    if root_dir.is_symlink() or not root_dir.is_dir():
        return 0, 0

    total_bytes = 0
    file_count = 0
    stack: list[Path] = [root_dir]

    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as it:
                for entry in it:
                    if ignore_tmp_prefix and entry.name.startswith(CACHE_TEMP_ENTRY_PREFIX):
                        continue
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total_bytes += int(entry.stat(follow_symlinks=False).st_size)
                            file_count += 1
                    except OSError:
                        continue
        except OSError:
            continue

    return total_bytes, file_count


def clear_cache_namespace_dir(namespace_dir: Path, cache_root: Path) -> tuple[int, int]:
    """Remove generated cache files inside one verified cache namespace directory."""
    if (
        cache_root.is_symlink()
        or not namespace_dir.exists()
        or namespace_dir.is_symlink()
        or not namespace_dir.is_dir()
    ):
        return 0, 0

    try:
        resolved_root = cache_root.resolve()
        resolved_ns = namespace_dir.resolve()
    except OSError:
        return 0, 0

    if not resolved_ns.is_relative_to(resolved_root) or resolved_ns == resolved_root:
        return 0, 0

    deleted_bytes = 0
    deleted_files = 0
    try:
        with os.scandir(resolved_ns) as it:
            for entry in it:
                if entry.name.startswith(CACHE_TEMP_ENTRY_PREFIX):
                    continue
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_file(follow_symlinks=False):
                        file_size = int(entry.stat(follow_symlinks=False).st_size)
                        os.unlink(entry.path)
                        deleted_bytes += file_size
                        deleted_files += 1
                except OSError:
                    continue
    except OSError:
        return deleted_bytes, deleted_files

    with suppress(OSError):
        resolved_ns.rmdir()

    return deleted_bytes, deleted_files
