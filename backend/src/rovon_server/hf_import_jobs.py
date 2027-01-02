"""Background Hugging Face Hub dataset import job manager backed by PostgreSQL."""

from __future__ import annotations

import atexit
import logging
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import Dataset, HfImportJob, get_session
from .export_artifacts import generate_worker_id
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
from .realtime import dataset_event_hub, emit_job_cancel_in_tx
from .scanner_metadata import load_task_lookup
from .storage_backend import StorageKeyError, get_storage_backend
from .tx_hooks import defer_after_commit

logger = logging.getLogger(__name__)

MAX_CONCURRENT_HF_IMPORT_JOBS = 2
HF_IMPORT_JOB_TTL_SECONDS = 3600.0
STALE_HF_IMPORT_HEARTBEAT_SECONDS = 900.0
MAX_RETAINED_HF_IMPORT_JOBS = 64

_TERMINAL_STATUSES = ("completed", "failed", "cancelled")


def _as_iso(dt: datetime | None) -> str:
    if dt is None:
        return datetime.now(UTC).isoformat()
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC).isoformat()
    return dt.astimezone(UTC).isoformat()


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
    """Thread-safe async Hugging Face import job manager backed by PostgreSQL."""

    def __init__(self, *, persist_to_db: bool = True) -> None:
        self._lock = threading.Lock()
        self._persist_to_db = persist_to_db
        self._worker_id = generate_worker_id()
        self._jobs: dict[str, _HfImportJobRecord] = {}
        self._cancel_events: dict[str, threading.Event] = {}
        self._executor: ThreadPoolExecutor | None = None
        if persist_to_db:
            dataset_event_hub.register_job_cancel_listener("hf_import", self._handle_remote_cancel)

    def _handle_remote_cancel(self, job_id: str) -> None:
        with self._lock:
            ev = self._cancel_events.get(job_id)
            if ev is not None:
                ev.set()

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

    @staticmethod
    def _row_to_status(row: HfImportJob) -> HfImportJobStatus:
        result = ImportDatasetResult.model_validate(row.result_json) if row.result_json else None
        return HfImportJobStatus(
            job_id=row.id,
            repo_id=row.repo_id,
            revision=row.revision,
            dataset_name=row.dataset_name,
            team_id=str(row.team_id),
            status=row.status,  # type: ignore[arg-type]
            stage=row.stage,
            progress_percent=int(row.progress_percent),
            downloaded_files=int(row.downloaded_files),
            total_files=int(row.total_files),
            result=result,
            error=row.error,
            created_at=_as_iso(row.created_at),
            updated_at=_as_iso(row.updated_at),
        )

    def _prune_old_jobs_locked(self) -> None:
        now_mono = time.monotonic()
        expired = [
            jid
            for jid, rec in self._jobs.items()
            if rec.status in _TERMINAL_STATUSES
            and (now_mono - rec.created_monotonic) > HF_IMPORT_JOB_TTL_SECONDS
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
                    if rec.status in _TERMINAL_STATUSES
                ),
                None,
            )
            if oldest is None:
                break
            self._jobs.pop(oldest, None)

    def sweep_stale_jobs(self, *, session: Session | None = None) -> int:
        """Mark stale-heartbeat HF import jobs as ``failed`` without touching healthy workers."""
        if not self._persist_to_db:
            return 0
        now = datetime.now(UTC)
        cutoff = now - timedelta(seconds=STALE_HF_IMPORT_HEARTBEAT_SECONDS)
        count = 0

        def _sweep(db: Session) -> None:
            nonlocal count
            stale_rows = list(
                db.scalars(
                    select(HfImportJob).where(
                        HfImportJob.status.in_(("queued", "running")),
                        HfImportJob.heartbeat_at < cutoff,
                    )
                ).all()
            )
            for row in stale_rows:
                row.status = "failed"
                row.stage = "failed"
                row.error = row.error or "Worker heartbeat timed out."
                row.finished_at = now
                row.updated_at = now
                row.expires_at = row.expires_at or (now + timedelta(seconds=HF_IMPORT_JOB_TTL_SECONDS))
                count += 1

        if session is not None:
            _sweep(session)
            session.flush()
        else:
            with get_session() as db:
                _sweep(db)
        return count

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
    ) -> bool:
        if self._persist_to_db:
            now = datetime.now(UTC)
            with get_session() as db:
                row = db.get(HfImportJob, job_id)
                if row is None:
                    return False
                if status is not None:
                    row.status = status
                    if status in _TERMINAL_STATUSES:
                        row.finished_at = now
                        row.expires_at = now + timedelta(seconds=HF_IMPORT_JOB_TTL_SECONDS)
                if stage is not None:
                    row.stage = stage
                if progress_percent is not None:
                    row.progress_percent = max(0, min(100, progress_percent))
                if downloaded_files is not None:
                    row.downloaded_files = downloaded_files
                if total_files is not None:
                    row.total_files = total_files
                if result is not None:
                    row.result_json = result.model_dump()
                if error is not None:
                    row.error = error
                row.heartbeat_at = now
                row.updated_at = now
                return bool(row.cancel_requested)

        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return False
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
            return rec.cancel_event.is_set()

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

        if self._update(job_id, status="running", stage="checking_metadata", progress_percent=10):
            cancel_event.set()
            self._update(job_id, status="cancelled", stage="cancelled")
            return

        staging_dir: Path | None = None
        promoted_destination: Path | None = None
        uploaded_s3_key: str | None = None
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
                if self._update(
                    job_id,
                    stage="downloading",
                    progress_percent=pct,
                    downloaded_files=done,
                    total_files=total,
                ):
                    cancel_event.set()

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

            storage_backend = get_storage_backend()
            storage_bytes: int | None = None
            task_lookup: dict[int, str] | None = None
            if storage_backend.backend_name == "s3":
                task_lookup = load_task_lookup(promote_dir)
                uploaded_s3_key = f"{team_id}/{final_id}"
                storage_bytes = storage_backend.upload_directory(
                    promote_dir,
                    uploaded_s3_key,
                    cancel_event=cancel_event,
                )
            else:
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
                storage_bytes=storage_bytes,
                storage_key=uploaded_s3_key,
                preloaded_task_lookup=task_lookup,
            )

            self._update(job_id, stage="indexing", progress_percent=95)
            result = index_staged_dataset_import(
                staged,
                team_id=team_id,
                created_by=created_by,
            )
            promoted_destination = None
            uploaded_s3_key = None
            self._update(
                job_id,
                status="completed",
                stage="completed",
                progress_percent=100,
                result=result,
            )
        except ImportCancelledError:
            self._rollback_import(promoted_destination, uploaded_s3_key)
            self._update(job_id, status="cancelled", stage="cancelled")
        except Exception as exc:
            self._rollback_import(promoted_destination, uploaded_s3_key)
            safe_error = sanitize_hf_error(str(exc), token)
            logger.warning("HF import job %s (%s) failed: %s", job_id, repo_id, safe_error)
            self._update(job_id, status="failed", stage="failed", error=safe_error)
        finally:
            if staging_dir is not None:
                shutil.rmtree(staging_dir, ignore_errors=True)
            with self._lock:
                self._cancel_events.pop(job_id, None)

    @staticmethod
    def _rollback_import(promoted_destination: Path | None, uploaded_s3_key: str | None) -> None:
        if promoted_destination is not None:
            rollback_destination(promoted_destination)
        if uploaded_s3_key:
            try:
                backend = get_storage_backend()
                if backend.backend_name == "s3":
                    backend.delete_prefix(uploaded_s3_key)
            except (StorageKeyError, Exception):
                logger.warning("Failed to roll back S3 prefix '%s'", uploaded_s3_key, exc_info=True)

    def start_job(
        self,
        *,
        repo_id: str,
        revision: str | None,
        dataset_name: str | None,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        token: str | None,
        session: Session | None = None,
    ) -> HfImportJobStatus:
        """Enqueue a new asynchronous Hugging Face dataset import job."""
        default_name = repo_id.split("/", 1)[-1]
        final_name = sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else default_name
        )
        job_id = uuid.uuid4().hex
        cancel_event = threading.Event()

        if self._persist_to_db:
            self.sweep_stale_jobs(session=session)
            now = datetime.now(UTC)

            def _create(db: Session) -> HfImportJobStatus:
                row = HfImportJob(
                    id=job_id,
                    team_id=team_id,
                    created_by=created_by,
                    repo_id=repo_id,
                    revision=revision,
                    dataset_name=final_name,
                    status="queued",
                    stage="queued",
                    progress_percent=0,
                    downloaded_files=0,
                    total_files=0,
                    worker_id=self._worker_id,
                    heartbeat_at=now,
                    created_at=now,
                    updated_at=now,
                )
                db.add(row)
                db.flush()
                return self._row_to_status(row)

            if session is not None:
                snapshot = _create(session)
            else:
                with get_session() as db:
                    snapshot = _create(db)
            with self._lock:
                self._cancel_events[job_id] = cancel_event
                executor = self._get_executor()
        else:
            now_iso = datetime.now(UTC).isoformat()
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

        def _submit() -> None:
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

        if self._persist_to_db and session is not None:
            defer_after_commit(session, _submit)
        else:
            _submit()
        return snapshot

    @staticmethod
    def _is_accessible(owner_id: str | None, requester_user_id: str, allow_team_admin: bool) -> bool:
        return owner_id == requester_user_id or allow_team_admin

    def get_status(
        self,
        job_id: str,
        *,
        requester_user_id: str,
        allow_team_admin: bool = False,
        session: Session | None = None,
    ) -> tuple[HfImportJobStatus | None, str | None]:
        """Return ``(status, team_id)`` when visible to caller, else ``(None, team_id)``."""
        if self._persist_to_db:
            def _load(db: Session) -> tuple[HfImportJobStatus | None, str | None]:
                row = db.get(HfImportJob, job_id)
                if row is None:
                    return None, None
                tid = str(row.team_id)
                owner = str(row.created_by) if row.created_by else None
                if not self._is_accessible(owner, requester_user_id, allow_team_admin):
                    return None, tid
                return self._row_to_status(row), tid

            if session is not None:
                return _load(session)
            with get_session() as db:
                return _load(db)

        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return None, None
            if not self._is_accessible(rec.created_by_user_id, requester_user_id, allow_team_admin):
                return None, rec.team_id
            return self._to_status(rec), rec.team_id

    def get_job_team_id(self, job_id: str, *, session: Session | None = None) -> str | None:
        if self._persist_to_db:
            def _load(db: Session) -> str | None:
                row = db.get(HfImportJob, job_id)
                return str(row.team_id) if row is not None else None

            if session is not None:
                return _load(session)
            with get_session() as db:
                return _load(db)

        with self._lock:
            rec = self._jobs.get(job_id)
            return rec.team_id if rec is not None else None

    def cancel_job(
        self,
        job_id: str,
        *,
        requester_user_id: str,
        allow_team_admin: bool = False,
        session: Session | None = None,
    ) -> HfImportJobStatus | None:
        """Signal cancellation for an active import job owned by caller or team admin."""
        if self._persist_to_db:
            now = datetime.now(UTC)

            def _cancel(db: Session) -> HfImportJobStatus | None:
                row = db.scalar(
                    select(HfImportJob).where(HfImportJob.id == job_id).with_for_update()
                )
                if row is None:
                    return None
                owner = str(row.created_by) if row.created_by else None
                if not self._is_accessible(owner, requester_user_id, allow_team_admin):
                    return None
                if row.status in ("completed", "failed", "cancelled"):
                    return self._row_to_status(row)
                row.cancel_requested = True
                if row.status == "queued":
                    row.status = "cancelled"
                    row.stage = "cancelled"
                    row.finished_at = now
                    row.expires_at = now + timedelta(seconds=HF_IMPORT_JOB_TTL_SECONDS)
                row.updated_at = now
                emit_job_cancel_in_tx(db, job_kind="hf_import", job_id=job_id)
                db.flush()
                return self._row_to_status(row)

            resp = _cancel(session) if session is not None else None
            if session is None:
                with get_session() as db:
                    resp = _cancel(db)
            if resp is not None:
                with self._lock:
                    ev = self._cancel_events.get(job_id)
                    if ev is not None:
                        ev.set()
            return resp

        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or not self._is_accessible(
                rec.created_by_user_id, requester_user_id, allow_team_admin
            ):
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
            for ev in self._cancel_events.values():
                ev.set()
            self._cancel_events.clear()
            for rec in self._jobs.values():
                rec.cancel_event.set()
            self._jobs.clear()

        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)


hf_import_job_manager = HfImportJobManager()
atexit.register(hf_import_job_manager.shutdown)
