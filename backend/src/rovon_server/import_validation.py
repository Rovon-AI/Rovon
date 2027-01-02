"""ZIP/path security checks, LeRobot v3.0+ schema validation, and same-volume staging helpers."""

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
from pathlib import Path
from typing import Any

import pyarrow.parquet as pq

from .database import get_datasets_dir
from .scanner import DEFAULT_DATA_PATH, DEFAULT_VIDEO_PATH, EPISODES_REL_DIR, INFO_REL_PATH

SUPPORTED_VERSION_PREFIX = "v3"
SUPPORTED_V21_VERSION = "v2.1"
MACOS_METADATA_DIR = "__MACOSX"
IGNORED_IMPORT_NAMES = frozenset({".git", MACOS_METADATA_DIR, ".DS_Store"})
STAGING_DIR_PREFIX = ".staging_"
UPLOAD_STREAM_CHUNK_BYTES = 1_048_576  # 1 MiB streaming buffer onto destination volume
EXTRACT_CHUNK_BYTES = 1_048_576  # 1 MiB chunked ZIP member write so cancellation aborts quickly
ZIP_UPLOAD_FILENAME = "upload.zip"
EXTRACT_SUBDIR_NAME = "extracted"
COPY_SUBDIR_NAME = "copied"
ZIP_SYMLINK_MODE = stat.S_IFLNK
MAX_ZIP_MEMBERS = 50_000
MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB per extracted file
MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024 * 1024  # 50 GiB total extracted archive size
_TEMPLATE_PLACEHOLDER_PATTERN = re.compile(r"\{([^{}]*)\}")
_ALLOWED_TEMPLATE_FIELDS = frozenset({"chunk_index", "file_index", "video_key"})
_ALLOWED_INT_FORMAT_SPEC = re.compile(r"^0?[1-9]?\d?d$")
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


def check_cancelled(cancel_event: threading.Event | None) -> None:
    """Abort long-running filesystem/validation work cooperatively when cancelled."""
    if cancel_event is not None and cancel_event.is_set():
        raise ImportCancelledError("Dataset import cancelled by client.")


def _is_symlink_member(member: zipfile.ZipInfo) -> bool:
    """Detect POSIX symlink entries inside a ZIP archive via external_attr."""
    mode = (member.external_attr >> 16) & 0o170000
    return mode == ZIP_SYMLINK_MODE


def validate_and_extract_zip(
    zip_path: Path,
    extract_dir: Path,
    cancel_event: threading.Event | None = None,
) -> None:
    """Safely extract a ZIP archive with Zip Slip blocking and chunk-level cancellation."""
    check_cancelled(cancel_event)
    if not zipfile.is_zipfile(zip_path):
        raise ImportValidationError("Uploaded file is not a valid ZIP archive.")

    resolved_root = extract_dir.resolve()
    try:
        with zipfile.ZipFile(zip_path, "r") as zf:
            members = zf.infolist()
            if not members:
                raise ImportValidationError("ZIP archive is empty.")
            if len(members) > MAX_ZIP_MEMBERS:
                raise ImportValidationError(
                    f"ZIP archive contains too many entries (max {MAX_ZIP_MEMBERS})."
                )

            declared_total = 0
            for member in members:
                if _is_symlink_member(member):
                    raise ImportValidationError(
                        f"Symlink entries are not permitted: {member.filename}"
                    )
                if member.file_size > MAX_ZIP_ENTRY_BYTES:
                    raise ImportValidationError(
                        f"Archive entry exceeds maximum size limit: {member.filename}"
                    )
                declared_total += max(0, member.file_size)
                if declared_total > MAX_ZIP_TOTAL_BYTES:
                    raise ImportValidationError(
                        "ZIP archive exceeds maximum uncompressed total size limit."
                    )
                member_path = Path(member.filename)
                if member_path.is_absolute() or ".." in member_path.parts:
                    raise ImportValidationError(f"Unsafe archive entry path: {member.filename}")
                target_path = (resolved_root / member_path).resolve()
                if not target_path.is_relative_to(resolved_root):
                    raise ImportValidationError(
                        f"Archive path escapes staging directory: {member.filename}"
                    )

            total_written = 0
            for member in members:
                check_cancelled(cancel_event)
                member_path = Path(member.filename)
                if not member_path.parts or member_path.parts[0] == MACOS_METADATA_DIR:
                    continue

                target_path = resolved_root / member_path
                if member.is_dir():
                    target_path.mkdir(parents=True, exist_ok=True)
                    continue

                target_path.parent.mkdir(parents=True, exist_ok=True)
                entry_written = 0
                with zf.open(member, "r") as src_fp, target_path.open("wb") as dst_fp:
                    while chunk := src_fp.read(EXTRACT_CHUNK_BYTES):
                        check_cancelled(cancel_event)
                        entry_written += len(chunk)
                        total_written += len(chunk)
                        if entry_written > MAX_ZIP_ENTRY_BYTES:
                            raise ImportValidationError(
                                f"Archive entry exceeds maximum size limit: {member.filename}"
                            )
                        if total_written > MAX_ZIP_TOTAL_BYTES:
                            raise ImportValidationError(
                                "ZIP archive exceeds maximum uncompressed total size limit."
                            )
                        dst_fp.write(chunk)
    except (zipfile.BadZipFile, EOFError, zlib.error) as exc:
        raise ImportValidationError(f"Corrupted or incomplete ZIP archive: {exc}") from exc


def locate_dataset_root(extract_dir: Path, fallback_name: str) -> tuple[Path, str]:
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


def sanitize_dataset_name(raw_name: str) -> str:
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


def is_v3_version(version: str) -> bool:
    """Return True if ``codebase_version`` belongs to LeRobot v3.x+."""
    cleaned = version.strip()
    return cleaned.startswith(SUPPORTED_VERSION_PREFIX)


def is_v21_version(version: str) -> bool:
    """Return True if ``codebase_version`` is LeRobot v2.1."""
    cleaned = version.strip()
    return cleaned == SUPPORTED_V21_VERSION or cleaned.startswith(f"{SUPPORTED_V21_VERSION}.")


def is_supported_codebase_version(version: str) -> bool:
    """Return True for supported LeRobot codebase versions (v2.1 and v3.0+)."""
    return is_v3_version(version) or is_v21_version(version)


def validate_info_json(dataset_root: Path) -> dict[str, Any]:
    """Parse and validate ``meta/info.json`` for LeRobot v2.1 or v3.0+ compatibility."""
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

    version = str(info.get("codebase_version", "")).strip()
    if not is_supported_codebase_version(version):
        raise ImportValidationError(
            f"Unsupported codebase_version '{version}'; expected LeRobot v2.1 or v3.0+."
        )

    fps = info.get("fps")
    if not isinstance(fps, (int, float)) or fps <= 0:
        raise ImportValidationError(f"meta/info.json has invalid fps: {fps!r}")

    features = info.get("features")
    if not isinstance(features, dict) or not features:
        raise ImportValidationError("meta/info.json 'features' must be a non-empty object.")

    if is_v21_version(version):
        has_video = any(
            isinstance(ft, dict) and ft.get("dtype") == "video" for ft in features.values()
        )
        has_image = any(
            isinstance(ft, dict) and ft.get("dtype") == "image" for ft in features.values()
        )
        if has_image and not has_video:
            raise ImportValidationError(
                "Embedded image-only LeRobot v2.1 datasets (dtype='image' without MP4 videos) "
                "are not supported. Only video-based datasets (dtype='video') are supported."
            )
    return info


def _validate_path_template(template: str, *, allow_video_key: bool) -> str:
    """Validate untrusted ``meta/info.json`` path templates before ``str.format()``."""
    stripped = template.replace("{{", "").replace("}}", "")
    if "{" in stripped:
        for match in _TEMPLATE_PLACEHOLDER_PATTERN.finditer(stripped):
            token = match.group(1)
            field_name, sep, fmt_spec = token.partition(":")
            if field_name not in _ALLOWED_TEMPLATE_FIELDS:
                raise ImportValidationError(f"Unsupported placeholder in path template: {template}")
            if field_name == "video_key" and not allow_video_key:
                raise ImportValidationError(f"Unexpected video_key placeholder in data_path: {template}")
            if sep:
                if field_name == "video_key" or not _ALLOWED_INT_FORMAT_SPEC.fullmatch(fmt_spec):
                    raise ImportValidationError(f"Unsafe format specifier in path template: {template}")
    if ".." in Path(template).parts or Path(template).is_absolute():
        raise ImportValidationError(f"Unsafe path template: {template}")
    return template


def _safe_format_template(template: str, **kwargs: Any) -> str:
    try:
        return template.format(**kwargs)
    except (KeyError, ValueError, IndexError) as exc:
        raise ImportValidationError(f"Invalid path template '{template}': {exc}") from exc


def validate_episodes_and_media(
    dataset_root: Path,
    info: dict[str, Any],
    cancel_event: threading.Event | None = None,
) -> list[dict[str, Any]]:
    """Verify ``meta/episodes/*/*.parquet`` schema, referenced shards, and return parsed rows."""
    episodes_dir = dataset_root / EPISODES_REL_DIR
    ep_files = sorted(episodes_dir.glob("*/*.parquet"))
    if not ep_files:
        raise ImportValidationError("Missing episode metadata files under meta/episodes/*/*.parquet.")

    rows: list[dict[str, Any]] = []
    for pq_path in ep_files:
        check_cancelled(cancel_event)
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

    data_template = _validate_path_template(
        str(info.get("data_path") or DEFAULT_DATA_PATH), allow_video_key=False
    )
    video_template = _validate_path_template(
        str(info.get("video_path") or DEFAULT_VIDEO_PATH), allow_video_key=True
    )
    features: dict[str, Any] = info["features"]
    video_keys = [
        k for k, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]

    checked_rels: set[str] = set()
    resolved_root = dataset_root.resolve()
    for row in rows:
        data_rel = _safe_format_template(
            data_template,
            chunk_index=int(row["data/chunk_index"]),
            file_index=int(row["data/file_index"]),
        )
        if data_rel not in checked_rels:
            check_cancelled(cancel_event)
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
            vid_rel = _safe_format_template(
                video_template,
                video_key=vid_key,
                chunk_index=int(row[c_key]),
                file_index=int(row[f_key]),
            )
            if vid_rel not in checked_rels:
                check_cancelled(cancel_event)
                vid_file = (resolved_root / vid_rel).resolve()
                if not vid_file.is_relative_to(resolved_root) or not vid_file.is_file():
                    raise ImportValidationError(f"Referenced video MP4 file missing: {vid_rel}")
                checked_rels.add(vid_rel)

    return rows


def create_import_staging_dir(datasets_dir: Path | None = None) -> tuple[Path, Path]:
    """Create a hidden ``.staging_<uuid>`` directory on the destination filesystem."""
    target_datasets_dir = (datasets_dir or get_datasets_dir()).resolve()
    target_datasets_dir.mkdir(parents=True, exist_ok=True)
    staging_dir = target_datasets_dir / f"{STAGING_DIR_PREFIX}{uuid.uuid4().hex}"
    staging_dir.mkdir(parents=True, exist_ok=True)
    return target_datasets_dir, staging_dir


def resolve_team_storage_dir(target_datasets_dir: Path, team_id: uuid.UUID | None) -> Path:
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


def check_destination_available(
    target_datasets_dir: Path,
    final_id: str,
    *,
    team_id: uuid.UUID | None = None,
) -> Path:
    """Resolve and verify ``data/datasets/<team_id>/<dataset_id>`` does not collide."""
    parent_dir = resolve_team_storage_dir(target_datasets_dir, team_id)
    lexical_dest = Path(os.path.normpath(parent_dir / final_id))
    if not lexical_dest.is_relative_to(parent_dir) or lexical_dest == parent_dir:
        raise ImportValidationError("Invalid target dataset directory.")
    if lexical_dest.exists() or lexical_dest.is_symlink():
        raise DatasetConflictError(
            f"Dataset target '{final_id}' already exists. Please retry the import."
        )
    return lexical_dest


def rollback_destination(destination: Path) -> None:
    """Remove a newly placed destination directory or symlink if DB registration fails."""
    if destination.is_symlink():
        destination.unlink(missing_ok=True)
    elif destination.exists():
        shutil.rmtree(destination, ignore_errors=True)


def atomic_promote_from_staging(source_root: Path, destination: Path, final_id: str) -> None:
    """Promote validated staged dataset into ``datasets_dir`` via atomic ``os.replace``."""
    try:
        os.replace(source_root, destination)
    except OSError as exc:
        if destination.exists() or destination.is_symlink():
            raise DatasetConflictError(
                f"Dataset '{final_id}' already exists. Provide a different dataset name."
            ) from exc
        raise ImportValidationError(f"Failed to finalize staged dataset: {exc}") from exc
