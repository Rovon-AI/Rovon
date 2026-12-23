"""Background sharded dataset export job manager with TTL cleanup."""

from __future__ import annotations

import atexit
import logging
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import quote

from sqlalchemy.orm import Session

from .database import Dataset, get_session
from .exporter import export_dataset_directory, export_dataset_zip, validate_exportable_dataset
from .hf_client import build_dataset_card_markdown, push_dataset_directory_to_hf
from .hf_crypto import sanitize_hf_error
from .models import ExportJobStatus

logger = logging.getLogger(__name__)

MAX_CONCURRENT_EXPORT_JOBS = 2
EXPORT_JOB_TTL_SECONDS = 3600.0
MAX_RETAINED_EXPORT_JOBS = 64


class ExportJobNotReadyError(RuntimeError):
    """Raised when attempting to download an export job before completion."""


class ExportCancelledError(RuntimeError):
    """Raised when an export job is cancelled before completion."""


@dataclass
class _ExportJobRecord:
    job_id: str
    dataset_id: str
    target: str
    status: str
    stage: str
    progress_percent: int
    processed_episodes: int
    total_episodes: int
    total_shards: int
    created_at: str
    updated_at: str
    created_monotonic: float
    created_by_user_id: str | None = None
    temp_dir: Path | None = None
    zip_path: Path | None = None
    download_filename: str | None = None
    hf_repo_id: str | None = None
    hf_repo_url: str | None = None
    hf_commit_url: str | None = None
    hf_pr_url: str | None = None
    error: str | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)


def _compute_stage_progress(stage: str, processed: int, total: int) -> int:
    ratio = min(1.0, max(0.0, processed / float(total))) if total > 0 else 0.0
    if stage == "writing_parquet":
        return 5 + int(ratio * 30)
    if stage == "encoding_videos":
        return 35 + int(ratio * 45)
    if stage == "writing_metadata":
        return 85
    if stage == "writing_card":
        return 88
    if stage == "uploading_hf":
        return 92
    if stage == "tagging_hf":
        return 98
    if stage == "packaging_zip":
        return 95
    if stage == "completed":
        return 100
    return 0


class ExportJobManager:
    """Thread-safe manager for asynchronous sharded dataset export jobs."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, _ExportJobRecord] = {}
        self._executor: ThreadPoolExecutor | None = None

    def _get_executor(self) -> ThreadPoolExecutor:
        if self._executor is None:
            self._executor = ThreadPoolExecutor(
                max_workers=MAX_CONCURRENT_EXPORT_JOBS,
                thread_name_prefix="rovon-export",
            )
        return self._executor

    def _to_status(self, rec: _ExportJobRecord) -> ExportJobStatus:
        download_url = (
            f"/api/datasets/{quote(rec.dataset_id, safe='')}/export/jobs/{rec.job_id}/download"
            if rec.target == "zip" and rec.status == "completed" and rec.zip_path is not None
            else None
        )
        return ExportJobStatus(
            job_id=rec.job_id,
            dataset_id=rec.dataset_id,
            target=rec.target,  # type: ignore[arg-type]
            status=rec.status,  # type: ignore[arg-type]
            stage=rec.stage,
            progress_percent=rec.progress_percent,
            processed_episodes=rec.processed_episodes,
            total_episodes=rec.total_episodes,
            total_shards=rec.total_shards,
            download_url=download_url,
            hf_repo_id=rec.hf_repo_id,
            hf_repo_url=rec.hf_repo_url,
            hf_commit_url=rec.hf_commit_url,
            hf_pr_url=rec.hf_pr_url,
            error=rec.error,
            created_at=rec.created_at,
            updated_at=rec.updated_at,
        )

    def _prune_old_jobs_locked(self) -> list[Path]:
        now_mono = time.monotonic()
        dirs_to_remove: list[Path] = []
        expired_ids = [
            jid
            for jid, rec in self._jobs.items()
            if rec.status in ("completed", "failed", "cancelled")
            and (now_mono - rec.created_monotonic) > EXPORT_JOB_TTL_SECONDS
        ]
        for jid in expired_ids:
            removed = self._jobs.pop(jid)
            if removed.temp_dir is not None:
                dirs_to_remove.append(removed.temp_dir)

        while len(self._jobs) >= MAX_RETAINED_EXPORT_JOBS:
            oldest_finished = next(
                (
                    jid
                    for jid, rec in sorted(
                        self._jobs.items(), key=lambda item: item[1].created_monotonic
                    )
                    if rec.status in ("completed", "failed", "cancelled")
                ),
                None,
            )
            if oldest_finished is None:
                break
            removed = self._jobs.pop(oldest_finished)
            if removed.temp_dir is not None:
                dirs_to_remove.append(removed.temp_dir)

        return dirs_to_remove

    def _run_job(self, job_id: str, dataset_id: str, episodes_per_shard: int | None) -> None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return
            if rec.cancel_event.is_set():
                rec.status = "cancelled"
                rec.stage = "cancelled"
                rec.updated_at = datetime.now(UTC).isoformat()
                return
            rec.status = "running"
            rec.stage = "writing_parquet"
            rec.progress_percent = 5
            rec.updated_at = datetime.now(UTC).isoformat()
            cancel_event = rec.cancel_event

        def _on_progress(stage: str, processed: int, total: int, total_shards: int) -> None:
            if cancel_event.is_set():
                raise ExportCancelledError("Export job cancelled.")
            with self._lock:
                rec_inner = self._jobs.get(job_id)
                if rec_inner is None:
                    return
                rec_inner.stage = stage
                rec_inner.processed_episodes = processed
                rec_inner.total_episodes = total
                rec_inner.total_shards = total_shards
                rec_inner.progress_percent = _compute_stage_progress(stage, processed, total)
                rec_inner.updated_at = datetime.now(UTC).isoformat()

        try:
            temp_dir, zip_path, download_filename = export_dataset_zip(
                dataset_id,
                episodes_per_shard=episodes_per_shard,
                on_progress=_on_progress,
            )
            with self._lock:
                rec_done = self._jobs.get(job_id)
                if rec_done is None or rec_done.cancel_event.is_set():
                    shutil.rmtree(temp_dir, ignore_errors=True)
                    if rec_done is not None:
                        rec_done.status = "cancelled"
                        rec_done.stage = "cancelled"
                        rec_done.updated_at = datetime.now(UTC).isoformat()
                    return
                rec_done.status = "completed"
                rec_done.stage = "completed"
                rec_done.progress_percent = 100
                rec_done.processed_episodes = rec_done.total_episodes
                rec_done.temp_dir = temp_dir
                rec_done.zip_path = zip_path
                rec_done.download_filename = download_filename
                rec_done.updated_at = datetime.now(UTC).isoformat()
        except ExportCancelledError:
            with self._lock:
                rec_cancel = self._jobs.get(job_id)
                if rec_cancel is not None:
                    rec_cancel.status = "cancelled"
                    rec_cancel.stage = "cancelled"
                    rec_cancel.updated_at = datetime.now(UTC).isoformat()
        except Exception as exc:
            logger.exception("Async export job %s for dataset '%s' failed", job_id, dataset_id)
            with self._lock:
                rec_fail = self._jobs.get(job_id)
                if rec_fail is not None:
                    rec_fail.status = "failed"
                    rec_fail.stage = "failed"
                    rec_fail.error = str(exc)
                    rec_fail.updated_at = datetime.now(UTC).isoformat()

    def _run_hf_job(
        self,
        job_id: str,
        dataset_id: str,
        *,
        repo_id: str,
        repo_mode: str,
        overwrite_existing: bool,
        private: bool,
        create_pr: bool,
        commit_message: str | None,
        episodes_per_shard: int | None,
        token: str | None,
    ) -> None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return
            if rec.cancel_event.is_set():
                rec.status = "cancelled"
                rec.stage = "cancelled"
                rec.updated_at = datetime.now(UTC).isoformat()
                return
            rec.status = "running"
            rec.stage = "writing_parquet"
            rec.progress_percent = 5
            rec.updated_at = datetime.now(UTC).isoformat()
            cancel_event = rec.cancel_event

        def _on_progress(stage: str, processed: int, total: int, total_shards: int) -> None:
            if cancel_event.is_set():
                raise ExportCancelledError("Export job cancelled.")
            with self._lock:
                rec_inner = self._jobs.get(job_id)
                if rec_inner is None:
                    return
                rec_inner.stage = stage
                rec_inner.processed_episodes = processed
                rec_inner.total_episodes = total
                rec_inner.total_shards = total_shards
                rec_inner.progress_percent = _compute_stage_progress(stage, processed, total)
                rec_inner.updated_at = datetime.now(UTC).isoformat()

        temp_dir: Path | None = None
        try:
            built = export_dataset_directory(
                dataset_id,
                episodes_per_shard=episodes_per_shard,
                on_progress=_on_progress,
            )
            temp_dir = built.temp_dir
            codebase_version = str(built.info.get("codebase_version") or "v3.0")

            _on_progress("writing_card", built.total_episodes, built.total_episodes, built.num_shards)
            readme_content = build_dataset_card_markdown(
                repo_id=repo_id,
                info=built.info,
                total_episodes=built.total_episodes,
                total_frames=built.total_frames,
                total_tasks=built.total_tasks,
            )
            (built.dataset_dir / "README.md").write_text(readme_content, encoding="utf-8")

            _on_progress("uploading_hf", built.total_episodes, built.total_episodes, built.num_shards)
            push_result = push_dataset_directory_to_hf(
                dataset_dir=built.dataset_dir,
                repo_id=repo_id,
                repo_mode=repo_mode,
                overwrite_existing=overwrite_existing,
                private=private,
                create_pr=create_pr,
                commit_message=commit_message,
                codebase_version=codebase_version,
                token=token,
                on_before_tag=lambda: _on_progress(
                    "tagging_hf", built.total_episodes, built.total_episodes, built.num_shards
                ),
            )

            if cancel_event.is_set():
                raise ExportCancelledError("Export job cancelled.")

            if not create_pr:
                try:
                    with get_session() as db:
                        ds = db.get(Dataset, dataset_id)
                        if ds is not None:
                            ds.hf_repo_id = repo_id
                            ds.hf_revision = codebase_version
                except Exception:
                    logger.warning(
                        "HF push succeeded for dataset '%s' but failed to update hf_repo_id metadata",
                        dataset_id,
                        exc_info=True,
                    )

            with self._lock:
                rec_done = self._jobs.get(job_id)
                if rec_done is not None:
                    rec_done.status = "completed"
                    rec_done.stage = "completed"
                    rec_done.progress_percent = 100
                    rec_done.processed_episodes = built.total_episodes
                    rec_done.hf_repo_url = push_result.repo_url
                    rec_done.hf_commit_url = push_result.commit_url
                    rec_done.hf_pr_url = push_result.pr_url
                    rec_done.updated_at = datetime.now(UTC).isoformat()
        except ExportCancelledError:
            with self._lock:
                rec_cancel = self._jobs.get(job_id)
                if rec_cancel is not None:
                    rec_cancel.status = "cancelled"
                    rec_cancel.stage = "cancelled"
                    rec_cancel.updated_at = datetime.now(UTC).isoformat()
        except Exception as exc:
            safe_error = sanitize_hf_error(str(exc), token)
            logger.warning("Async HF export job %s for dataset '%s' failed: %s", job_id, dataset_id, safe_error)
            with self._lock:
                rec_fail = self._jobs.get(job_id)
                if rec_fail is not None:
                    rec_fail.status = "failed"
                    rec_fail.stage = "failed"
                    rec_fail.error = safe_error
                    rec_fail.updated_at = datetime.now(UTC).isoformat()
        finally:
            if temp_dir is not None:
                shutil.rmtree(temp_dir, ignore_errors=True)

    def start_job(
        self,
        dataset_id: str,
        *,
        episodes_per_shard: int | None = None,
        created_by_user_id: str | None = None,
        session: Session | None = None,
    ) -> ExportJobStatus:
        """Validate dataset exportability synchronously and enqueue a background export job."""
        active_count = validate_exportable_dataset(dataset_id, session=session)
        now_iso = datetime.now(UTC).isoformat()
        job_id = uuid.uuid4().hex

        record = _ExportJobRecord(
            job_id=job_id,
            dataset_id=dataset_id,
            target="zip",
            status="queued",
            stage="queued",
            progress_percent=0,
            processed_episodes=0,
            total_episodes=active_count,
            total_shards=0,
            created_at=now_iso,
            updated_at=now_iso,
            created_monotonic=time.monotonic(),
            created_by_user_id=created_by_user_id,
        )
        with self._lock:
            dirs_to_remove = self._prune_old_jobs_locked()
            self._jobs[job_id] = record
            status_snapshot = self._to_status(record)
            executor = self._get_executor()

        for old_dir in dirs_to_remove:
            shutil.rmtree(old_dir, ignore_errors=True)

        executor.submit(self._run_job, job_id, dataset_id, episodes_per_shard)
        return status_snapshot

    def start_hf_job(
        self,
        dataset_id: str,
        *,
        repo_id: str,
        repo_mode: str = "existing",
        overwrite_existing: bool = False,
        private: bool,
        create_pr: bool,
        commit_message: str | None = None,
        episodes_per_shard: int | None = None,
        token: str | None = None,
        created_by_user_id: str | None = None,
        session: Session | None = None,
    ) -> ExportJobStatus:
        """Validate exportability and enqueue a background Hugging Face Hub push job."""
        active_count = validate_exportable_dataset(dataset_id, session=session)
        now_iso = datetime.now(UTC).isoformat()
        job_id = uuid.uuid4().hex

        record = _ExportJobRecord(
            job_id=job_id,
            dataset_id=dataset_id,
            target="huggingface",
            status="queued",
            stage="queued",
            progress_percent=0,
            processed_episodes=0,
            total_episodes=active_count,
            total_shards=0,
            hf_repo_id=repo_id,
            created_at=now_iso,
            updated_at=now_iso,
            created_monotonic=time.monotonic(),
            created_by_user_id=created_by_user_id,
        )
        with self._lock:
            dirs_to_remove = self._prune_old_jobs_locked()
            self._jobs[job_id] = record
            status_snapshot = self._to_status(record)
            executor = self._get_executor()

        for old_dir in dirs_to_remove:
            shutil.rmtree(old_dir, ignore_errors=True)

        executor.submit(
            self._run_hf_job,
            job_id,
            dataset_id,
            repo_id=repo_id,
            repo_mode=repo_mode,
            overwrite_existing=overwrite_existing,
            private=private,
            create_pr=create_pr,
            commit_message=commit_message,
            episodes_per_shard=episodes_per_shard,
            token=token,
        )
        return status_snapshot

    @staticmethod
    def _is_accessible(
        rec: _ExportJobRecord,
        requester_user_id: str | None,
        allow_team_admin: bool,
    ) -> bool:
        if requester_user_id is None or rec.created_by_user_id is None:
            return True
        return rec.created_by_user_id == requester_user_id or allow_team_admin

    def get_status(
        self,
        dataset_id: str,
        job_id: str,
        *,
        requester_user_id: str | None = None,
        allow_team_admin: bool = False,
    ) -> ExportJobStatus | None:
        """Return current status of an export job, or ``None`` if not found."""
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or rec.dataset_id != dataset_id:
                return None
            if not self._is_accessible(rec, requester_user_id, allow_team_admin):
                return None
            return self._to_status(rec)

    def get_download_artifact(
        self,
        dataset_id: str,
        job_id: str,
        *,
        requester_user_id: str | None = None,
        allow_team_admin: bool = False,
    ) -> tuple[Path, str] | None:
        """Return ``(zip_path, download_filename)`` when completed, or raise if not ready."""
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or rec.dataset_id != dataset_id:
                return None
            if not self._is_accessible(rec, requester_user_id, allow_team_admin):
                return None
            if rec.status == "failed":
                raise ExportJobNotReadyError(rec.error or "Export job failed.")
            if rec.status != "completed" or rec.zip_path is None or not rec.zip_path.is_file():
                raise ExportJobNotReadyError(f"Export job '{job_id}' is not ready ({rec.status}).")
            return rec.zip_path, rec.download_filename or f"{dataset_id}_exported.zip"

    def cancel_job(
        self,
        dataset_id: str,
        job_id: str,
        *,
        requester_user_id: str | None = None,
        allow_team_admin: bool = False,
    ) -> ExportJobStatus | None:
        """Signal cancellation for an active export job owned by caller or team admin."""
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or rec.dataset_id != dataset_id:
                return None
            if not self._is_accessible(rec, requester_user_id, allow_team_admin):
                return None
            rec.cancel_event.set()
            if rec.status == "queued":
                rec.status = "cancelled"
                rec.stage = "cancelled"
                rec.updated_at = datetime.now(UTC).isoformat()
            return self._to_status(rec)

    def shutdown(self) -> None:
        """Shut down worker pool and remove all temporary export directories."""
        with self._lock:
            executor = self._executor
            self._executor = None
            for rec in self._jobs.values():
                rec.cancel_event.set()
            dirs_to_remove = [
                rec.temp_dir for rec in self._jobs.values() if rec.temp_dir is not None
            ]
            self._jobs.clear()

        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)
        for temp_dir in dirs_to_remove:
            shutil.rmtree(temp_dir, ignore_errors=True)


export_job_manager = ExportJobManager()
atexit.register(export_job_manager.shutdown)
