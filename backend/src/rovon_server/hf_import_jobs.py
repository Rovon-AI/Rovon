"""Background Hugging Face Hub dataset import job manager with cancellation and TTL cleanup."""

from __future__ import annotations

import atexit
import logging
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from sqlalchemy import select

from .database import Dataset, get_session
from .hf_client import download_hf_dataset_snapshot, preflight_check_hf_dataset
from .hf_crypto import sanitize_hf_error
from .import_validation import (
    DatasetConflictError,
    ImportCancelledError,
    atomic_promote_from_staging,
    check_cancelled,
    check_destination_available,
    create_import_staging_dir,
    is_v21_version,
    rollback_destination,
    sanitize_dataset_name,
    validate_episodes_and_media,
    validate_info_json,
)
from .importer import CONVERTED_SUBDIR_NAME, StagedDatasetImport, index_staged_dataset_import
from .lerobot_v21_converter import convert_v21_to_v3
from .models import HfImportJobStatus, ImportDatasetResult

logger = logging.getLogger(__name__)

MAX_CONCURRENT_HF_IMPORT_JOBS = 2
HF_IMPORT_JOB_TTL_SECONDS = 3600.0
MAX_RETAINED_HF_IMPORT_JOBS = 64


@dataclass
class _HfImportJobRecord:
    job_id: str
    repo_id: str
    revision: str | None
    dataset_name: str
    team_id: str
    created_by_user_id: str
    status: str
    stage: str
    progress_percent: int
    downloaded_files: int
    total_files: int
    created_at: str
    updated_at: str
    created_monotonic: float
    cancel_event: threading.Event
    result: ImportDatasetResult | None = None
    error: str | None = None


class HfImportJobManager:
    """Thread-safe manager for asynchronous Hugging Face LeRobot v3.0+ import jobs."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._jobs: dict[str, _HfImportJobRecord] = {}
        self._executor: ThreadPoolExecutor | None = None

    def _get_executor(self) -> ThreadPoolExecutor:
        if self._executor is None:
            self._executor = ThreadPoolExecutor(
                max_workers=MAX_CONCURRENT_HF_IMPORT_JOBS,
                thread_name_prefix="rovon-hf-import",
            )
        return self._executor

    @staticmethod
    def _to_status(rec: _HfImportJobRecord) -> HfImportJobStatus:
        return HfImportJobStatus(
            job_id=rec.job_id,
            repo_id=rec.repo_id,
            revision=rec.revision,
            dataset_name=rec.dataset_name,
            team_id=rec.team_id,
            status=rec.status,  # type: ignore[arg-type]
            stage=rec.stage,
            progress_percent=rec.progress_percent,
            downloaded_files=rec.downloaded_files,
            total_files=rec.total_files,
            result=rec.result,
            error=rec.error,
            created_at=rec.created_at,
            updated_at=rec.updated_at,
        )

    def _prune_old_jobs_locked(self) -> None:
        now_mono = time.monotonic()
        terminal_statuses = ("completed", "failed", "cancelled")
        expired = [
            jid
            for jid, rec in self._jobs.items()
            if rec.status in terminal_statuses and (now_mono - rec.created_monotonic) > HF_IMPORT_JOB_TTL_SECONDS
        ]
        for jid in expired:
            self._jobs.pop(jid, None)

        while len(self._jobs) >= MAX_RETAINED_HF_IMPORT_JOBS:
            oldest = next(
                (
                    jid
                    for jid, rec in sorted(
                        self._jobs.items(), key=lambda item: item[1].created_monotonic
                    )
                    if rec.status in terminal_statuses
                ),
                None,
            )
            if oldest is None:
                break
            self._jobs.pop(oldest, None)

    def _update(
        self,
        job_id: str,
        *,
        status: str | None = None,
        stage: str | None = None,
        progress_percent: int | None = None,
        downloaded_files: int | None = None,
        total_files: int | None = None,
        result: ImportDatasetResult | None = None,
        error: str | None = None,
    ) -> None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return
            if status is not None:
                rec.status = status
            if stage is not None:
                rec.stage = stage
            if progress_percent is not None:
                rec.progress_percent = max(0, min(100, progress_percent))
            if downloaded_files is not None:
                rec.downloaded_files = downloaded_files
            if total_files is not None:
                rec.total_files = total_files
            if result is not None:
                rec.result = result
            if error is not None:
                rec.error = error
            rec.updated_at = datetime.now(UTC).isoformat()

    def _run_job(
        self,
        job_id: str,
        *,
        repo_id: str,
        revision: str | None,
        dataset_name: str,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        token: str | None,
        cancel_event: threading.Event,
    ) -> None:
        if cancel_event.is_set():
            self._update(job_id, status="cancelled", stage="cancelled")
            return

        self._update(job_id, status="running", stage="checking_metadata", progress_percent=10)
        staging_dir: Path | None = None
        promoted_destination: Path | None = None
        try:
            with get_session() as db:
                existing = db.scalar(
                    select(Dataset.id).where(Dataset.team_id == team_id, Dataset.name == dataset_name)
                )
                if existing is not None:
                    raise DatasetConflictError(
                        f"Dataset '{dataset_name}' already exists in this team. Provide a different dataset name."
                    )

            check_cancelled(cancel_event)
            preflight_check_hf_dataset(repo_id=repo_id, revision=revision, token=token)

            check_cancelled(cancel_event)
            target_datasets_dir, staging_dir = create_import_staging_dir()
            download_dir = staging_dir / "hf_download"

            self._update(job_id, stage="downloading", progress_percent=15)

            def _on_download_progress(done: int, total: int) -> None:
                ratio = min(1.0, max(0.0, done / float(total))) if total > 0 else 0.0
                pct = 15 + int(ratio * 60)
                self._update(
                    job_id,
                    stage="downloading",
                    progress_percent=pct,
                    downloaded_files=done,
                    total_files=total,
                )

            download_hf_dataset_snapshot(
                repo_id=repo_id,
                target_dir=download_dir,
                revision=revision,
                token=token,
                cancel_event=cancel_event,
                on_progress=_on_download_progress,
            )

            check_cancelled(cancel_event)
            self._update(job_id, stage="validating", progress_percent=80)
            info = validate_info_json(download_dir)
            original_version = str(info.get("codebase_version") or "v3.0")
            if is_v21_version(original_version):
                self._update(job_id, stage="converting", progress_percent=85)
                converted_dir = staging_dir / CONVERTED_SUBDIR_NAME
                info, episode_rows = convert_v21_to_v3(
                    download_dir,
                    converted_dir,
                    info,
                    move_files=True,
                    cancel_event=cancel_event,
                )
                promote_dir = converted_dir
            else:
                episode_rows = validate_episodes_and_media(
                    download_dir, info, cancel_event=cancel_event
                )
                promote_dir = download_dir

            final_id = str(uuid.uuid4())
            destination = check_destination_available(target_datasets_dir, final_id, team_id=team_id)
            check_cancelled(cancel_event)
            atomic_promote_from_staging(promote_dir, destination, final_id)
            promoted_destination = destination

            staged = StagedDatasetImport(
                target_datasets_dir=target_datasets_dir,
                destination=destination,
                dataset_id=final_id,
                dataset_name=dataset_name,
                info=info,
                episode_rows=episode_rows,
                hf_repo_id=repo_id,
                hf_revision=revision or original_version,
            )

            self._update(job_id, stage="indexing", progress_percent=95)
            result = index_staged_dataset_import(
                staged,
                team_id=team_id,
                created_by=created_by,
            )
            promoted_destination = None
            self._update(
                job_id,
                status="completed",
                stage="completed",
                progress_percent=100,
                result=result,
            )
        except ImportCancelledError:
            if promoted_destination is not None:
                rollback_destination(promoted_destination)
            self._update(job_id, status="cancelled", stage="cancelled")
        except Exception as exc:
            if promoted_destination is not None:
                rollback_destination(promoted_destination)
            safe_error = sanitize_hf_error(str(exc), token)
            logger.warning("HF import job %s (%s) failed: %s", job_id, repo_id, safe_error)
            self._update(job_id, status="failed", stage="failed", error=safe_error)
        finally:
            if staging_dir is not None:
                shutil.rmtree(staging_dir, ignore_errors=True)

    def start_job(
        self,
        *,
        repo_id: str,
        revision: str | None,
        dataset_name: str | None,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        token: str | None,
    ) -> HfImportJobStatus:
        """Enqueue a new asynchronous Hugging Face dataset import job."""
        default_name = repo_id.split("/", 1)[-1]
        final_name = sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else default_name
        )
        now_iso = datetime.now(UTC).isoformat()
        job_id = uuid.uuid4().hex
        cancel_event = threading.Event()
        record = _HfImportJobRecord(
            job_id=job_id,
            repo_id=repo_id,
            revision=revision,
            dataset_name=final_name,
            team_id=str(team_id),
            created_by_user_id=str(created_by),
            status="queued",
            stage="queued",
            progress_percent=0,
            downloaded_files=0,
            total_files=0,
            created_at=now_iso,
            updated_at=now_iso,
            created_monotonic=time.monotonic(),
            cancel_event=cancel_event,
        )
        with self._lock:
            self._prune_old_jobs_locked()
            self._jobs[job_id] = record
            snapshot = self._to_status(record)
            executor = self._get_executor()

        executor.submit(
            self._run_job,
            job_id,
            repo_id=repo_id,
            revision=revision,
            dataset_name=final_name,
            team_id=team_id,
            created_by=created_by,
            token=token,
            cancel_event=cancel_event,
        )
        return snapshot

    @staticmethod
    def _is_accessible(
        rec: _HfImportJobRecord,
        requester_user_id: str,
        allow_team_admin: bool,
    ) -> bool:
        return rec.created_by_user_id == requester_user_id or allow_team_admin

    def get_status(
        self,
        job_id: str,
        *,
        requester_user_id: str,
        allow_team_admin: bool = False,
    ) -> tuple[HfImportJobStatus | None, str | None]:
        """Return ``(status, team_id)`` when visible to caller, else ``(None, team_id)``."""
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return None, None
            if not self._is_accessible(rec, requester_user_id, allow_team_admin):
                return None, rec.team_id
            return self._to_status(rec), rec.team_id

    def get_job_team_id(self, job_id: str) -> str | None:
        with self._lock:
            rec = self._jobs.get(job_id)
            return rec.team_id if rec is not None else None

    def cancel_job(
        self,
        job_id: str,
        *,
        requester_user_id: str,
        allow_team_admin: bool = False,
    ) -> HfImportJobStatus | None:
        """Signal cancellation for an active import job owned by caller or team admin."""
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or not self._is_accessible(rec, requester_user_id, allow_team_admin):
                return None
            rec.cancel_event.set()
            if rec.status == "queued":
                rec.status = "cancelled"
                rec.stage = "cancelled"
                rec.updated_at = datetime.now(UTC).isoformat()
            return self._to_status(rec)

    def shutdown(self) -> None:
        """Cancel active import workers and shut down the executor."""
        with self._lock:
            executor = self._executor
            self._executor = None
            for rec in self._jobs.values():
                rec.cancel_event.set()
            self._jobs.clear()

        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)


hf_import_job_manager = HfImportJobManager()
atexit.register(hf_import_job_manager.shutdown)
