"""Background sharded dataset export job manager backed by PostgreSQL + S3/local artifacts."""

from __future__ import annotations

import atexit
import logging
import shutil
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote

from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import Dataset, ExportJob, get_session
from .export_artifacts import (
    delete_export_artifact,
    generate_worker_id,
    get_local_export_file_path,
    store_export_zip_artifact,
)
from .export_limits import (
    ExportFormat,
    ExportSizeLimitExceededError,
    Hdf5ImageCompression,
    estimate_export_size,
)
from .exporter import export_dataset_directory, export_dataset_zip, validate_exportable_dataset
from .hdf5_exporter import Hdf5ExportOptions, export_dataset_hdf5_zip
from .hdf5_schema import DEFAULT_HDF5_JPEG_QUALITY
from .hf_client import build_dataset_card_markdown, push_dataset_directory_to_hf
from .hf_crypto import sanitize_hf_error
from .models import ExportJobStatus
from .realtime import dataset_event_hub, emit_job_cancel_in_tx
from .tx_hooks import defer_after_commit

logger = logging.getLogger(__name__)

MAX_CONCURRENT_EXPORT_JOBS = 2
EXPORT_JOB_TTL_SECONDS = 3600.0
STALE_EXPORT_HEARTBEAT_SECONDS = 900.0  # 15 minutes
MAX_RETAINED_EXPORT_JOBS = 64

_TERMINAL_STATUSES = ("completed", "failed", "cancelled")


class ExportJobNotReadyError(RuntimeError):
    """Raised when attempting to download an export job before completion."""


class ExportCancelledError(RuntimeError):
    """Raised when an export job is cancelled before completion."""


@dataclass(frozen=True, slots=True)
class ExportDownloadArtifact:
    """Resolved export ZIP download target (local file or S3 key)."""

    backend: str  # "local" | "s3"
    filename: str
    local_path: Path | None = None
    artifact_key: str | None = None


@dataclass
class _ExportJobRecord:
    """In-process state for fast unit tests or active worker cancellation tracking."""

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
    export_format: ExportFormat = "lerobot_v3"
    hdf5_compression: Hdf5ImageCompression | None = None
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
    if stage == "writing_hdf5":
        return 5 + int(ratio * 87)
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


def _try_parse_uuid(raw: str | None) -> uuid.UUID | None:
    if not raw:
        return None
    try:
        return uuid.UUID(raw)
    except (ValueError, AttributeError):
        return None


def _as_iso(dt: datetime | None) -> str:
    if dt is None:
        return datetime.now(UTC).isoformat()
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC).isoformat()
    return dt.astimezone(UTC).isoformat()


class ExportJobManager:
    """Thread-safe async export job manager with PostgreSQL persistence and artifact storage.

    Long export/upload work NEVER holds an open DB transaction; each state transition
    uses a short-lived ``get_session()`` call.
    """

    def __init__(self, *, persist_to_db: bool = True) -> None:
        self._lock = threading.Lock()
        self._persist_to_db = persist_to_db
        self._worker_id = generate_worker_id()
        # Tracks active in-process cancel_events (and full records when persist_to_db=False).
        self._jobs: dict[str, _ExportJobRecord] = {}
        self._cancel_events: dict[str, threading.Event] = {}
        self._executor: ThreadPoolExecutor | None = None
        if persist_to_db:
            dataset_event_hub.register_job_cancel_listener("export", self._handle_remote_cancel)

    def _handle_remote_cancel(self, job_id: str) -> None:
        with self._lock:
            ev = self._cancel_events.get(job_id)
            if ev is not None:
                ev.set()

    @property
    def worker_id(self) -> str:
        return self._worker_id

    def _get_executor(self) -> ThreadPoolExecutor:
        if self._executor is None:
            self._executor = ThreadPoolExecutor(
                max_workers=MAX_CONCURRENT_EXPORT_JOBS,
                thread_name_prefix="rovon-export",
            )
        return self._executor

    @staticmethod
    def _build_download_url(dataset_id: str, job_id: str) -> str:
        return f"/api/datasets/{quote(dataset_id, safe='')}/export/jobs/{job_id}/download"

    def _to_status(self, rec: _ExportJobRecord) -> ExportJobStatus:
        download_url = (
            self._build_download_url(rec.dataset_id, rec.job_id)
            if rec.target == "zip" and rec.status == "completed" and rec.zip_path is not None
            else None
        )
        return ExportJobStatus(
            job_id=rec.job_id,
            dataset_id=rec.dataset_id,
            target=rec.target,  # type: ignore[arg-type]
            export_format=rec.export_format,
            hdf5_compression=rec.hdf5_compression,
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

    def _row_to_status(self, row: ExportJob) -> ExportJobStatus:
        has_artifact = bool(row.artifact_backend and row.artifact_key)
        download_url = (
            self._build_download_url(row.dataset_id, row.id)
            if row.target == "zip" and row.status == "completed" and has_artifact
            else None
        )
        return ExportJobStatus(
            job_id=row.id,
            dataset_id=row.dataset_id,
            target=row.target,  # type: ignore[arg-type]
            export_format=(row.export_format or "lerobot_v3"),  # type: ignore[arg-type]
            hdf5_compression=row.hdf5_compression,  # type: ignore[arg-type]
            status=row.status,  # type: ignore[arg-type]
            stage=row.stage,
            progress_percent=int(row.progress_percent),
            processed_episodes=int(row.processed_episodes),
            total_episodes=int(row.total_episodes),
            total_shards=int(row.total_shards),
            download_url=download_url,
            hf_repo_id=row.hf_repo_id,
            hf_repo_url=row.hf_repo_url,
            hf_commit_url=row.hf_commit_url,
            hf_pr_url=row.hf_pr_url,
            error=row.error,
            created_at=_as_iso(row.created_at),
            updated_at=_as_iso(row.updated_at),
        )

    def _prune_old_jobs_locked(self) -> list[Path]:
        now_mono = time.monotonic()
        dirs_to_remove: list[Path] = []
        expired_ids = [
            jid
            for jid, rec in self._jobs.items()
            if rec.status in _TERMINAL_STATUSES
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
                    if rec.status in _TERMINAL_STATUSES
                ),
                None,
            )
            if oldest_finished is None:
                break
            removed = self._jobs.pop(oldest_finished)
            if removed.temp_dir is not None:
                dirs_to_remove.append(removed.temp_dir)

        return dirs_to_remove

    def sweep_stale_and_expired_jobs(self, *, session: Session | None = None) -> tuple[int, int]:
        """Mark stale-heartbeat jobs as ``failed`` and delete expired artifacts idempotently.

        Returns ``(stale_failed_count, expired_artifacts_cleaned)``.
        Never deletes healthy running jobs belonging to other workers.
        """
        if not self._persist_to_db:
            return 0, 0

        now = datetime.now(UTC)
        stale_cutoff = now - timedelta(seconds=STALE_EXPORT_HEARTBEAT_SECONDS)
        stale_count = 0
        artifacts_to_delete: list[tuple[str | None, str | None]] = []

        def _sweep(db: Session) -> None:
            nonlocal stale_count
            stale_rows = list(
                db.scalars(
                    select(ExportJob).where(
                        ExportJob.status.in_(("queued", "running")),
                        ExportJob.heartbeat_at < stale_cutoff,
                    )
                ).all()
            )
            for row in stale_rows:
                row.status = "failed"
                row.stage = "failed"
                row.error = row.error or "Worker heartbeat timed out."
                row.finished_at = now
                row.updated_at = now
                row.expires_at = row.expires_at or (now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS))
                if row.artifact_backend and row.artifact_key:
                    artifacts_to_delete.append((row.artifact_backend, row.artifact_key))
                    row.artifact_backend = None
                    row.artifact_key = None
                    row.artifact_size = None
                stale_count += 1

            expired_rows = list(
                db.scalars(
                    select(ExportJob).where(
                        ExportJob.status.in_(_TERMINAL_STATUSES),
                        ExportJob.expires_at.is_not(None),
                        ExportJob.expires_at < now,
                        ExportJob.artifact_key.is_not(None),
                    )
                ).all()
            )
            for row in expired_rows:
                artifacts_to_delete.append((row.artifact_backend, row.artifact_key))
                row.artifact_backend = None
                row.artifact_key = None
                row.artifact_size = None
                row.updated_at = now

        if session is not None:
            _sweep(session)
            session.flush()
        else:
            with get_session() as db:
                _sweep(db)

        cleaned = 0
        for backend_name, key in artifacts_to_delete:
            if delete_export_artifact(backend_name, key):
                cleaned += 1
        return stale_count, cleaned

    def _update_db_row(self, job_id: str, **fields: Any) -> bool:
        """Apply a short-lived state update to ``export_jobs``; returns ``cancel_requested``."""
        now = datetime.now(UTC)
        with get_session() as db:
            row = db.get(ExportJob, job_id)
            if row is None:
                return False
            for k, v in fields.items():
                setattr(row, k, v)
            row.heartbeat_at = now
            row.updated_at = now
            return bool(row.cancel_requested)

    def _run_job_db(
        self,
        job_id: str,
        dataset_id: str,
        episodes_per_shard: int | None,
        *,
        export_format: ExportFormat = "lerobot_v3",
        hdf5_compression: Hdf5ImageCompression = "jpeg",
        jpeg_quality: int = DEFAULT_HDF5_JPEG_QUALITY,
    ) -> None:
        with self._lock:
            cancel_event = self._cancel_events.get(job_id) or threading.Event()
            self._cancel_events[job_id] = cancel_event

        initial_stage = "writing_hdf5" if export_format == "hdf5" else "writing_parquet"
        try:
            if cancel_event.is_set() or self._update_db_row(
                job_id,
                status="running",
                stage=initial_stage,
                progress_percent=5,
            ):
                now = datetime.now(UTC)
                self._update_db_row(
                    job_id,
                    status="cancelled",
                    stage="cancelled",
                    finished_at=now,
                    expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
                )
                return

            last_total_episodes = 0

            def _on_progress(stage: str, processed: int, total: int, total_shards: int) -> None:
                nonlocal last_total_episodes
                last_total_episodes = total
                if cancel_event.is_set():
                    raise ExportCancelledError("Export job cancelled.")
                cancel_req = self._update_db_row(
                    job_id,
                    stage=stage,
                    processed_episodes=processed,
                    total_episodes=total,
                    total_shards=total_shards,
                    progress_percent=_compute_stage_progress(stage, processed, total),
                )
                if cancel_req:
                    cancel_event.set()
                    raise ExportCancelledError("Export job cancelled.")

            temp_dir: Path | None = None
            try:
                if export_format == "hdf5":
                    temp_dir, zip_path, download_filename = export_dataset_hdf5_zip(
                        dataset_id,
                        options=Hdf5ExportOptions(
                            compression=hdf5_compression,
                            jpeg_quality=jpeg_quality,
                        ),
                        on_progress=_on_progress,
                        cancel_event=cancel_event,
                    )
                else:
                    temp_dir, zip_path, download_filename = export_dataset_zip(
                        dataset_id,
                        episodes_per_shard=episodes_per_shard,
                        on_progress=_on_progress,
                    )
                if cancel_event.is_set():
                    raise ExportCancelledError("Export job cancelled.")

                artifact_backend, artifact_key, artifact_size = store_export_zip_artifact(
                    job_id, zip_path, download_filename
                )
            finally:
                if temp_dir is not None:
                    shutil.rmtree(temp_dir, ignore_errors=True)

            if cancel_event.is_set():
                delete_export_artifact(artifact_backend, artifact_key)
                raise ExportCancelledError("Export job cancelled.")

            now = datetime.now(UTC)
            cancel_req = self._update_db_row(
                job_id,
                status="completed",
                stage="completed",
                progress_percent=100,
                processed_episodes=last_total_episodes,
                download_filename=download_filename,
                artifact_backend=artifact_backend,
                artifact_key=artifact_key,
                artifact_size=artifact_size,
                finished_at=now,
                expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
            )
            if cancel_req:
                delete_export_artifact(artifact_backend, artifact_key)
                self._update_db_row(
                    job_id,
                    status="cancelled",
                    stage="cancelled",
                    artifact_backend=None,
                    artifact_key=None,
                    artifact_size=None,
                )
        except ExportCancelledError:
            now = datetime.now(UTC)
            self._update_db_row(
                job_id,
                status="cancelled",
                stage="cancelled",
                finished_at=now,
                expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
            )
        except Exception as exc:
            logger.exception("Async export job %s for dataset '%s' failed", job_id, dataset_id)
            now = datetime.now(UTC)
            self._update_db_row(
                job_id,
                status="failed",
                stage="failed",
                error=str(exc),
                finished_at=now,
                expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
            )
        finally:
            with self._lock:
                self._cancel_events.pop(job_id, None)

    def _run_job_memory(
        self,
        job_id: str,
        dataset_id: str,
        episodes_per_shard: int | None,
        *,
        export_format: ExportFormat = "lerobot_v3",
        hdf5_compression: Hdf5ImageCompression = "jpeg",
        jpeg_quality: int = DEFAULT_HDF5_JPEG_QUALITY,
    ) -> None:
        initial_stage = "writing_hdf5" if export_format == "hdf5" else "writing_parquet"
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
            rec.stage = initial_stage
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
            if export_format == "hdf5":
                temp_dir, zip_path, download_filename = export_dataset_hdf5_zip(
                    dataset_id,
                    options=Hdf5ExportOptions(
                        compression=hdf5_compression,
                        jpeg_quality=jpeg_quality,
                    ),
                    on_progress=_on_progress,
                    cancel_event=cancel_event,
                )
            else:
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
        if self._persist_to_db:
            with self._lock:
                cancel_event = self._cancel_events.get(job_id) or threading.Event()
                self._cancel_events[job_id] = cancel_event
            if cancel_event.is_set() or self._update_db_row(
                job_id,
                status="running",
                stage="writing_parquet",
                progress_percent=5,
            ):
                now = datetime.now(UTC)
                self._update_db_row(
                    job_id,
                    status="cancelled",
                    stage="cancelled",
                    finished_at=now,
                    expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
                )
                with self._lock:
                    self._cancel_events.pop(job_id, None)
                return
        else:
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
            pct = _compute_stage_progress(stage, processed, total)
            if self._persist_to_db:
                cancel_req = self._update_db_row(
                    job_id,
                    stage=stage,
                    processed_episodes=processed,
                    total_episodes=total,
                    total_shards=total_shards,
                    progress_percent=pct,
                )
                if cancel_req:
                    cancel_event.set()
                    raise ExportCancelledError("Export job cancelled.")
            else:
                with self._lock:
                    rec_inner = self._jobs.get(job_id)
                    if rec_inner is None:
                        return
                    rec_inner.stage = stage
                    rec_inner.processed_episodes = processed
                    rec_inner.total_episodes = total
                    rec_inner.total_shards = total_shards
                    rec_inner.progress_percent = pct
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

            if self._persist_to_db:
                now = datetime.now(UTC)
                cancel_req = self._update_db_row(
                    job_id,
                    status="completed",
                    stage="completed",
                    progress_percent=100,
                    processed_episodes=built.total_episodes,
                    hf_repo_url=push_result.repo_url,
                    hf_commit_url=push_result.commit_url,
                    hf_pr_url=push_result.pr_url,
                    finished_at=now,
                    expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
                )
                if cancel_req:
                    self._update_db_row(
                        job_id,
                        status="cancelled",
                        stage="cancelled",
                    )
            else:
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
            if self._persist_to_db:
                now = datetime.now(UTC)
                self._update_db_row(
                    job_id,
                    status="cancelled",
                    stage="cancelled",
                    finished_at=now,
                    expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
                )
            else:
                with self._lock:
                    rec_cancel = self._jobs.get(job_id)
                    if rec_cancel is not None:
                        rec_cancel.status = "cancelled"
                        rec_cancel.stage = "cancelled"
                        rec_cancel.updated_at = datetime.now(UTC).isoformat()
        except Exception as exc:
            safe_error = sanitize_hf_error(str(exc), token)
            logger.warning("Async HF export job %s for dataset '%s' failed: %s", job_id, dataset_id, safe_error)
            if self._persist_to_db:
                now = datetime.now(UTC)
                self._update_db_row(
                    job_id,
                    status="failed",
                    stage="failed",
                    error=safe_error,
                    finished_at=now,
                    expires_at=now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS),
                )
            else:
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
            if self._persist_to_db:
                with self._lock:
                    self._cancel_events.pop(job_id, None)

    def _create_db_row(
        self,
        *,
        job_id: str,
        dataset_id: str,
        target: str,
        active_count: int,
        created_by_user_id: str | None,
        export_format: ExportFormat = "lerobot_v3",
        hdf5_compression: Hdf5ImageCompression | None = None,
        jpeg_quality: int | None = None,
        hf_repo_id: str | None = None,
        session: Session | None = None,
    ) -> ExportJobStatus:
        now = datetime.now(UTC)

        def _insert(db: Session) -> ExportJobStatus:
            ds = db.get(Dataset, dataset_id)
            if ds is None:
                raise RuntimeError(f"Dataset '{dataset_id}' not found when creating export job.")
            row = ExportJob(
                id=job_id,
                dataset_id=dataset_id,
                team_id=ds.team_id,
                created_by=_try_parse_uuid(created_by_user_id),
                target=target,
                export_format=export_format,
                hdf5_compression=hdf5_compression,
                jpeg_quality=jpeg_quality,
                status="queued",
                stage="queued",
                progress_percent=0,
                processed_episodes=0,
                total_episodes=active_count,
                total_shards=0,
                hf_repo_id=hf_repo_id,
                worker_id=self._worker_id,
                heartbeat_at=now,
                created_at=now,
                updated_at=now,
            )
            db.add(row)
            db.flush()
            return self._row_to_status(row)

        if session is not None:
            return _insert(session)
        with get_session() as db:
            return _insert(db)

    def start_job(
        self,
        dataset_id: str,
        *,
        episodes_per_shard: int | None = None,
        export_format: ExportFormat = "lerobot_v3",
        hdf5_compression: Hdf5ImageCompression = "jpeg",
        jpeg_quality: int = DEFAULT_HDF5_JPEG_QUALITY,
        created_by_user_id: str | None = None,
        session: Session | None = None,
    ) -> ExportJobStatus:
        """Validate dataset exportability & size limits synchronously and enqueue background export."""
        active_count = validate_exportable_dataset(dataset_id, session=session)
        estimate = estimate_export_size(
            dataset_id,
            export_format=export_format,
            hdf5_compression=hdf5_compression,
            jpeg_quality=jpeg_quality,
            session=session,
        )
        if estimate["exceeds_limit"] or estimate["exceeds_available_disk"]:
            raise ExportSizeLimitExceededError(
                estimate["limit_error_message"] or "Estimated export size exceeds server limits."
            )

        effective_compression: Hdf5ImageCompression | None = (
            hdf5_compression if export_format == "hdf5" else None
        )
        effective_quality: int | None = jpeg_quality if export_format == "hdf5" and hdf5_compression == "jpeg" else None
        job_id = uuid.uuid4().hex

        if self._persist_to_db:
            self.sweep_stale_and_expired_jobs(session=session)
            status_snapshot = self._create_db_row(
                job_id=job_id,
                dataset_id=dataset_id,
                target="zip",
                active_count=active_count,
                created_by_user_id=created_by_user_id,
                export_format=export_format,
                hdf5_compression=effective_compression,
                jpeg_quality=effective_quality,
                session=session,
            )
            with self._lock:
                self._cancel_events[job_id] = threading.Event()
                executor = self._get_executor()

            def _submit() -> None:
                executor.submit(
                    self._run_job_db,
                    job_id,
                    dataset_id,
                    episodes_per_shard,
                    export_format=export_format,
                    hdf5_compression=hdf5_compression,
                    jpeg_quality=jpeg_quality,
                )

            if session is not None:
                # Defer worker start until commit and discard automatically on rollback.
                defer_after_commit(session, _submit)
            else:
                _submit()
            return status_snapshot

        now_iso = datetime.now(UTC).isoformat()
        record = _ExportJobRecord(
            job_id=job_id,
            dataset_id=dataset_id,
            target="zip",
            export_format=export_format,
            hdf5_compression=effective_compression,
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

        executor.submit(
            self._run_job_memory,
            job_id,
            dataset_id,
            episodes_per_shard,
            export_format=export_format,
            hdf5_compression=hdf5_compression,
            jpeg_quality=jpeg_quality,
        )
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
        job_id = uuid.uuid4().hex

        if self._persist_to_db:
            self.sweep_stale_and_expired_jobs(session=session)
            status_snapshot = self._create_db_row(
                job_id=job_id,
                dataset_id=dataset_id,
                target="huggingface",
                active_count=active_count,
                created_by_user_id=created_by_user_id,
                hf_repo_id=repo_id,
                session=session,
            )
            with self._lock:
                self._cancel_events[job_id] = threading.Event()
                executor = self._get_executor()

            def _submit_hf() -> None:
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

            if session is not None:
                defer_after_commit(session, _submit_hf)
            else:
                _submit_hf()
            return status_snapshot

        now_iso = datetime.now(UTC).isoformat()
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
    def _is_accessible_id(
        owner_id: str | None,
        requester_user_id: str | None,
        allow_team_admin: bool,
        *,
        allow_unowned: bool = False,
    ) -> bool:
        if requester_user_id is None:
            return True
        if owner_id is None:
            # When the creator account was deleted (ON DELETE SET NULL), restrict access to team admins.
            return allow_team_admin or allow_unowned
        return owner_id == requester_user_id or allow_team_admin

    def get_status(
        self,
        dataset_id: str,
        job_id: str,
        *,
        requester_user_id: str | None = None,
        allow_team_admin: bool = False,
        session: Session | None = None,
    ) -> ExportJobStatus | None:
        """Return current status of an export job, or ``None`` if not found/unauthorized."""
        if self._persist_to_db:
            def _load(db: Session) -> ExportJobStatus | None:
                row = db.get(ExportJob, job_id)
                if row is None or row.dataset_id != dataset_id:
                    return None
                owner = str(row.created_by) if row.created_by else None
                if not self._is_accessible_id(owner, requester_user_id, allow_team_admin):
                    return None
                return self._row_to_status(row)

            if session is not None:
                return _load(session)
            with get_session() as db:
                return _load(db)

        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or rec.dataset_id != dataset_id:
                return None
            if not self._is_accessible_id(rec.created_by_user_id, requester_user_id, allow_team_admin):
                return None
            return self._to_status(rec)

    def get_download_target(
        self,
        dataset_id: str,
        job_id: str,
        *,
        requester_user_id: str | None = None,
        allow_team_admin: bool = False,
        session: Session | None = None,
    ) -> ExportDownloadArtifact | None:
        """Resolve completed ZIP artifact descriptor for local FileResponse or S3 delivery."""
        if self._persist_to_db:
            def _resolve(db: Session) -> ExportDownloadArtifact | None:
                row = db.get(ExportJob, job_id)
                if row is None or row.dataset_id != dataset_id:
                    return None
                owner = str(row.created_by) if row.created_by else None
                if not self._is_accessible_id(owner, requester_user_id, allow_team_admin):
                    return None
                if row.status == "failed":
                    raise ExportJobNotReadyError(row.error or "Export job failed.")
                if row.status != "completed" or not row.artifact_backend or not row.artifact_key:
                    raise ExportJobNotReadyError(f"Export job '{job_id}' is not ready ({row.status}).")
                filename = row.download_filename or f"{dataset_id}_exported.zip"
                if row.artifact_backend == "s3":
                    return ExportDownloadArtifact(
                        backend="s3",
                        filename=filename,
                        artifact_key=row.artifact_key,
                    )
                local_path = get_local_export_file_path(row.artifact_key)
                if local_path is None or not local_path.is_file():
                    raise ExportJobNotReadyError(f"Export job '{job_id}' artifact is unavailable.")
                return ExportDownloadArtifact(
                    backend="local",
                    filename=filename,
                    local_path=local_path,
                    artifact_key=row.artifact_key,
                )

            if session is not None:
                return _resolve(session)
            with get_session() as db:
                return _resolve(db)

        artifact = self.get_download_artifact(
            dataset_id,
            job_id,
            requester_user_id=requester_user_id,
            allow_team_admin=allow_team_admin,
        )
        if artifact is None:
            return None
        zip_path, filename = artifact
        return ExportDownloadArtifact(backend="local", filename=filename, local_path=zip_path)

    def get_download_artifact(
        self,
        dataset_id: str,
        job_id: str,
        *,
        requester_user_id: str | None = None,
        allow_team_admin: bool = False,
    ) -> tuple[Path, str] | None:
        """Legacy helper returning ``(zip_path, download_filename)`` for local artifacts."""
        if self._persist_to_db:
            target = self.get_download_target(
                dataset_id,
                job_id,
                requester_user_id=requester_user_id,
                allow_team_admin=allow_team_admin,
            )
            if target is None or target.local_path is None:
                return None
            return target.local_path, target.filename

        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or rec.dataset_id != dataset_id:
                return None
            if not self._is_accessible_id(rec.created_by_user_id, requester_user_id, allow_team_admin):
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
        session: Session | None = None,
    ) -> ExportJobStatus | None:
        """Signal cancellation for an active export job owned by caller or team admin."""
        if self._persist_to_db:
            now = datetime.now(UTC)

            def _cancel(db: Session) -> ExportJobStatus | None:
                row = db.scalar(
                    select(ExportJob).where(ExportJob.id == job_id).with_for_update()
                )
                if row is None or row.dataset_id != dataset_id:
                    return None
                owner = str(row.created_by) if row.created_by else None
                if not self._is_accessible_id(owner, requester_user_id, allow_team_admin):
                    return None
                if row.status in ("completed", "failed", "cancelled"):
                    return self._row_to_status(row)
                row.cancel_requested = True
                if row.status == "queued":
                    row.status = "cancelled"
                    row.stage = "cancelled"
                    row.finished_at = now
                    row.expires_at = now + timedelta(seconds=EXPORT_JOB_TTL_SECONDS)
                row.updated_at = now
                emit_job_cancel_in_tx(db, job_kind="export", job_id=job_id)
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
            if rec is None or rec.dataset_id != dataset_id:
                return None
            if not self._is_accessible_id(rec.created_by_user_id, requester_user_id, allow_team_admin):
                return None
            rec.cancel_event.set()
            if rec.status == "queued":
                rec.status = "cancelled"
                rec.stage = "cancelled"
                rec.updated_at = datetime.now(UTC).isoformat()
            return self._to_status(rec)

    def shutdown(self) -> None:
        """Shut down worker pool and remove any in-memory temporary export directories."""
        with self._lock:
            executor = self._executor
            self._executor = None
            for ev in self._cancel_events.values():
                ev.set()
            self._cancel_events.clear()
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
