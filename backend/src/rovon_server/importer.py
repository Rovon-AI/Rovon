"""Streaming same-volume ZIP & local directory dataset importer with LeRobot v3.0+ validation."""

from __future__ import annotations

import logging
import os
import shutil
import threading
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .database import Dataset, get_datasets_dir, get_session, init_db
from .hdf5_importer import (
    Hdf5ImportOptions,
    convert_hdf5_to_v3,
    discover_hdf5_episode_files,
    is_hdf5_dataset_dir,
)
from .import_validation import (
    COPY_SUBDIR_NAME,
    DATASET_NAME_PATTERN,
    EXTRACT_CHUNK_BYTES,
    EXTRACT_SUBDIR_NAME,
    IGNORED_IMPORT_NAMES,
    MACOS_METADATA_DIR,
    REQUIRED_EPISODE_COLUMNS,
    REQUIRED_INFO_KEYS,
    STAGING_DIR_PREFIX,
    SUPPORTED_VERSION_PREFIX,
    UPLOAD_STREAM_CHUNK_BYTES,
    ZIP_SYMLINK_MODE,
    ZIP_UPLOAD_FILENAME,
    DatasetConflictError,
    ImportCancelledError,
    ImportValidationError,
    atomic_promote_from_staging,
    check_cancelled,
    check_destination_available,
    create_import_staging_dir,
    is_v21_version,
    locate_dataset_root,
    rollback_destination,
    sanitize_dataset_name,
    validate_and_extract_zip,
    validate_episodes_and_media,
    validate_info_json,
)
from .lerobot_v21_converter import convert_v21_to_v3
from .models import ImportDatasetResult, LocalImportMode
from .scanner import index_single_dataset
from .scanner_metadata import load_task_lookup
from .storage_backend import StorageKeyError, get_storage_backend
from .teams import ensure_default_team

logger = logging.getLogger(__name__)
CONVERTED_SUBDIR_NAME = "converted_v3"


@dataclass(frozen=True)
class StagedDatasetImport:
    """Validated dataset placed atomically at ``destination`` and ready for PostgreSQL upsert."""

    target_datasets_dir: Path
    destination: Path
    dataset_id: str
    dataset_name: str
    info: dict[str, Any]
    episode_rows: list[dict[str, Any]]
    hf_repo_id: str | None = None
    hf_revision: str | None = None
    storage_bytes: int | None = None
    storage_key: str | None = None
    preloaded_task_lookup: dict[int, str] | None = None
    preloaded_subtasks_by_episode: dict[int, list[dict[str, Any]]] | None = None


def extract_zip_to_staging_and_detect_hdf5(
    zip_path: Path,
    staging_dir: Path,
    original_filename: str,
    *,
    cancel_event: threading.Event | None = None,
    unlink_source_zip: bool = True,
) -> tuple[Path, str, bool]:
    """Extract a ZIP into ``staging_dir`` and report whether it contains an ALOHA HDF5 dataset."""
    extract_dir = staging_dir / EXTRACT_SUBDIR_NAME
    extract_dir.mkdir(parents=True, exist_ok=True)
    validate_and_extract_zip(zip_path, extract_dir, cancel_event=cancel_event)
    if unlink_source_zip:
        zip_path.unlink(missing_ok=True)
    check_cancelled(cancel_event)
    fallback_name = Path(original_filename or "imported_dataset").stem
    if is_hdf5_dataset_dir(extract_dir):
        subdirs = [
            p
            for p in extract_dir.iterdir()
            if p.is_dir() and p.name not in IGNORED_IMPORT_NAMES and not p.name.startswith(".")
        ]
        detected_name = subdirs[0].name if len(subdirs) == 1 else fallback_name
        return extract_dir, detected_name, True
    return extract_dir, fallback_name, False


def promote_extracted_lerobot_dataset(
    *,
    extract_dir: Path,
    staging_dir: Path,
    target_datasets_dir: Path,
    fallback_name: str,
    dataset_name: str | None = None,
    cancel_event: threading.Event | None = None,
    team_id: uuid.UUID | None = None,
    name_exists_checker: Callable[[str], bool] | None = None,
) -> StagedDatasetImport:
    """Validate and promote an already-extracted LeRobot v2.1/v3.0+ staging directory."""
    try:
        source_root, detected_name = locate_dataset_root(extract_dir, fallback_name)
        final_name = sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else detected_name
        )
        if name_exists_checker is not None and name_exists_checker(final_name):
            raise DatasetConflictError(
                f"Dataset '{final_name}' already exists in this team. Provide a different dataset name."
            )

        final_id = str(uuid.uuid4())
        destination = check_destination_available(target_datasets_dir, final_id, team_id=team_id)
        info = validate_info_json(source_root)
        if is_v21_version(str(info.get("codebase_version", ""))):
            converted_root = staging_dir / CONVERTED_SUBDIR_NAME
            info, episode_rows = convert_v21_to_v3(
                source_root,
                converted_root,
                info,
                move_files=True,
                cancel_event=cancel_event,
            )
            promote_root = converted_root
        else:
            episode_rows = validate_episodes_and_media(source_root, info, cancel_event=cancel_event)
            promote_root = source_root

        check_cancelled(cancel_event)
        storage_backend = get_storage_backend()
        storage_bytes: int | None = None
        storage_key: str | None = None
        task_lookup: dict[int, str] | None = None
        if storage_backend.backend_name == "s3":
            task_lookup = load_task_lookup(promote_root)
            storage_key = f"{team_id}/{final_id}" if team_id else final_id
            storage_bytes = storage_backend.upload_directory(promote_root, storage_key)
        else:
            atomic_promote_from_staging(promote_root, destination, final_id)
        return StagedDatasetImport(
            target_datasets_dir=target_datasets_dir,
            destination=destination,
            dataset_id=final_id,
            dataset_name=final_name,
            info=info,
            episode_rows=episode_rows,
            storage_bytes=storage_bytes,
            storage_key=storage_key,
            preloaded_task_lookup=task_lookup,
        )
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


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
    """Extract a staged ZIP archive, validate its schema, and promote it atomically."""
    try:
        extract_dir, fallback_name, is_hdf5 = extract_zip_to_staging_and_detect_hdf5(
            zip_path,
            staging_dir,
            original_filename,
            cancel_event=cancel_event,
            unlink_source_zip=unlink_source_zip,
        )
        if not is_hdf5:
            return promote_extracted_lerobot_dataset(
                extract_dir=extract_dir,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                fallback_name=fallback_name,
                dataset_name=dataset_name,
                cancel_event=cancel_event,
                team_id=team_id,
                name_exists_checker=name_exists_checker,
            )

        final_name = sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else fallback_name
        )
        if name_exists_checker is not None and name_exists_checker(final_name):
            raise DatasetConflictError(
                f"Dataset '{final_name}' already exists in this team. Provide a different dataset name."
            )
        final_id = str(uuid.uuid4())
        destination = check_destination_available(target_datasets_dir, final_id, team_id=team_id)
        episode_files = discover_hdf5_episode_files(extract_dir)
        converted_root = staging_dir / CONVERTED_SUBDIR_NAME
        info, episode_rows, subtasks_by_ep = convert_hdf5_to_v3(
            episode_files,
            converted_root,
            Hdf5ImportOptions(),
            cancel_event=cancel_event,
        )
        promote_root = converted_root

        check_cancelled(cancel_event)
        storage_backend = get_storage_backend()
        storage_bytes: int | None = None
        storage_key: str | None = None
        task_lookup: dict[int, str] | None = None
        if storage_backend.backend_name == "s3":
            # Load tasks lookup before uploading so a corrupt tasks.parquet fails before any S3 write.
            task_lookup = load_task_lookup(promote_root)
            storage_key = f"{team_id}/{final_id}" if team_id else final_id
            storage_bytes = storage_backend.upload_directory(promote_root, storage_key)
        else:
            atomic_promote_from_staging(promote_root, destination, final_id)
        return StagedDatasetImport(
            target_datasets_dir=target_datasets_dir,
            destination=destination,
            dataset_id=final_id,
            dataset_name=final_name,
            info=info,
            episode_rows=episode_rows,
            storage_bytes=storage_bytes,
            storage_key=storage_key,
            preloaded_task_lookup=task_lookup,
            preloaded_subtasks_by_episode=subtasks_by_ep,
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

    def _rollback_staged() -> None:
        if staged.storage_key:
            backend = get_storage_backend()
            if backend.backend_name == "s3":
                try:
                    backend.delete_prefix(staged.storage_key)
                except (StorageKeyError, Exception):
                    logger.warning(
                        "Failed to roll back uploaded S3 prefix '%s' after indexing failure.",
                        staged.storage_key,
                        exc_info=True,
                    )
                return
        rollback_destination(staged.destination)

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
                preloaded_task_lookup=staged.preloaded_task_lookup,
                preloaded_subtasks_by_episode=staged.preloaded_subtasks_by_episode,
                team_id=resolved_team_id,
                created_by=created_by,
                dataset_id=staged.dataset_id,
                dataset_name=staged.dataset_name,
                hf_repo_id=staged.hf_repo_id,
                hf_revision=staged.hf_revision,
                storage_bytes=staged.storage_bytes,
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
                    preloaded_task_lookup=staged.preloaded_task_lookup,
                    preloaded_subtasks_by_episode=staged.preloaded_subtasks_by_episode,
                    team_id=resolved_team_id,
                    created_by=created_by,
                    dataset_id=staged.dataset_id,
                    dataset_name=staged.dataset_name,
                    hf_repo_id=staged.hf_repo_id,
                    hf_revision=staged.hf_revision,
                    storage_bytes=staged.storage_bytes,
                )
    except IntegrityError as exc:
        _rollback_staged()
        raise DatasetConflictError(
            f"Dataset '{staged.dataset_name}' already exists in this team. Provide a different dataset name."
        ) from exc
    except Exception as exc:
        _rollback_staged()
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


def get_allowed_local_import_roots() -> list[Path] | None:
    """Parse ``ROVON_LOCAL_IMPORT_ALLOWED_ROOTS`` (``os.pathsep`` or comma-separated)."""
    raw = os.getenv("ROVON_LOCAL_IMPORT_ALLOWED_ROOTS", "").strip()
    if not raw:
        return None
    parts: list[str] = []
    for chunk in raw.split(os.pathsep):
        parts.extend(chunk.split(","))
    roots: list[Path] = []
    for token in parts:
        cleaned = token.strip()
        if cleaned:
            roots.append(Path(cleaned).expanduser().resolve())
    return roots or None


def _validate_no_escaping_symlinks(root_dir: Path) -> None:
    """Reject symlinks inside ``root_dir`` that escape ``root_dir``, loop, or are dangling."""
    resolved_root = root_dir.resolve()
    stack: list[Path] = [resolved_root]
    while stack:
        current = stack.pop()
        with os.scandir(current) as it:
            for entry in it:
                if entry.name in IGNORED_IMPORT_NAMES:
                    continue
                entry_path = Path(entry.path)
                if entry.is_symlink():
                    try:
                        target = entry_path.resolve(strict=True)
                    except (OSError, RuntimeError) as exc:
                        raise ImportValidationError(
                            f"Source directory contains a broken or circular symlink: {entry.name}"
                        ) from exc
                    if not target.is_relative_to(resolved_root):
                        raise ImportValidationError(
                            f"Source directory contains a symlink escaping the dataset root: {entry.name}"
                        )
                    continue
                if entry.is_dir(follow_symlinks=False):
                    stack.append(entry_path)


def resolve_and_validate_local_import_source(
    source_path: str,
    *,
    datasets_dir: Path | None = None,
    allow_file: bool = False,
) -> tuple[Path, Path]:
    """Validate local import source against allowed roots, existence, and Rovon-managed dirs."""
    raw_source = source_path.strip()
    if not raw_source:
        raise ImportValidationError("Source path is required.")

    storage_backend = get_storage_backend()
    allowed_roots = get_allowed_local_import_roots()
    if storage_backend.backend_name == "s3" and not allowed_roots:
        raise ImportValidationError(
            "Local folder import is disabled in S3 mode unless ROVON_LOCAL_IMPORT_ALLOWED_ROOTS is configured."
        )

    candidate_source = Path(raw_source).expanduser()
    resolved_source = candidate_source.resolve(strict=False)
    if allowed_roots is not None:
        if not any(
            resolved_source != root and resolved_source.is_relative_to(root)
            for root in allowed_roots
        ):
            # Return a uniform error before checking existence to prevent path enumeration.
            raise ImportValidationError(
                "Source path is outside the allowed local import directories."
            )

    if not candidate_source.exists():
        raise ImportValidationError(f"Source directory does not exist: {raw_source}")
    if allow_file:
        if not (candidate_source.is_dir() or candidate_source.is_file()):
            raise ImportValidationError(f"Source path must be a directory or file: {raw_source}")
    elif not candidate_source.is_dir():
        raise ImportValidationError(f"Source path must be a directory: {raw_source}")

    resolved_source = candidate_source.resolve()
    if allowed_roots is not None and not any(
        resolved_source != root and resolved_source.is_relative_to(root)
        for root in allowed_roots
    ):
        raise ImportValidationError(
            "Source path is outside the allowed local import directories."
        )

    target_datasets_dir = (datasets_dir or get_datasets_dir()).resolve()
    target_datasets_dir.mkdir(parents=True, exist_ok=True)

    if (
        resolved_source == target_datasets_dir
        or target_datasets_dir.is_relative_to(resolved_source)
    ):
        raise ImportValidationError(
            "Source directory cannot be the Rovon datasets directory or an ancestor of it."
        )
    if resolved_source.is_relative_to(target_datasets_dir):
        rel_parts = resolved_source.relative_to(target_datasets_dir).parts
        if any(part.startswith(".") for part in rel_parts):
            raise ImportValidationError(
                "Source directory cannot be inside a hidden or staging directory under the Rovon datasets directory."
            )
        try:
            uuid.UUID(rel_parts[0])
            is_team_managed_dir = True
        except (ValueError, IndexError):
            is_team_managed_dir = False
        if is_team_managed_dir:
            raise ImportValidationError(
                "Source directory cannot be inside a team-managed Rovon datasets directory."
            )

    if resolved_source.is_dir():
        _validate_no_escaping_symlinks(resolved_source)
    return resolved_source, target_datasets_dir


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
    check_cancelled(cancel_event)
    storage_backend = get_storage_backend()
    if mode == "link" and not storage_backend.supports_local_link:
        raise ImportValidationError(
            "Local 'link' mode is not supported when ROVON_STORAGE_BACKEND=s3; use 'copy' mode instead."
        )
    resolved_source, target_datasets_dir = resolve_and_validate_local_import_source(
        source_path,
        datasets_dir=datasets_dir,
        allow_file=False,
    )

    final_name = sanitize_dataset_name(
        dataset_name if dataset_name and dataset_name.strip() else resolved_source.name
    )
    if name_exists_checker is not None and name_exists_checker(final_name):
        raise DatasetConflictError(
            f"Dataset '{final_name}' already exists in this team. Provide a different dataset name."
        )

    info = validate_info_json(resolved_source)
    is_v21 = is_v21_version(str(info.get("codebase_version", "")))
    if is_v21 and mode == "link":
        raise ImportValidationError(
            "LeRobot v2.1 datasets cannot be imported in 'link' mode because they must be "
            "converted to v3.0. Please use 'copy' mode."
        )

    episode_rows: list[dict[str, Any]] | None = None
    if not is_v21:
        episode_rows = validate_episodes_and_media(
            resolved_source, info, cancel_event=cancel_event
        )

    final_id = str(uuid.uuid4())
    destination = check_destination_available(target_datasets_dir, final_id, team_id=team_id)

    check_cancelled(cancel_event)
    storage_bytes: int | None = None
    storage_key: str | None = None
    task_lookup: dict[int, str] | None = None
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
            if is_v21:
                info, episode_rows = convert_v21_to_v3(
                    resolved_source,
                    staged_copy,
                    info,
                    move_files=False,
                    cancel_event=cancel_event,
                )
            else:
                _validate_no_escaping_symlinks(resolved_source)

                def _ignore_meta(_directory: str, names: list[str]) -> set[str]:
                    return {name for name in names if name in IGNORED_IMPORT_NAMES}

                def _cancellable_copy2(src: str, dst: str) -> str:
                    check_cancelled(cancel_event)
                    return shutil.copy2(src, dst)

                shutil.copytree(
                    resolved_source,
                    staged_copy,
                    symlinks=True,
                    ignore=_ignore_meta,
                    copy_function=_cancellable_copy2,
                )
            check_cancelled(cancel_event)
            if storage_backend.backend_name == "s3":
                task_lookup = load_task_lookup(staged_copy)
                storage_key = f"{team_id}/{final_id}" if team_id else final_id
                storage_bytes = storage_backend.upload_directory(staged_copy, storage_key)
            else:
                atomic_promote_from_staging(staged_copy, destination, final_id)
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)

    return StagedDatasetImport(
        target_datasets_dir=target_datasets_dir,
        destination=destination,
        dataset_id=final_id,
        dataset_name=final_name,
        info=info,
        episode_rows=episode_rows or [],
        storage_bytes=storage_bytes,
        storage_key=storage_key,
        preloaded_task_lookup=task_lookup,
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


__all__ = [
    "COPY_SUBDIR_NAME",
    "DATASET_NAME_PATTERN",
    "EXTRACT_CHUNK_BYTES",
    "EXTRACT_SUBDIR_NAME",
    "MACOS_METADATA_DIR",
    "REQUIRED_EPISODE_COLUMNS",
    "REQUIRED_INFO_KEYS",
    "STAGING_DIR_PREFIX",
    "SUPPORTED_VERSION_PREFIX",
    "UPLOAD_STREAM_CHUNK_BYTES",
    "ZIP_SYMLINK_MODE",
    "ZIP_UPLOAD_FILENAME",
    "DatasetConflictError",
    "ImportCancelledError",
    "ImportValidationError",
    "StagedDatasetImport",
    "create_import_staging_dir",
    "extract_zip_to_staging_and_detect_hdf5",
    "import_dataset_zip",
    "import_dataset_zip_stream",
    "import_local_dataset",
    "index_staged_dataset_import",
    "prepare_local_dataset_import",
    "prepare_staged_zip_import",
    "promote_extracted_lerobot_dataset",
    "resolve_and_validate_local_import_source",
]
