"""ZIP dataset importer with security checks and LeRobot v3.0+ validation."""

from __future__ import annotations

import json
import re
import shutil
import stat
import tempfile
import zipfile
from pathlib import Path
from typing import Any

import pyarrow.parquet as pq

from .database import get_datasets_dir, get_db_path
from .models import ImportDatasetResult
from .scanner import (
    DEFAULT_DATA_PATH,
    DEFAULT_VIDEO_PATH,
    EPISODES_REL_DIR,
    INFO_REL_PATH,
    scan_datasets,
)

SUPPORTED_VERSION_PREFIX = "v3"
MACOS_METADATA_DIR = "__MACOSX"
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
    """Raised when an uploaded archive is malformed or violates LeRobot v3.0+ schema."""


class DatasetConflictError(ValueError):
    """Raised when importing a dataset whose target directory ID already exists."""


def _is_symlink_member(member: zipfile.ZipInfo) -> bool:
    """Detect POSIX symlink entries inside a ZIP archive via external_attr."""
    mode = (member.external_attr >> 16) & 0o170000
    return mode == ZIP_SYMLINK_MODE


def _validate_and_extract_zip(zip_path: Path, extract_dir: Path) -> None:
    """Safely extract a ZIP archive while blocking Zip Slip traversal and symlinks.

    Validates every archive member path before writing any bytes to disk so crafted
    ``../`` entries or absolute paths cannot escape ``extract_dir``.
    """
    if not zipfile.is_zipfile(zip_path):
        raise ImportValidationError("Uploaded file is not a valid ZIP archive.")

    resolved_root = extract_dir.resolve()
    with zipfile.ZipFile(zip_path, "r") as zf:
        members = zf.infolist()
        if not members:
            raise ImportValidationError("ZIP archive is empty.")

        for member in members:
            if _is_symlink_member(member):
                raise ImportValidationError(f"Symlink entries are not permitted: {member.filename}")
            member_path = Path(member.filename)
            if member_path.is_absolute() or ".." in member_path.parts:
                raise ImportValidationError(f"Unsafe archive entry path: {member.filename}")
            target_path = (resolved_root / member_path).resolve()
            if not target_path.is_relative_to(resolved_root):
                raise ImportValidationError(f"Archive path escapes staging directory: {member.filename}")

        zf.extractall(resolved_root)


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
    return cleaned


def _validate_info_json(dataset_root: Path) -> dict[str, Any]:
    """Parse and validate ``meta/info.json`` for LeRobot v3.0+ compatibility."""
    info_path = dataset_root / INFO_REL_PATH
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


def _validate_episodes_and_media(dataset_root: Path, info: dict[str, Any]) -> None:
    """Verify ``meta/episodes/*/*.parquet`` schema and referenced data/video files exist."""
    episodes_dir = dataset_root / EPISODES_REL_DIR
    ep_files = sorted(episodes_dir.glob("*/*.parquet"))
    if not ep_files:
        raise ImportValidationError("Missing episode metadata files under meta/episodes/*/*.parquet.")

    rows: list[dict[str, Any]] = []
    for pq_path in ep_files:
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

    data_template = str(info.get("data_path") or DEFAULT_DATA_PATH)
    video_template = str(info.get("video_path") or DEFAULT_VIDEO_PATH)
    features: dict[str, Any] = info["features"]
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]

    checked_paths: set[Path] = set()
    resolved_root = dataset_root.resolve()
    for row in rows:
        data_rel = data_template.format(
            chunk_index=int(row["data/chunk_index"]),
            file_index=int(row["data/file_index"]),
        )
        data_file = (resolved_root / data_rel).resolve()
        if data_file not in checked_paths:
            if not data_file.is_relative_to(resolved_root) or not data_file.is_file():
                raise ImportValidationError(f"Referenced data Parquet file missing: {data_rel}")
            checked_paths.add(data_file)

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
            vid_file = (resolved_root / vid_rel).resolve()
            if vid_file not in checked_paths:
                if not vid_file.is_relative_to(resolved_root) or not vid_file.is_file():
                    raise ImportValidationError(f"Referenced video MP4 file missing: {vid_rel}")
                checked_paths.add(vid_file)


def import_dataset_zip(
    zip_path: Path,
    original_filename: str,
    dataset_name: str | None = None,
    datasets_dir: Path | None = None,
    db_path: Path | None = None,
) -> ImportDatasetResult:
    """Validate an uploaded LeRobot v3.0+ ZIP, place it in datasets_dir, and index SQLite."""
    target_datasets_dir = (datasets_dir or get_datasets_dir()).resolve()
    target_db_path = (db_path or get_db_path()).resolve()
    target_datasets_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="ticklab_import_") as tmp_str:
        staging_dir = Path(tmp_str) / "extracted"
        staging_dir.mkdir(parents=True, exist_ok=True)
        _validate_and_extract_zip(zip_path, staging_dir)

        fallback_id = Path(original_filename or "imported_dataset").stem
        source_root, detected_name = _locate_dataset_root(staging_dir, fallback_id)
        final_id = _sanitize_dataset_name(dataset_name if dataset_name and dataset_name.strip() else detected_name)

        destination = (target_datasets_dir / final_id).resolve()
        if not destination.is_relative_to(target_datasets_dir):
            raise ImportValidationError("Invalid target dataset directory.")
        if destination.exists():
            raise DatasetConflictError(
                f"Dataset '{final_id}' already exists. Provide a different dataset name."
            )

        info = _validate_info_json(source_root)
        _validate_episodes_and_media(source_root, info)

        shutil.move(str(source_root), str(destination))

    scan_result = scan_datasets(target_datasets_dir, target_db_path)
    if final_id not in scan_result.dataset_ids:
        err_detail = "; ".join(scan_result.errors) or "Dataset failed SQLite indexing."
        raise ImportValidationError(err_detail)

    return ImportDatasetResult(
        dataset_id=final_id,
        episodes_indexed=int(info.get("total_episodes", 0)),
        total_frames=int(info.get("total_frames", 0)),
        robot_type=str(info["robot_type"]) if info.get("robot_type") else None,
        message=f"Successfully imported '{final_id}'.",
    )
