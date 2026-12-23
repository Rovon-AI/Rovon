"""Safe Hugging Face Hub client wrapper for LeRobot v3.0+ dataset import and export."""

from __future__ import annotations

import json
import re
import shutil
import tempfile
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from huggingface_hub import HfApi, hf_hub_download, snapshot_download
from huggingface_hub.errors import (
    EntryNotFoundError,
    GatedRepoError,
    HfHubHTTPError,
    HFValidationError,
    RepositoryNotFoundError,
    RevisionNotFoundError,
)

from .hf_crypto import sanitize_hf_error
from .import_validation import check_cancelled, is_supported_codebase_version
from .scanner import INFO_REL_PATH

HF_HUB_BASE_URL = "https://huggingface.co"
HF_DATASET_ALLOW_PATTERNS = ["meta/**", "data/**", "videos/**", "README.md"]
HF_DELETE_PATTERNS_ON_PUSH = ["data/**", "videos/**", "meta/**"]
HF_DOWNLOAD_MAX_WORKERS = 4

_REPO_SEGMENT_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
_REVISION_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")


class HfClientError(RuntimeError):
    """Base error raised for sanitized Hugging Face Hub operation failures."""


class HfValidationInputError(ValueError):
    """Raised when a repo_id, revision, or remote dataset schema is invalid."""


@dataclass(frozen=True)
class HfPushResult:
    """Published repository, commit, and optional pull request URLs returned by HF Hub."""

    repo_url: str
    commit_url: str | None
    pr_url: str | None


def validate_hf_repo_id(repo_id: str) -> str:
    """Validate and normalize a Hugging Face dataset repository ID (``owner/name``)."""
    cleaned = (repo_id or "").strip()
    if not cleaned:
        raise HfValidationInputError("Hugging Face repository ID is required (format: owner/dataset).")
    if "://" in cleaned or cleaned.startswith("/") or cleaned.endswith("/"):
        raise HfValidationInputError(
            "Repository ID must use 'owner/dataset' format, not a full URL or leading/trailing slash."
        )
    parts = cleaned.split("/")
    if len(parts) != 2:
        raise HfValidationInputError(
            "Repository ID must contain exactly one '/' in 'owner/dataset' format."
        )
    owner, name = parts
    if (
        ".." in owner
        or ".." in name
        or owner.endswith(".git")
        or name.endswith(".git")
        or not _REPO_SEGMENT_PATTERN.match(owner)
        or not _REPO_SEGMENT_PATTERN.match(name)
    ):
        raise HfValidationInputError(f"Invalid Hugging Face repository ID: '{cleaned}'.")
    return f"{owner}/{name}"


def validate_hf_revision(revision: str | None) -> str | None:
    """Validate an optional Git branch, tag, or commit revision string."""
    if revision is None:
        return None
    cleaned = revision.strip()
    if not cleaned:
        return None
    if ".." in cleaned or "//" in cleaned or cleaned.endswith("/") or not _REVISION_PATTERN.match(cleaned):
        raise HfValidationInputError(f"Invalid Hugging Face revision: '{cleaned}'.")
    return cleaned


def _translate_hf_error(exc: Exception, repo_id: str, token: str | None) -> HfClientError:
    if isinstance(exc, GatedRepoError):
        return HfClientError(
            f"Access to gated dataset '{repo_id}' requires accepting its terms on Hugging Face "
            "and providing an authorized HF access token."
        )
    if isinstance(exc, RepositoryNotFoundError):
        return HfClientError(
            f"Dataset repository '{repo_id}' was not found or requires an access token."
        )
    if isinstance(exc, RevisionNotFoundError):
        return HfClientError(f"Requested revision was not found on '{repo_id}'.")
    if isinstance(exc, EntryNotFoundError):
        return HfClientError(
            f"'{repo_id}' does not contain 'meta/info.json'. Make sure it is a LeRobot v2.1 / v3.0+ dataset."
        )
    if isinstance(exc, HFValidationError):
        return HfClientError(sanitize_hf_error(str(exc), token))
    if isinstance(exc, HfHubHTTPError):
        status_code = getattr(exc.response, "status_code", None)
        if status_code == 401:
            return HfClientError(
                "Hugging Face authentication failed (401). Check your HF access token."
            )
        if status_code == 403:
            return HfClientError(
                f"Access denied to '{repo_id}' (403). Check repository permissions and token scopes."
            )
        if status_code == 404:
            return HfClientError(
                f"Dataset repository '{repo_id}' was not found (404)."
            )
        return HfClientError(
            f"Hugging Face Hub error ({status_code or 'HTTP'}): {sanitize_hf_error(str(exc), token)}"
        )
    return HfClientError(f"Hugging Face Hub request failed: {sanitize_hf_error(str(exc), token)}")


def _assert_supported_codebase_version(info: dict[str, Any], repo_id: str) -> None:
    version = str(info.get("codebase_version", "")).strip()
    if not is_supported_codebase_version(version):
        detected = version or "unknown"
        raise HfValidationInputError(
            f"Dataset '{repo_id}' uses LeRobot codebase_version '{detected}', which is not supported. "
            "Rovon currently supports LeRobot v2.1 and v3.0+ datasets only. "
            "If this repository provides a v2.1 or v3.0 branch or tag, specify it in the Revision field."
        )


def preflight_check_hf_dataset(
    repo_id: str,
    revision: str | None = None,
    token: str | None = None,
) -> dict[str, Any]:
    """Download only ``meta/info.json`` to verify access and LeRobot v2.1 / v3.0+ compatibility before bulk transfer."""
    temp_dir = Path(tempfile.mkdtemp(prefix="rovon_hf_preflight_"))
    try:
        info_path = hf_hub_download(
            repo_id=repo_id,
            filename=INFO_REL_PATH.as_posix(),
            repo_type="dataset",
            revision=revision,
            token=token or False,
            local_dir=str(temp_dir),
        )
        raw = json.loads(Path(info_path).read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise HfValidationInputError(f"'{repo_id}' meta/info.json must be a JSON object.")
        _assert_supported_codebase_version(raw, repo_id)
        return raw
    except HfValidationInputError:
        raise
    except (json.JSONDecodeError, OSError) as exc:
        raise HfValidationInputError(
            f"Failed to parse 'meta/info.json' from '{repo_id}': {sanitize_hf_error(str(exc), token)}"
        ) from exc
    except Exception as exc:
        raise _translate_hf_error(exc, repo_id, token) from exc
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def _reject_escaping_symlinks(root_dir: Path) -> None:
    resolved_root = root_dir.resolve()
    for entry in root_dir.rglob("*"):
        if entry.is_symlink():
            target = entry.resolve()
            if not target.is_relative_to(resolved_root):
                raise HfValidationInputError(
                    f"Downloaded dataset contains a symlink escaping target directory: {entry.name}"
                )


def download_hf_dataset_snapshot(
    repo_id: str,
    target_dir: Path,
    *,
    revision: str | None = None,
    token: str | None = None,
    cancel_event: threading.Event | None = None,
    on_progress: Callable[[int, int], None] | None = None,
) -> Path:
    """Download LeRobot v3.0+ dataset files from Hugging Face Hub into ``target_dir``."""
    target_dir.mkdir(parents=True, exist_ok=True)
    check_cancelled(cancel_event)

    try:
        api = HfApi(token=token or None)
        repo_files = api.list_repo_files(
            repo_id=repo_id,
            revision=revision,
            repo_type="dataset",
            token=token or False,
        )
    except Exception as exc:
        raise _translate_hf_error(exc, repo_id, token) from exc

    selected_files = [
        path
        for path in repo_files
        if path == "README.md"
        or path.startswith("meta/")
        or path.startswith("data/")
        or path.startswith("videos/")
    ]
    total_files = max(1, len(selected_files))
    if on_progress is not None:
        on_progress(0, total_files)

    resolved_target = target_dir.resolve()
    for idx, rel_path in enumerate(selected_files, start=1):
        check_cancelled(cancel_event)
        candidate = (resolved_target / rel_path).resolve()
        if not candidate.is_relative_to(resolved_target):
            raise HfValidationInputError(f"Unsafe repository file path rejected: {rel_path}")
        try:
            hf_hub_download(
                repo_id=repo_id,
                filename=rel_path,
                repo_type="dataset",
                revision=revision,
                token=token or False,
                local_dir=str(target_dir),
            )
        except Exception as exc:
            raise _translate_hf_error(exc, repo_id, token) from exc
        if on_progress is not None:
            on_progress(idx, total_files)

    # Fallback check in case repo listing omitted nested files or left unexpected symlinks.
    if not (target_dir / INFO_REL_PATH).is_file():
        try:
            snapshot_download(
                repo_id=repo_id,
                repo_type="dataset",
                revision=revision,
                local_dir=str(target_dir),
                token=token or False,
                allow_patterns=HF_DATASET_ALLOW_PATTERNS,
                max_workers=HF_DOWNLOAD_MAX_WORKERS,
            )
        except Exception as exc:
            raise _translate_hf_error(exc, repo_id, token) from exc

    _reject_escaping_symlinks(target_dir)
    # Remove HF download metadata cache directory before promoting into datasets volume.
    hf_cache_dir = target_dir / ".cache"
    if hf_cache_dir.exists():
        shutil.rmtree(hf_cache_dir, ignore_errors=True)
    return target_dir


def build_dataset_card_markdown(
    *,
    repo_id: str,
    info: dict[str, Any],
    total_episodes: int,
    total_frames: int,
    total_tasks: int,
) -> str:
    """Generate a LeRobot-compatible Hugging Face Dataset Card (``README.md``)."""
    codebase_version = str(info.get("codebase_version") or "v3.0")
    robot_type = str(info.get("robot_type") or "unknown")
    fps = info.get("fps", 30)
    features = info.get("features") or {}
    camera_keys = [
        key for key, ft in features.items() if isinstance(ft, dict) and ft.get("dtype") == "video"
    ]
    cameras_text = ", ".join(f"`{k}`" for k in camera_keys) if camera_keys else "None"

    return (
        "---\n"
        "task_categories:\n"
        "- robotics\n"
        "tags:\n"
        "- LeRobot\n"
        "- rovon\n"
        "---\n\n"
        f"# {repo_id}\n\n"
        "This dataset was curated and exported using [Rovon](https://github.com/rovon-ai/rovon) "
        f"in LeRobot `{codebase_version}` format.\n\n"
        "## Dataset Summary\n\n"
        "| Property | Value |\n"
        "| :--- | :--- |\n"
        f"| Codebase version | `{codebase_version}` |\n"
        f"| Robot type | `{robot_type}` |\n"
        f"| Episodes | {total_episodes} |\n"
        f"| Frames | {total_frames} |\n"
        f"| Tasks | {total_tasks} |\n"
        f"| FPS | {fps} |\n"
        f"| Cameras | {cameras_text} |\n\n"
        "## Structure\n\n"
        "- `meta/info.json` — dataset schema and shard configuration\n"
        "- `meta/tasks.parquet` — task label lookup table\n"
        "- `meta/episodes/` — episode metadata shards\n"
        "- `data/` — time-series observation and action Parquet shards\n"
        "- `videos/` — synchronized camera MP4 shards\n"
    )


def check_hf_dataset_repo_exists(*, repo_id: str, token: str | None) -> bool:
    """Check whether a dataset repository already exists on Hugging Face Hub."""
    effective_token = token.strip() if token and token.strip() else None
    try:
        api = HfApi(token=effective_token)
        return bool(api.repo_exists(repo_id=repo_id, repo_type="dataset", token=effective_token))
    except Exception as exc:
        raise _translate_hf_error(exc, repo_id, effective_token) from exc


def push_dataset_directory_to_hf(
    *,
    dataset_dir: Path,
    repo_id: str,
    repo_mode: str = "existing",
    overwrite_existing: bool = False,
    private: bool,
    create_pr: bool,
    commit_message: str | None,
    codebase_version: str,
    token: str | None,
    on_before_tag: Callable[[], None] | None = None,
) -> HfPushResult:
    """Create (when ``repo_mode == 'new'``) and upload a LeRobot v3.0+ directory to HF Hub."""
    if not token or not token.strip():
        raise HfClientError(
            "A Hugging Face access token with write access is required to push datasets. "
            "Configure one in Settings > Integrations or provide it in the export dialog."
        )
    effective_token = token.strip()
    message = (commit_message or "").strip() or f"Upload curated LeRobot {codebase_version} dataset via Rovon"

    try:
        api = HfApi(token=effective_token)
        if repo_mode == "new":
            if overwrite_existing:
                api.delete_repo(
                    repo_id=repo_id,
                    repo_type="dataset",
                    token=effective_token,
                    missing_ok=True,
                )
            repo_url = api.create_repo(
                repo_id=repo_id,
                token=effective_token,
                private=private,
                repo_type="dataset",
                exist_ok=False,
            )
        else:
            repo_url = f"{HF_HUB_BASE_URL}/datasets/{repo_id}"
        commit_info = api.upload_folder(
            repo_id=repo_id,
            folder_path=str(dataset_dir),
            repo_type="dataset",
            commit_message=message,
            token=effective_token,
            create_pr=create_pr,
            delete_patterns=HF_DELETE_PATTERNS_ON_PUSH,
        )
        tag = codebase_version.strip() or "v3.0"
        if not create_pr:
            if on_before_tag is not None:
                on_before_tag()
            # Why delete before create: HfApi.create_tag(exist_ok=True) silently keeps an
            # existing tag on the older commit instead of moving it to the new push.
            try:
                api.delete_tag(
                    repo_id=repo_id,
                    tag=tag,
                    repo_type="dataset",
                    token=effective_token,
                )
            except (RevisionNotFoundError, EntryNotFoundError):
                pass
            except HfHubHTTPError as exc:
                if getattr(exc.response, "status_code", None) != 404:
                    raise
            commit_oid = getattr(commit_info, "oid", None)
            api.create_tag(
                repo_id=repo_id,
                tag=tag,
                revision=str(commit_oid) if commit_oid else None,
                repo_type="dataset",
                token=effective_token,
                exist_ok=False,
            )
    except Exception as exc:
        raise _translate_hf_error(exc, repo_id, effective_token) from exc

    repo_url_str = str(repo_url) if repo_url else f"{HF_HUB_BASE_URL}/datasets/{repo_id}"
    commit_url_str = str(commit_info.commit_url) if getattr(commit_info, "commit_url", None) else None
    pr_url_str = str(commit_info.pr_url) if getattr(commit_info, "pr_url", None) else None
    return HfPushResult(
        repo_url=repo_url_str,
        commit_url=commit_url_str,
        pr_url=pr_url_str,
    )
