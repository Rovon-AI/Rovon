"""Background ALOHA / ACT HDF5 dataset import job manager backed by PostgreSQL."""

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

from .database import Dataset, DatasetImportJob, get_session
from .export_artifacts import generate_worker_id
from .hdf5_importer import (
    Hdf5ImportOptions,
    convert_hdf5_to_v3,
    discover_hdf5_episode_files,
)
from .import_validation import (
    DatasetConflictError,
    ImportCancelledError,
    ImportValidationError,
    atomic_promote_from_staging,
    check_cancelled,
    check_destination_available,
    create_import_staging_dir,
    rollback_destination,
    sanitize_dataset_name,
)
from .importer import (
    CONVERTED_SUBDIR_NAME,
    StagedDatasetImport,
    index_staged_dataset_import,
    resolve_and_validate_local_import_source,
)
from .mcap_importer import (
    McapImportOptions,
    convert_mcap_to_v3,
    discover_mcap_episode_files,
)
from .models import DatasetImportJobStatus, ImportDatasetResult
from .realtime import dataset_event_hub, emit_job_cancel_in_tx
from .scanner_metadata import load_task_lookup
from .storage_backend import StorageKeyError, get_storage_backend
from .tx_hooks import defer_after_commit

logger = logging.getLogger(__name__)

MAX_CONCURRENT_IMPORT_JOBS = 2
IMPORT_JOB_TTL_SECONDS = 3600.0
STALE_IMPORT_HEARTBEAT_SECONDS = 900.0
MAX_RETAINED_IMPORT_JOBS = 64

_TERMINAL_STATUSES = ("completed", "failed", "cancelled")


def _as_iso(dt: datetime | None) -> str:
    if dt is None:
        return datetime.now(UTC).isoformat()
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC).isoformat()
    return dt.astimezone(UTC).isoformat()


@dataclass
class _DatasetImportJobRecord:
    job_id: str
    source_type: str
    dataset_name: str
    team_id: str
    created_by_user_id: str
    status: str
    stage: str
    progress_percent: int
    processed_episodes: int
    total_episodes: int
    created_at: str
    updated_at: str
    created_monotonic: float
    cancel_event: threading.Event
    result: ImportDatasetResult | None = None
    error: str | None = None


class DatasetImportJobManager:
    """Thread-safe async HDF5 dataset import job manager backed by PostgreSQL."""

    def __init__(self, *, persist_to_db: bool = True) -> None:
        self._lock = threading.Lock()
        self._persist_to_db = persist_to_db
        self._worker_id = generate_worker_id()
        self._jobs: dict[str, _DatasetImportJobRecord] = {}
        self._cancel_events: dict[str, threading.Event] = {}
        self._executor: ThreadPoolExecutor | None = None
        if persist_to_db:
            dataset_event_hub.register_job_cancel_listener("dataset_import", self._handle_remote_cancel)

    def _handle_remote_cancel(self, job_id: str) -> None:
        with self._lock:
            ev = self._cancel_events.get(job_id)
            if ev is not None:
                ev.set()

    def _get_executor(self) -> ThreadPoolExecutor:
        if self._executor is None:
            self._executor = ThreadPoolExecutor(
                max_workers=MAX_CONCURRENT_IMPORT_JOBS,
                thread_name_prefix="rovon-import",
            )
        return self._executor

    @staticmethod
    def _to_status(rec: _DatasetImportJobRecord) -> DatasetImportJobStatus:
        return DatasetImportJobStatus(
            job_id=rec.job_id,
            source_type=rec.source_type,  # type: ignore[arg-type]
            dataset_name=rec.dataset_name,
            team_id=rec.team_id,
            status=rec.status,  # type: ignore[arg-type]
            stage=rec.stage,
            progress_percent=rec.progress_percent,
            processed_episodes=rec.processed_episodes,
            total_episodes=rec.total_episodes,
            result=rec.result,
            error=rec.error,
            created_at=rec.created_at,
            updated_at=rec.updated_at,
        )

    @staticmethod
    def _row_to_status(row: DatasetImportJob) -> DatasetImportJobStatus:
        result = ImportDatasetResult.model_validate(row.result_json) if row.result_json else None
        return DatasetImportJobStatus(
            job_id=row.id,
            source_type=row.source_type,  # type: ignore[arg-type]
            dataset_name=row.dataset_name,
            team_id=str(row.team_id),
            status=row.status,  # type: ignore[arg-type]
            stage=row.stage,
            progress_percent=int(row.progress_percent),
            processed_episodes=int(row.processed_episodes),
            total_episodes=int(row.total_episodes),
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
            and (now_mono - rec.created_monotonic) > IMPORT_JOB_TTL_SECONDS
        ]
        for jid in expired:
            self._jobs.pop(jid, None)

        while len(self._jobs) >= MAX_RETAINED_IMPORT_JOBS:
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
        """Mark stale-heartbeat import jobs as ``failed`` without deleting healthy workers."""
        if not self._persist_to_db:
            return 0
        now = datetime.now(UTC)
        cutoff = now - timedelta(seconds=STALE_IMPORT_HEARTBEAT_SECONDS)
        count = 0

        def _sweep(db: Session) -> None:
            nonlocal count
            stale_rows = list(
                db.scalars(
                    select(DatasetImportJob).where(
                        DatasetImportJob.status.in_(("queued", "running")),
                        DatasetImportJob.heartbeat_at < cutoff,
                    )
                ).all()
            )
            for row in stale_rows:
                row.status = "failed"
                row.stage = "failed"
                row.error = row.error or "Worker heartbeat timed out."
                row.finished_at = now
                row.updated_at = now
                row.expires_at = row.expires_at or (now + timedelta(seconds=IMPORT_JOB_TTL_SECONDS))
                count += 1

        if session is not None:
            _sweep(session)
        else:
            with get_session() as db:
                _sweep(db)
        return count

    def _assert_name_available(self, db: Session, team_id: uuid.UUID, dataset_name: str) -> None:
        existing = db.scalar(
            select(Dataset.id).where(Dataset.team_id == team_id, Dataset.name == dataset_name)
        )
        if existing is not None:
            raise DatasetConflictError(
                f"Dataset '{dataset_name}' already exists in this team. Provide a different dataset name."
            )

    def _enqueue_job(
        self,
        *,
        source_type: str,
        dataset_name: str,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        episode_files: list[Path],
        options: Hdf5ImportOptions | McapImportOptions,
        staging_dir: Path,
        target_datasets_dir: Path,
        session: Session | None = None,
    ) -> DatasetImportJobStatus:
        job_id = uuid.uuid4().hex
        now = datetime.now(UTC)
        now_iso = now.isoformat()
        cancel_event = threading.Event()
        total_eps = len(episode_files)

        def _dispatch() -> None:
            with self._lock:
                self._cancel_events[job_id] = cancel_event
            self._get_executor().submit(
                self._run_job,
                job_id=job_id,
                source_type=source_type,
                dataset_name=dataset_name,
                team_id=team_id,
                created_by=created_by,
                episode_files=episode_files,
                options=options,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                cancel_event=cancel_event,
            )

        if self._persist_to_db:
            row = DatasetImportJob(
                id=job_id,
                team_id=team_id,
                created_by=created_by,
                source_type=source_type,
                dataset_name=dataset_name,
                status="queued",
                stage="queued",
                progress_percent=0,
                processed_episodes=0,
                total_episodes=total_eps,
                cancel_requested=False,
                worker_id=self._worker_id,
                heartbeat_at=now,
                expires_at=now + timedelta(seconds=IMPORT_JOB_TTL_SECONDS),
                created_at=now,
                updated_at=now,
            )
            if session is not None:
                self._assert_name_available(session, team_id, dataset_name)
                session.add(row)
                session.flush()
                defer_after_commit(session, _dispatch)
            else:
                with get_session() as db:
                    self._assert_name_available(db, team_id, dataset_name)
                    db.add(row)
                _dispatch()
            return self._row_to_status(row)

        rec = _DatasetImportJobRecord(
            job_id=job_id,
            source_type=source_type,
            dataset_name=dataset_name,
            team_id=str(team_id),
            created_by_user_id=str(created_by),
            status="queued",
            stage="queued",
            progress_percent=0,
            processed_episodes=0,
            total_episodes=total_eps,
            created_at=now_iso,
            updated_at=now_iso,
            created_monotonic=time.monotonic(),
            cancel_event=cancel_event,
        )
        with self._lock:
            self._prune_old_jobs_locked()
            self._jobs[job_id] = rec
            self._cancel_events[job_id] = cancel_event
        _dispatch()
        return self._to_status(rec)

    def start_staged_hdf5_job(
        self,
        *,
        staging_dir: Path,
        target_datasets_dir: Path,
        episode_files: list[Path],
        dataset_name: str,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        options: Hdf5ImportOptions,
        source_type: str = "hdf5_files",
        session: Session | None = None,
    ) -> DatasetImportJobStatus:
        """Queue async conversion for already-staged HDF5 files or extracted HDF5 ZIP."""
        final_name = sanitize_dataset_name(dataset_name)
        if not episode_files:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise ImportValidationError("No .hdf5 or .h5 files found for import.")
        try:
            return self._enqueue_job(
                source_type=source_type,
                dataset_name=final_name,
                team_id=team_id,
                created_by=created_by,
                episode_files=episode_files,
                options=options,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                session=session,
            )
        except BaseException:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise

    def start_staged_mcap_job(
        self,
        *,
        staging_dir: Path,
        target_datasets_dir: Path,
        episode_files: list[Path],
        dataset_name: str,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        options: McapImportOptions,
        source_type: str = "mcap_files",
        session: Session | None = None,
    ) -> DatasetImportJobStatus:
        """Queue async conversion for already-staged MCAP files."""
        final_name = sanitize_dataset_name(dataset_name)
        if not episode_files:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise ImportValidationError("No .mcap files found for import.")
        try:
            return self._enqueue_job(
                source_type=source_type,
                dataset_name=final_name,
                team_id=team_id,
                created_by=created_by,
                episode_files=episode_files,
                options=options,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                session=session,
            )
        except BaseException:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise

    def start_local_mcap_job(
        self,
        *,
        source_path: str,
        dataset_name: str | None,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        options: McapImportOptions,
        datasets_dir: Path | None = None,
        session: Session | None = None,
    ) -> DatasetImportJobStatus:
        """Validate local path security upfront and queue async MCAP conversion."""
        resolved_source, target_datasets_dir = resolve_and_validate_local_import_source(
            source_path,
            datasets_dir=datasets_dir,
            allow_file=True,
        )
        episode_files = discover_mcap_episode_files(resolved_source)
        fallback_name = (
            resolved_source.stem if resolved_source.is_file() else resolved_source.name
        )
        final_name = sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else fallback_name
        )
        _, staging_dir = create_import_staging_dir(target_datasets_dir)
        try:
            return self._enqueue_job(
                source_type="mcap_local",
                dataset_name=final_name,
                team_id=team_id,
                created_by=created_by,
                episode_files=episode_files,
                options=options,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                session=session,
            )
        except BaseException:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise

    def start_local_hdf5_job(
        self,
        *,
        source_path: str,
        dataset_name: str | None,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        options: Hdf5ImportOptions,
        datasets_dir: Path | None = None,
        session: Session | None = None,
    ) -> DatasetImportJobStatus:
        """Validate local path security upfront and queue async HDF5 conversion."""
        resolved_source, target_datasets_dir = resolve_and_validate_local_import_source(
            source_path,
            datasets_dir=datasets_dir,
            allow_file=True,
        )
        episode_files = discover_hdf5_episode_files(resolved_source)
        fallback_name = (
            resolved_source.stem if resolved_source.is_file() else resolved_source.name
        )
        final_name = sanitize_dataset_name(
            dataset_name if dataset_name and dataset_name.strip() else fallback_name
        )
        _, staging_dir = create_import_staging_dir(target_datasets_dir)
        try:
            return self._enqueue_job(
                source_type="hdf5_local",
                dataset_name=final_name,
                team_id=team_id,
                created_by=created_by,
                episode_files=episode_files,
                options=options,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                session=session,
            )
        except BaseException:
            shutil.rmtree(staging_dir, ignore_errors=True)
            raise

    def _update_db_state(
        self,
        job_id: str,
        *,
        status: str | None = None,
        stage: str | None = None,
        progress_percent: int | None = None,
        processed_episodes: int | None = None,
        total_episodes: int | None = None,
        result: ImportDatasetResult | None = None,
        error: str | None = None,
        finished: bool = False,
    ) -> bool:
        """Persist job state in a short-lived DB session; returns ``cancel_requested``."""
        if not self._persist_to_db:
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is None:
                    return False
                if status is not None and rec.status not in _TERMINAL_STATUSES:
                    rec.status = status
                if stage is not None:
                    rec.stage = stage
                if progress_percent is not None:
                    rec.progress_percent = progress_percent
                if processed_episodes is not None:
                    rec.processed_episodes = processed_episodes
                if total_episodes is not None:
                    rec.total_episodes = total_episodes
                if result is not None:
                    rec.result = result
                if error is not None:
                    rec.error = error
                rec.updated_at = datetime.now(UTC).isoformat()
                return rec.cancel_event.is_set()

        now = datetime.now(UTC)
        cancel_req = False
        with get_session() as db:
            row = db.get(DatasetImportJob, job_id)
            if row is None:
                return True
            cancel_req = bool(row.cancel_requested)
            if status is not None and row.status not in _TERMINAL_STATUSES:
                row.status = status
            if stage is not None and row.status not in _TERMINAL_STATUSES:
                row.stage = stage
            elif finished and stage is not None:
                row.stage = stage
            if progress_percent is not None:
                row.progress_percent = progress_percent
            if processed_episodes is not None:
                row.processed_episodes = processed_episodes
            if total_episodes is not None:
                row.total_episodes = total_episodes
            if result is not None:
                row.result_json = result.model_dump()
            if error is not None:
                row.error = error
            row.heartbeat_at = now
            row.updated_at = now
            if finished:
                row.finished_at = now
                row.expires_at = now + timedelta(seconds=IMPORT_JOB_TTL_SECONDS)
        return cancel_req

    def _run_job(
        self,
        *,
        job_id: str,
        source_type: str,
        dataset_name: str,
        team_id: uuid.UUID,
        created_by: uuid.UUID,
        episode_files: list[Path],
        options: Hdf5ImportOptions | McapImportOptions,
        staging_dir: Path,
        target_datasets_dir: Path,
        cancel_event: threading.Event,
    ) -> None:
        uploaded_s3_key: str | None = None
        promoted_dest: Path | None = None
        indexed_ok = False
        try:
            cancel_req = self._update_db_state(
                job_id,
                status="running",
                stage="validating",
                progress_percent=5,
            )
            if cancel_req:
                cancel_event.set()
            check_cancelled(cancel_event)

            converted_root = staging_dir / CONVERTED_SUBDIR_NAME

            def _on_progress(processed: int, total: int) -> None:
                ratio = (processed / float(total)) if total > 0 else 0.0
                pct = 10 + int(ratio * 70)
                if self._update_db_state(
                    job_id,
                    stage="converting_episodes",
                    progress_percent=pct,
                    processed_episodes=processed,
                    total_episodes=total,
                ):
                    cancel_event.set()

            warnings: list[str] = []
            if source_type in ("mcap_files", "mcap_local"):
                assert isinstance(options, McapImportOptions)
                info, episode_rows, subtasks_by_ep, warnings = convert_mcap_to_v3(
                    episode_files,
                    converted_root,
                    options,
                    progress_callback=_on_progress,
                    cancel_event=cancel_event,
                )
            else:
                assert isinstance(options, Hdf5ImportOptions)
                info, episode_rows, subtasks_by_ep = convert_hdf5_to_v3(
                    episode_files,
                    converted_root,
                    options,
                    cancel_event=cancel_event,
                    on_progress=_on_progress,
                )
            check_cancelled(cancel_event)

            final_id = str(uuid.uuid4())
            destination = check_destination_available(target_datasets_dir, final_id, team_id=team_id)
            storage_backend = get_storage_backend()
            storage_bytes: int | None = None
            storage_key: str | None = None
            task_lookup: dict[int, str] | None = None

            self._update_db_state(job_id, stage="uploading_storage", progress_percent=85)
            if storage_backend.backend_name == "s3":
                task_lookup = load_task_lookup(converted_root)
                storage_key = f"{team_id}/{final_id}"
                storage_bytes = storage_backend.upload_directory(
                    converted_root,
                    storage_key,
                    cancel_event=cancel_event,
                )
                uploaded_s3_key = storage_key
            else:
                atomic_promote_from_staging(converted_root, destination, final_id)
                promoted_dest = destination

            if self._update_db_state(job_id, stage="indexing", progress_percent=95):
                cancel_event.set()
            check_cancelled(cancel_event)

            staged = StagedDatasetImport(
                target_datasets_dir=target_datasets_dir,
                destination=destination,
                dataset_id=final_id,
                dataset_name=dataset_name,
                info=info,
                episode_rows=episode_rows,
                storage_bytes=storage_bytes,
                storage_key=storage_key,
                preloaded_task_lookup=task_lookup,
                preloaded_subtasks_by_episode=subtasks_by_ep,
            )
            result = index_staged_dataset_import(
                staged,
                team_id=team_id,
                created_by=created_by,
            )
            if warnings:
                result = result.model_copy(update={"warnings": warnings})
            indexed_ok = True
            self._update_db_state(
                job_id,
                status="completed",
                stage="completed",
                progress_percent=100,
                processed_episodes=len(episode_rows),
                total_episodes=len(episode_rows),
                result=result,
                finished=True,
            )
        except ImportCancelledError:
            self._cleanup_uncommitted(uploaded_s3_key, promoted_dest)
            self._update_db_state(
                job_id,
                status="cancelled",
                stage="cancelled",
                error="Dataset import cancelled.",
                finished=True,
            )
        except (ImportValidationError, DatasetConflictError) as exc:
            if not indexed_ok:
                self._cleanup_uncommitted(uploaded_s3_key, promoted_dest)
            self._update_db_state(
                job_id,
                status="failed",
                stage="failed",
                error=str(exc),
                finished=True,
            )
        except Exception as exc:
            label = "MCAP" if source_type.startswith("mcap_") else "HDF5"
            logger.exception("%s import job %s (%s) failed.", label, job_id, source_type)
            if not indexed_ok:
                self._cleanup_uncommitted(uploaded_s3_key, promoted_dest)
            self._update_db_state(
                job_id,
                status="failed",
                stage="failed",
                error=f"{label} import failed: {exc}",
                finished=True,
            )
        finally:
            with self._lock:
                self._cancel_events.pop(job_id, None)
            shutil.rmtree(staging_dir, ignore_errors=True)

    @staticmethod
    def _cleanup_uncommitted(uploaded_s3_key: str | None, promoted_dest: Path | None) -> None:
        if uploaded_s3_key:
            backend = get_storage_backend()
            if backend.backend_name == "s3":
                try:
                    backend.delete_prefix(uploaded_s3_key)
                except (StorageKeyError, Exception):
                    logger.warning("Failed to clean up S3 prefix %s after import abort.", uploaded_s3_key, exc_info=True)
        if promoted_dest is not None:
            rollback_destination(promoted_dest)

    def get_status(
        self,
        job_id: str,
        *,
        allowed_team_ids: set[uuid.UUID] | None = None,
        requester_user_id: uuid.UUID | None = None,
        admin_team_ids: set[uuid.UUID] | None = None,
        session: Session | None = None,
    ) -> DatasetImportJobStatus | None:
        """Fetch job status enforcing team visibility and creator/admin ownership."""
        if not self._persist_to_db:
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is None:
                    return None
                if allowed_team_ids is not None and uuid.UUID(rec.team_id) not in allowed_team_ids:
                    return None
                if requester_user_id is not None and rec.created_by_user_id != str(requester_user_id):
                    if admin_team_ids is None or uuid.UUID(rec.team_id) not in admin_team_ids:
                        return None
                return self._to_status(rec)

        def _read(db: Session) -> DatasetImportJobStatus | None:
            row = db.get(DatasetImportJob, job_id)
            if row is None:
                return None
            if allowed_team_ids is not None and row.team_id not in allowed_team_ids:
                return None
            if requester_user_id is not None and row.created_by != requester_user_id:
                if admin_team_ids is None or row.team_id not in admin_team_ids:
                    return None
            return self._row_to_status(row)

        if session is not None:
            return _read(session)
        with get_session() as db:
            return _read(db)

    def cancel_job(
        self,
        job_id: str,
        *,
        allowed_team_ids: set[uuid.UUID] | None = None,
        requester_user_id: uuid.UUID | None = None,
        admin_team_ids: set[uuid.UUID] | None = None,
        session: Session | None = None,
    ) -> DatasetImportJobStatus | None:
        """Request cooperative cancellation of an import job (cross-node via PG NOTIFY)."""
        with self._lock:
            ev = self._cancel_events.get(job_id)

        if not self._persist_to_db:
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is None:
                    return None
                if allowed_team_ids is not None and uuid.UUID(rec.team_id) not in allowed_team_ids:
                    return None
                if requester_user_id is not None and rec.created_by_user_id != str(requester_user_id):
                    if admin_team_ids is None or uuid.UUID(rec.team_id) not in admin_team_ids:
                        return None
                rec.cancel_event.set()
                if rec.status not in _TERMINAL_STATUSES:
                    rec.status = "cancelled"
                    rec.stage = "cancelled"
                    rec.error = "Dataset import cancelled."
                    rec.updated_at = datetime.now(UTC).isoformat()
                return self._to_status(rec)

        def _cancel(db: Session) -> DatasetImportJobStatus | None:
            row = db.scalar(
                select(DatasetImportJob).where(DatasetImportJob.id == job_id).with_for_update()
            )
            if row is None:
                return None
            if allowed_team_ids is not None and row.team_id not in allowed_team_ids:
                return None
            if requester_user_id is not None and row.created_by != requester_user_id:
                if admin_team_ids is None or row.team_id not in admin_team_ids:
                    return None
            if row.status in _TERMINAL_STATUSES:
                return self._row_to_status(row)
            row.cancel_requested = True
            row.status = "cancelled"
            row.stage = "cancelled"
            row.error = "Dataset import cancelled."
            now = datetime.now(UTC)
            row.updated_at = now
            row.finished_at = now
            row.expires_at = now + timedelta(seconds=IMPORT_JOB_TTL_SECONDS)
            emit_job_cancel_in_tx(db, job_kind="dataset_import", job_id=job_id)
            if ev is not None:
                ev.set()
            return self._row_to_status(row)

        if session is not None:
            return _cancel(session)
        with get_session() as db:
            return _cancel(db)

    def shutdown(self) -> None:
        with self._lock:
            for ev in self._cancel_events.values():
                ev.set()
            executor = self._executor
            self._executor = None
        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)


dataset_import_job_manager = DatasetImportJobManager()
atexit.register(dataset_import_job_manager.shutdown)
