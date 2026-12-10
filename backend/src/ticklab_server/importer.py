"""Streaming same-volume ZIP & local directory dataset importer with LeRobot v3.0+ validation."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import threading
import uuid
import zipfile
import zlib
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO

import pyarrow.parquet as pq
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .database import Dataset, get_datasets_dir, get_session, init_db
from .models import ImportDatasetResult, LocalImportMode
from .scanner import (
    DEFAULT_DATA_PATH,
    DEFAULT_VIDEO_PATH,
    EPISODES_REL_DIR,
    INFO_REL_PATH,
    index_single_dataset,
)
from .teams import ensure_default_team

SUPPORTED_VERSION_PREFIX = "v3"
MACOS_METADATA_DIR = "__MACOSX"
STAGING_DIR_PREFIX = ".staging_"
UPLOAD_STREAM_CHUNK_BYTES = 1_048_576  # 1 MiB streaming buffer onto destination volume
EXTRACT_CHUNK_BYTES = 1_048_576  # 1 MiB chunked ZIP member write so cancellation aborts quickly
ZIP_UPLOAD_FILENAME = "upload.zip"
EXTRACT_SUBDIR_NAME = "extracted"
COPY_SUBDIR_NAME = "copied"
ZIP_SYMLINK_MODE = stat.S_IFLNK
DATASET_NAME_PATTERN = re.compile(r"^[A-Za-z0-9._-]+$")
REQUIRED_INFO_KEYS = ("codebase_version", "fps", "features")
REQUIRED_EPISODE_COLUMNS = (
    "episode_index",
    "length",
    "data/chunk_index",
    "data/file_index",
    "dataset_from_index",
    "dataset_to_index",
)


class ImportValidationError(ValueError):
    """Raised when an uploaded archive or local path violates LeRobot v3.0+ schema."""


class DatasetConflictError(ValueError):
    """Raised when importing a dataset whose target directory ID already exists."""


class ImportCancelledError(RuntimeError):
    """Raised when the client disconnects or cancels an in-flight dataset import."""


@dataclass(frozen=True)
class StagedDatasetImport:
    """Validated dataset placed atomically at ``destination`` and ready for PostgreSQL upsert."""

    target_datasets_dir: Path
    destination: Path
    dataset_id: str
    dataset_name: str
    info: dict[str, Any]
    episode_rows: list[dict[str, Any]]


def _check_cancelled(cancel_event: threading.Event | None) -> None:
    """Abort long-running filesystem/validation work cooperatively when cancelled."""
    if cancel_event is not None and cancel_event.is_set():
        raise ImportCancelledError("Dataset import cancelled by client.")


def _is_symlink_member(member: zipfile.ZipInfo) -> bool:
    """Detect POSIX symlink entries inside a ZIP archive via external_attr."""
    mode = (member.external_attr >> 16) & 0o170000
    return mode == ZIP_SYMLINK_MODE


def _validate_and_extract_zip(
    zip_path: Path,
    extract_dir: Path,
    cancel_event: threading.Event | None = None,
) -> None:
    """Safely extract a ZIP archive with Zip Slip blocking and chunk-level cancellation.

    Pre-validates every archive member path before writing any bytes to disk so crafted
    ``../`` entries, symlinks, or absolute paths cannot escape ``extract_dir``.
    """
    _check_cancelled(cancel_event)
    if not zipfile.is_zipfile(zip_path):
        raise ImportValidationError("Uploaded file is not a valid ZIP archive.")

    resolved_root = extract_dir.resolve()
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            members = zf.infolist()
            if not members:
                raise ImportValidationError("ZIP archive is empty.")

            for member in members:
                if _is_symlink_member(member):
                    raise ImportValidationError(
                        f"Symlink entries are not permitted: {member.filename}"
                    )
                member_path = Path(member.filename)
                if member_path.is_absolute() or ".." in member_path.parts:
                    raise ImportValidationError(f"Unsafe archive entry path: {member.filename}")
                target_path = (resolved_root / member_path).resolve()
                if not target_path.is_relative_to(resolved_root):
                    raise ImportValidationError(
                        f"Archive path escapes staging directory: {member.filename}"
                    )

            for member in members:
                _check_cancelled(cancel_event)
                member_path = Path(member.filename)
                if not member_path.parts or member_path.parts[0] == MACOS_METADATA_DIR:
                    continue

                target_path = resolved_root / member_path
                if member.is_dir():
                    target_path.mkdir(parents=True, exist_ok=True)
                    continue

                target_path.parent.mkdir(parents=True, exist_ok=True)
                with zf.open(member, "r") as src_fp, target_path.open("wb") as dst_fp:
                    while chunk := src_fp.read(EXTRACT_CHUNK_BYTES):
                        _check_cancelled(cancel_event)
                        dst_fp.write(chunk)
    except (zipfile.BadZipFile, EOFError, zlib.error) as exc:
        raise ImportValidationError(f"Corrupted or incomplete ZIP archive: {exc}") from exc


def _locate_dataset_root(extract_dir: Path, fallback_name: str) -> tuple[Path, str]:
    """Locate the dataset root directory containing ``meta/info.json`` inside ``extract_dir``."""
    if (extract_dir / INFO_REL_PATH).is_file():
        return extract_dir, fallback_name

    top_dirs = [
        p
        for p in extract_dir.iterdir()
        if p.is_dir() and p.name != MACOS_METADATA_DIR and not p.name.startswith(".")
    ]
    if len(top_dirs) == 1 and (top_dirs[0] / INFO_REL_PATH).is_file():
        return top_dirs[0], top_dirs[0].name

    raise ImportValidationError(
        "Could not locate 'meta/info.json' at the archive root or inside a single top-level folder."
    )


def _sanitize_dataset_name(raw_name: str) -> str:
    """Validate and normalize the target dataset folder ID."""
    cleaned = raw_name.strip()
    if cleaned.lower().endswith(".zip"):
        cleaned = cleaned[:-4]
    if not cleaned or not DATASET_NAME_PATTERN.match(cleaned) or cleaned in (".", ".."):
        raise ImportValidationError(
            "Dataset name must contain only letters, numbers, '.', '_', or '-'."
        )
    if cleaned.startswith("."):
        raise ImportValidationError("Dataset name cannot start with '.'.")
    return cleaned


def _validate_info_json(dataset_root: Path) -> dict[str, Any]:
    """Parse and validate ``meta/info.json`` for LeRobot v3.0+ compatibility."""
    info_path = dataset_root / INFO_REL_PATH
    if not info_path.is_file():
        raise ImportValidationError("Missing required file: meta/info.json.")
    try:
        info = json.loads(info_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ImportValidationError(f"Invalid meta/info.json: {exc}") from exc

    if not isinstance(info, dict):
        raise ImportValidationError("meta/info.json must be a JSON object.")

    missing = [key for key in REQUIRED_INFO_KEYS if key not in info]
    if missing:
        raise ImportValidationError(f"meta/info.json missing required keys: {', '.join(missing)}")

    version = str(info.get("codebase_version", ""))
    if not version.startswith(SUPPORTED_VERSION_PREFIX):
        raise ImportValidationError(
            f"Unsupported codebase_version '{version}'; expected LeRobot v3.0+."
        )

    fps = info.get("fps")
    if not isinstance(fps, (int, float)) or fps <= 0:
        raise ImportValidationError(f"meta/info.json has invalid fps: {fps!r}")

    if not isinstance(info.get("features"), dict) or not info["features"]:
        raise ImportValidationError("meta/info.json 'features' must be a non-empty object.")
    return info


def _validate_episodes_and_media(
    dataset_root: Path,
    info: dict[str, Any],
    cancel_event: threading.Event | None = None,
) -> list[dict[str, Any]]:
    """Verify ``meta/episodes/*/*.parquet`` schema, referenced shards, and return parsed rows.

    Why cache by relative string: thousands of episodes typically share a handful of
    Parquet/MP4 shards; checking string membership before ``Path.resolve()`` eliminates
    redundant filesystem syscalls, and returning rows avoids a second Parquet read during
    PostgreSQL indexing.
    """
    episodes_dir = dataset_root / EPISODES_REL_DIR
    ep_files = sorted(episodes_dir.glob("*/*.parquet"))
    if not ep_files:
        raise ImportValidationError("Missing episode metadata files under meta/episodes/*/*.parquet.")

    rows: list[dict[str, Any]] = []
    for pq_path in ep_files:
        _check_cancelled(cancel_event)
        schema = pq.read_schema(pq_path)
        missing_cols = [col for col in REQUIRED_EPISODE_COLUMNS if col not in schema.names]
        if missing_cols:
            raise ImportValidationError(
                f"{pq_path.name} missing required columns: {', '.join(missing_cols)}"
            )
        selected = [name for name in schema.names if not name.startswith("stats/")]
        rows.extend(pq.read_table(pq_path, columns=selected).to_pylist())

    if not rows:
        raise ImportValidationError("Dataset contains zero episodes.")

    rows.sort(key=lambda r: int(r["episode_index"]))

    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    video_template = str(info.get("video_path") or DEFAULT_VIDEO_PATH)
    features: dict[str, Any] = info["features"]
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]

    checked_rels: set[str] = set()
    resolved_root = dataset_root.resolve()
    for row in rows:
        data_rel = data_template.format(
            chunk_index=int(row["data/chunk_index"]),
            file_index=int(row["data/file_index"]),
        )
        if data_rel not in checked_rels:
            _check_cancelled(cancel_event)
            data_file = (resolved_root / data_rel).resolve()
            if not data_file.is_relative_to(resolved_root) or not data_file.is_file():
                raise ImportValidationError(f"Referenced data Parquet file missing: {data_rel}")
            checked_rels.add(data_rel)

        for vid_key in video_keys:
            c_key = f"videos/{vid_key}/chunk_index"
            f_key = f"videos/{vid_key}/file_index"
            if c_key not in row or f_key not in row:
                raise ImportValidationError(
                    f"Episode {row['episode_index']} missing video index columns for {vid_key}."
                )
            vid_rel = video_template.format(
                video_key=vid_key,
                chunk_index=int(row[c_key]),
                file_index=int(row[f_key]),
            )
            if vid_rel not in checked_rels:
                _check_cancelled(cancel_event)
                vid_file = (resolved_root / vid_rel).resolve()
                if not vid_file.is_relative_to(resolved_root) or not vid_file.is_file():
                    raise ImportValidationError(f"Referenced video MP4 file missing: {vid_rel}")
                checked_rels.add(vid_rel)

    return rows


def create_import_staging_dir(datasets_dir: Path | None = None) -> tuple[Path, Path]:
    """Create a hidden ``.staging_<uuid>`` directory on the destination filesystem.

    Why same-volume staging: writing directly under ``datasets_dir`` avoids slow cross-disk
    copies from ``/tmp`` and lets final placement use an atomic ``os.replace()`` rename.
    """
    target_datasets_dir = (datasets_dir or get_datasets_dir()).resolve()
    target_datasets_dir.mkdir(parents=True, exist_ok=True)
    staging_dir = target_datasets_dir / f"{STAGING_DIR_PREFIX}{uuid.uuid4().hex}"
    staging_dir.mkdir(parents=True, exist_ok=True)
    return target_datasets_dir, staging_dir


def _resolve_team_storage_dir(target_datasets_dir: Path, team_id: uuid.UUID | None) -> Path:
    """Resolve the per-team storage directory ``data/datasets/<team_id>`` safely."""
    if team_id is None:
        target_datasets_dir.mkdir(parents=True, exist_ok=True)
        return target_datasets_dir
    team_dir = Path(os.path.normpath(target_datasets_dir / str(team_id)))
    if not team_dir.is_relative_to(target_datasets_dir) or team_dir == target_datasets_dir:
        raise ImportValidationError("Invalid target team directory.")
    team_dir.mkdir(parents=True, exist_ok=True)
    if not team_dir.resolve().is_relative_to(target_datasets_dir):
        raise ImportValidationError("Target team directory escapes datasets directory.")
    return team_dir


def _check_destination_available(
    target_datasets_dir: Path,
    final_id: str,
    *,
    team_id: uuid.UUID | None = None,
) -> Path:
    """Resolve and verify ``data/datasets/<team_id>/<dataset_id>`` does not collide."""
    parent_dir = _resolve_team_storage_dir(target_datasets_dir, team_id)
    lexical_dest = Path(os.path.normpath(parent_dir / final_id))
    if not lexical_dest.is_relative_to(parent_dir) or lexical_dest == parent_dir:
        raise ImportValidationError("Invalid target dataset directory.")
    if lexical_dest.exists() or lexical_dest.is_symlink():
        raise DatasetConflictError(
            f"Dataset target '{final_id}' already exists. Please retry the import."
        )
    return lexical_dest


def _rollback_destination(destination: Path) -> None:
    """Remove a newly placed destination directory or symlink if DB registration fails."""
    if destination.is_symlink():
        destination.unlink(missing_ok=True)
    elif destination.exists():
        shutil.rmtree(destination, ignore_errors=True)


def _atomic_promote_from_staging(source_root: Path, destination: Path, final_id: str) -> None:
    """Promote validated staged dataset into ``datasets_dir`` via atomic ``os.replace``."""
    try:
        os.replace(source_root, destination)
    except OSError as exc:
        if destination.exists() or destination.is_symlink():
            raise DatasetConflictError(
                f"Dataset '{final_id}' already exists. Provide a different dataset name."
            ) from exc
        raise ImportValidationError(f"Failed to finalize staged dataset: {exc}") from exc


def prepare_staged_zip_import(
    zip_path: Path,
    staging_dir: Path,
    target_datasets_dir: Path,
    original_filename: str,
    dataset_name: str | None = None,
    cancel_event: threading.Event | None = None,
    *,
    team_id: uuid.UUID | None = None,
    name_exists_checker: Callable[[str], bool] | None = None,
    unlink_source_zip: bool = True,
) -> StagedDatasetImport:
    """Extract a staged ZIP archive, validate its schema, and promote it atomically.

    Why UUID directory IDs under ``data/datasets/<team_id>/<dataset_id>``: isolates
    each team on disk so different teams can import identically named datasets without
    409 cross-team existence leaks or rename breakage.
    """
    try:
        extract_dir = staging_dir / EXTRACT_SUBDIR_NAME
        extract_dir.mkdir(parents=True, exist_ok=True)
        _validate_and_extract_zip(zip_path, extract_dir, cancel_event=cancel_event)
        if unlink_source_zip:
            zip_path.unlink(missing_ok=True)

        _check_cancelled(cancel_event)
        fallback_name = Path(original_filename or "imported_dataset").stem
        source_root, detected_name = _locate_dataset_root(extract_dir, fallback_name)
        final_name = _sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else detected_name
        )
        if name_exists_checker is not None and name_exists_checker(final_name):
            raise DatasetConflictError(
                f"Dataset '{final_name}' already exists in this team. Provide a different dataset name."
            )

        final_id = str(uuid.uuid4())
        destination = _check_destination_available(target_datasets_dir, final_id, team_id=team_id)
        info = _validate_info_json(source_root)
        episode_rows = _validate_episodes_and_media(source_root, info, cancel_event=cancel_event)

        _check_cancelled(cancel_event)
        _atomic_promote_from_staging(source_root, destination, final_id)
        return StagedDatasetImport(
            target_datasets_dir=target_datasets_dir,
            destination=destination,
            dataset_id=final_id,
            dataset_name=final_name,
            info=info,
            episode_rows=episode_rows,
        )
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


def _resolve_effective_team_id(
    session: Session | None,
    team_id: uuid.UUID | None,
) -> uuid.UUID:
    """Return ``team_id`` or fall back to the shared Default team UUID."""
    if team_id is not None:
        return team_id
    if session is not None:
        return ensure_default_team(session).id
    init_db()
    with get_session() as db:
        return ensure_default_team(db).id


def _assert_team_dataset_name_available(
    db: Session,
    team_id: uuid.UUID,
    dataset_name: str,
) -> None:
    """Reject duplicate dataset names within the same team without inspecting other teams."""
    existing = db.scalar(
        select(Dataset.id).where(Dataset.team_id == team_id, Dataset.name == dataset_name)
    )
    if existing is not None:
        raise DatasetConflictError(
            f"Dataset '{dataset_name}' already exists in this team. Provide a different dataset name."
        )


def index_staged_dataset_import(
    staged: StagedDatasetImport,
    session: Session | None = None,
    *,
    team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
) -> ImportDatasetResult:
    """Register an atomically promoted dataset in PostgreSQL without full rescan."""
    resolved_team_id: uuid.UUID | None = team_id
    try:
        if session is not None:
            resolved_team_id = resolved_team_id or ensure_default_team(session).id
            _assert_team_dataset_name_available(session, resolved_team_id, staged.dataset_name)
            _, indexed_episodes = index_single_dataset(
                dataset_root=staged.destination,
                datasets_dir=staged.target_datasets_dir,
                session=session,
                preloaded_info=staged.info,
                preloaded_episode_rows=staged.episode_rows,
                team_id=resolved_team_id,
                created_by=created_by,
                dataset_id=staged.dataset_id,
                dataset_name=staged.dataset_name,
            )
        else:
            init_db()
            with get_session() as db:
                resolved_team_id = resolved_team_id or ensure_default_team(db).id
                _assert_team_dataset_name_available(db, resolved_team_id, staged.dataset_name)
                _, indexed_episodes = index_single_dataset(
                    dataset_root=staged.destination,
                    datasets_dir=staged.target_datasets_dir,
                    session=db,
                    preloaded_info=staged.info,
                    preloaded_episode_rows=staged.episode_rows,
                    team_id=resolved_team_id,
                    created_by=created_by,
                    dataset_id=staged.dataset_id,
                    dataset_name=staged.dataset_name,
                )
    except IntegrityError as exc:
        _rollback_destination(staged.destination)
        raise DatasetConflictError(
            f"Dataset '{staged.dataset_name}' already exists in this team. Provide a different dataset name."
        ) from exc
    except Exception as exc:
        _rollback_destination(staged.destination)
        if isinstance(exc, (ImportValidationError, DatasetConflictError)):
            raise
        raise ImportValidationError(f"Dataset failed database indexing: {exc}") from exc

    return ImportDatasetResult(
        dataset_id=staged.dataset_id,
        dataset_name=staged.dataset_name,
        team_id=str(resolved_team_id) if resolved_team_id else None,
        episodes_indexed=int(staged.info.get("total_episodes", indexed_episodes)),
        total_frames=int(staged.info.get("total_frames", 0)),
        robot_type=str(staged.info["robot_type"]) if staged.info.get("robot_type") else None,
        message=f"Successfully imported '{staged.dataset_name}'.",
    )


def import_dataset_zip(
    zip_path: Path,
    original_filename: str,
    dataset_name: str | None = None,
    datasets_dir: Path | None = None,
    session: Session | None = None,
    *,
    team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
) -> ImportDatasetResult:
    """Validate an on-disk LeRobot v3.0+ ZIP via same-volume staging and index PostgreSQL."""
    effective_team_id = _resolve_effective_team_id(session, team_id)
    target_datasets_dir, staging_dir = create_import_staging_dir(datasets_dir)
    staged = prepare_staged_zip_import(
        zip_path=zip_path,
        staging_dir=staging_dir,
        target_datasets_dir=target_datasets_dir,
        original_filename=original_filename,
        dataset_name=dataset_name,
        team_id=effective_team_id,
        unlink_source_zip=False,
    )
    return index_staged_dataset_import(
        staged, session=session, team_id=effective_team_id, created_by=created_by
    )


def import_dataset_zip_stream(
    file_stream: BinaryIO,
    original_filename: str,
    dataset_name: str | None = None,
    datasets_dir: Path | None = None,
    session: Session | None = None,
    *,
    team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
) -> ImportDatasetResult:
    """Stream a ZIP BinaryIO onto the target volume, unpack, validate, and index."""
    effective_team_id = _resolve_effective_team_id(session, team_id)
    target_datasets_dir, staging_dir = create_import_staging_dir(datasets_dir)
    zip_path = staging_dir / ZIP_UPLOAD_FILENAME
    try:
        with zip_path.open("wb") as dst_file:
            while chunk := file_stream.read(UPLOAD_STREAM_CHUNK_BYTES):
                dst_file.write(chunk)
    except BaseException:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    staged = prepare_staged_zip_import(
        zip_path=zip_path,
        staging_dir=staging_dir,
        target_datasets_dir=target_datasets_dir,
        original_filename=original_filename,
        dataset_name=dataset_name,
        team_id=effective_team_id,
        unlink_source_zip=True,
    )
    return index_staged_dataset_import(
        staged, session=session, team_id=effective_team_id, created_by=created_by
    )


def prepare_local_dataset_import(
    source_path: str,
    mode: LocalImportMode = "link",
    dataset_name: str | None = None,
    datasets_dir: Path | None = None,
    cancel_event: threading.Event | None = None,
    *,
    team_id: uuid.UUID | None = None,
    name_exists_checker: Callable[[str], bool] | None = None,
) -> StagedDatasetImport:
    """Validate an existing local folder and place it under ``data/datasets/<team_id>/<dataset_id>``."""
    _check_cancelled(cancel_event)
    raw_source = source_path.strip()
    if not raw_source:
        raise ImportValidationError("Source path is required.")

    candidate_source = Path(raw_source).expanduser()
    if not candidate_source.exists():
        raise ImportValidationError(f"Source directory does not exist: {raw_source}")
    if not candidate_source.is_dir():
        raise ImportValidationError(f"Source path must be a directory: {raw_source}")

    resolved_source = candidate_source.resolve()
    target_datasets_dir = (datasets_dir or get_datasets_dir()).resolve()
    target_datasets_dir.mkdir(parents=True, exist_ok=True)

    if (
        resolved_source == target_datasets_dir
        or resolved_source.is_relative_to(target_datasets_dir)
        or target_datasets_dir.is_relative_to(resolved_source)
    ):
        raise ImportValidationError(
            "Source directory cannot be inside or an ancestor of the TickLab datasets directory."
        )

    final_name = _sanitize_dataset_name(
        dataset_name if dataset_name and dataset_name.strip() else resolved_source.name
    )
    if name_exists_checker is not None and name_exists_checker(final_name):
        raise DatasetConflictError(
            f"Dataset '{final_name}' already exists in this team. Provide a different dataset name."
        )

    info = _validate_info_json(resolved_source)
    episode_rows = _validate_episodes_and_media(
        resolved_source, info, cancel_event=cancel_event
    )

    final_id = str(uuid.uuid4())
    destination = _check_destination_available(target_datasets_dir, final_id, team_id=team_id)

    _check_cancelled(cancel_event)
    if mode == "link":
        try:
            os.symlink(resolved_source, destination, target_is_directory=True)
        except OSError as exc:
            if destination.exists() or destination.is_symlink():
                raise DatasetConflictError(
                    f"Dataset target '{final_id}' already exists. Please retry the import."
                ) from exc
            raise ImportValidationError(f"Failed to create symlink: {exc}") from exc
    else:
        _, staging_dir = create_import_staging_dir(target_datasets_dir)
        try:
            staged_copy = staging_dir / COPY_SUBDIR_NAME

            def _cancellable_copy2(src: str, dst: str) -> str:
                _check_cancelled(cancel_event)
                return shutil.copy2(src, dst)

            shutil.copytree(
                resolved_source,
                staged_copy,
                symlinks=False,
                copy_function=_cancellable_copy2,
            )
            _check_cancelled(cancel_event)
            _atomic_promote_from_staging(staged_copy, destination, final_id)
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)

    return StagedDatasetImport(
        target_datasets_dir=target_datasets_dir,
        destination=destination,
        dataset_id=final_id,
        dataset_name=final_name,
        info=info,
        episode_rows=episode_rows,
    )


def import_local_dataset(
    source_path: str,
    mode: LocalImportMode = "link",
    dataset_name: str | None = None,
    datasets_dir: Path | None = None,
    session: Session | None = None,
    *,
    team_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
) -> ImportDatasetResult:
    """Import an existing local LeRobot v3.0+ folder via symlink (``link``) or copy (``copy``)."""
    effective_team_id = _resolve_effective_team_id(session, team_id)
    staged = prepare_local_dataset_import(
        source_path=source_path,
        mode=mode,
        dataset_name=dataset_name,
        datasets_dir=datasets_dir,
        team_id=effective_team_id,
    )
    return index_staged_dataset_import(
        staged, session=session, team_id=effective_team_id, created_by=created_by
    )
