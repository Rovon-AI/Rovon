"""HTTP API routes for workspace bootstrap, dataset management, import/export, and SSE."""

from __future__ import annotations

import asyncio
import json
import shutil
import threading
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import suppress
from pathlib import Path
from typing import TypeVar

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.types import Receive, Scope, Send

from .auth import AuthenticatedContext, require_authenticated_context, require_authenticated_user
from .authorization import (
    AuthorizedDatasetContext,
    authorize_dataset_access_short_lived,
    authorize_dataset_access_with_team_short_lived,
    authorize_team_access,
    build_scoped_actor_id,
    require_dataset_permission,
    run_with_short_lived_db,
    verify_sse_dataset_access_short_lived,
)
from .database import Dataset, TeamMember, User, get_db
from .dataset_import_jobs import dataset_import_job_manager
from .editor import EditNotFoundError, EditValidationError
from .editor_reset import ResetOptions, preview_reset_dataset, reset_dataset
from .export_jobs import ExportJobNotReadyError, export_job_manager
from .export_limits import (
    ExportFormat,
    ExportSizeLimitExceededError,
    Hdf5ImageCompression,
    estimate_export_size,
)
from .exporter import ExportNotFoundError, ExportValidationError, export_dataset_zip
from .hdf5_importer import Hdf5ImportOptions, discover_hdf5_episode_files
from .importer import (
    ZIP_UPLOAD_FILENAME,
    DatasetConflictError,
    ImportCancelledError,
    ImportValidationError,
    StagedDatasetImport,
    create_import_staging_dir,
    extract_zip_to_staging_and_detect_hdf5,
    index_staged_dataset_import,
    prepare_local_dataset_import,
    prepare_staged_zip_import,
    promote_extracted_lerobot_dataset,
)
from .models import (
    DatasetSummary,
    DeleteDatasetResponse,
    ExportEstimateResponse,
    ExportJobCreateRequest,
    ExportJobStatus,
    ImportDatasetResult,
    LocalImportRequest,
    MoveDatasetRequest,
    ResetDatasetPreviewResponse,
    ResetDatasetRequest,
    ResetDatasetResult,
    ScanResult,
    WorkspaceBootstrapResponse,
)
from .presence import leave_dataset_presence
from .realtime import SSE_HEARTBEAT_INTERVAL_S, dataset_event_hub
from .router_common import (
    CLIENT_CLOSED_REQUEST_STATUS,
    DISCONNECT_POLL_INTERVAL_S,
    get_actor_id,
)
from .scanner import scan_datasets
from .services import (
    DEFAULT_EPISODE_PAGE_LIMIT,
    MAX_EPISODE_PAGE_LIMIT,
    get_workspace_bootstrap,
    list_datasets,
)
from .storage_backend import get_storage_backend
from .storage_s3 import RangeNotSatisfiableError, S3StorageBackend
from .storage_s3_profiles import build_content_disposition
from .team_router import _raise_team_http_error
from .teams import (
    TeamConflictError,
    TeamNotFoundError,
    TeamPermissionError,
    TeamValidationError,
    delete_dataset,
    move_dataset_to_team,
    resolve_import_target_team,
)
from .upload_stream import stream_multipart_zip_to_staging

router = APIRouter()
_T = TypeVar("_T")


async def _watch_client_disconnect(
    request: Request,
    cancel_event: threading.Event,
) -> None:
    """Set ``cancel_event`` promptly if the client closes the connection mid-import."""
    try:
        while not cancel_event.is_set():
            if await request.is_disconnected():
                cancel_event.set()
                return
            await asyncio.sleep(DISCONNECT_POLL_INTERVAL_S)
    except asyncio.CancelledError:
        return


async def _run_cancellable_in_threadpool(
    request: Request,
    fn: Callable[..., _T],
    *args: object,
    **kwargs: object,
) -> _T:
    """Execute blocking Phase 2 import work in the worker pool while watching for disconnect."""
    cancel_event = threading.Event()
    watcher = asyncio.create_task(_watch_client_disconnect(request, cancel_event))
    try:
        return await run_in_threadpool(
            fn,
            *args,
            cancel_event=cancel_event,
            **kwargs,
        )
    finally:
        cancel_event.set()
        watcher.cancel()
        with suppress(asyncio.CancelledError):
            await watcher


async def _index_staged_dataset(
    app: FastAPI,
    staged: StagedDatasetImport,
    *,
    team_id: uuid.UUID,
    created_by: uuid.UUID,
) -> ImportDatasetResult:
    """Persist validated metadata with a short-lived DB session opened only after validation.

    Why defer session checkout: opening PostgreSQL connections only for the final upsert
    prevents pool exhaustion and long table/row locks during multi-GB ZIP extraction.
    """
    override = app.dependency_overrides.get(get_db)
    if override is None:
        return await run_in_threadpool(
            index_staged_dataset_import,
            staged,
            team_id=team_id,
            created_by=created_by,
        )

    db_gen = override()
    session = next(db_gen)
    try:
        result = index_staged_dataset_import(
            staged,
            session=session,
            team_id=team_id,
            created_by=created_by,
        )
    except BaseException as exc:
        try:
            db_gen.throw(exc)
        except StopIteration:
            pass
        raise
    else:
        try:
            next(db_gen)
        except StopIteration:
            pass
        return result


async def _resolve_import_team_short_lived(
    app: FastAPI,
    user: User,
    requested_team_id: str | None,
) -> uuid.UUID:
    """Resolve and authorize the destination team for an import request without holding a DB session."""
    user_id = user.id

    def _resolve(db: Session) -> uuid.UUID:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        return resolve_import_target_team(db, fresh_user, requested_team_id).team.id

    return await run_with_short_lived_db(app, _resolve)


@router.post("/scan", response_model=ScanResult)
def post_scan(
    team_id: str | None = Query(default=None),
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> ScanResult:
    """Scan local datasets directory and synchronize PostgreSQL index."""
    if not get_storage_backend().supports_local_scan:
        raise HTTPException(
            status_code=400,
            detail="Local directory scan is not supported when ROVON_STORAGE_BACKEND=s3. Import datasets via the API instead.",
        )
    target_ctx = resolve_import_target_team(db, current_user, team_id, prefer_default=True)
    result = scan_datasets(
        session=db,
        default_team_id=target_ctx.team.id,
        created_by=current_user.id,
    )
    visible_ids = set(
        db.scalars(
            select(Dataset.id)
            .join(TeamMember, TeamMember.team_id == Dataset.team_id)
            .where(TeamMember.user_id == current_user.id)
        ).all()
    )
    filtered_ids = [ds_id for ds_id in result.dataset_ids if ds_id in visible_ids]
    resp = ScanResult(
        datasets_scanned=len(filtered_ids),
        episodes_indexed=result.episodes_indexed,
        dataset_ids=filtered_ids,
        errors=result.errors,
    )
    db.commit()
    return resp


@router.get("/workspace/bootstrap", response_model=WorkspaceBootstrapResponse)
def get_bootstrap_workspace(
    dataset_id: str | None = Query(default=None),
    team_id: str | None = Query(default=None),
    limit: int = Query(default=DEFAULT_EPISODE_PAGE_LIMIT, ge=1, le=MAX_EPISODE_PAGE_LIMIT),
    include_deleted: bool = Query(default=True),
    current_user: User = Depends(require_authenticated_user),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> WorkspaceBootstrapResponse:
    """Fetch teams, team-scoped datasets, and first episode detail in one roundtrip."""
    return get_workspace_bootstrap(
        dataset_id=dataset_id,
        limit=limit,
        include_deleted=include_deleted,
        actor_id=actor_id,
        team_id=team_id,
        user=current_user,
        session=db,
    )


@router.get("/datasets", response_model=list[DatasetSummary])
def get_datasets(
    team_id: str | None = Query(default=None),
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> list[DatasetSummary]:
    """List indexed LeRobot datasets visible to the authenticated user (optionally filtered by team)."""
    if team_id and team_id.strip():
        auth_ctx = authorize_team_access(db, current_user, team_id.strip(), "can_view")
        return list_datasets(session=db, team_id=auth_ctx.team.id)
    return list_datasets(session=db, user_id=current_user.id)


@router.delete("/datasets/{dataset_id}", response_model=DeleteDatasetResponse)
def delete_dataset_endpoint(
    delete_files: bool = Query(default=True),
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_delete_dataset")),
    db: Session = Depends(get_db),
) -> DeleteDatasetResponse:
    """Delete a dataset from the team (unlinking symlinks safely without deleting link targets)."""
    res = delete_dataset(db, auth_ctx, delete_files=delete_files, defer_storage_cleanup=True)
    db.commit()
    return res


@router.post("/datasets/{dataset_id}/move", response_model=DatasetSummary)
def post_move_dataset(
    payload: MoveDatasetRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_move_dataset")),
    db: Session = Depends(get_db),
) -> DatasetSummary:
    """Move a dataset to another team where the user has import permission."""
    try:
        res = move_dataset_to_team(db, auth_ctx, payload.target_team_id)
        db.commit()
        return res
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@router.post("/datasets/import", response_model=ImportDatasetResult)
async def post_import_dataset(
    request: Request,
    team_id: str | None = Query(default=None),
    async_hdf5: bool = Query(default=False),
    current_user: User = Depends(require_authenticated_user),
) -> ImportDatasetResult | Response:
    """Stream-unpack a LeRobot v3.0+ (or auto-detected ALOHA HDF5) ZIP and index it."""
    resolved_team_id = await _resolve_import_team_short_lived(request.app, current_user, team_id)
    target_datasets_dir, staging_dir = await run_in_threadpool(create_import_staging_dir)
    zip_path = staging_dir / ZIP_UPLOAD_FILENAME
    try:
        try:
            original_filename, dataset_name, form_team_id = await stream_multipart_zip_to_staging(
                request, zip_path
            )
            if form_team_id and form_team_id != str(resolved_team_id):
                resolved_team_id = await _resolve_import_team_short_lived(
                    request.app, current_user, form_team_id
                )
        except BaseException:
            await run_in_threadpool(shutil.rmtree, staging_dir, True)
            raise

        if async_hdf5:
            try:
                extract_dir, detected_name, is_hdf5 = await _run_cancellable_in_threadpool(
                    request,
                    extract_zip_to_staging_and_detect_hdf5,
                    zip_path,
                    staging_dir,
                    original_filename,
                    unlink_source_zip=True,
                )
            except BaseException:
                await run_in_threadpool(shutil.rmtree, staging_dir, True)
                raise

            if is_hdf5:
                episode_files = await run_in_threadpool(discover_hdf5_episode_files, extract_dir)
                final_name = (
                    dataset_name.strip() if dataset_name and dataset_name.strip() else detected_name
                )
                user_id = current_user.id

                def _start_zip_hdf5(db: Session):
                    return dataset_import_job_manager.start_staged_hdf5_job(
                        staging_dir=staging_dir,
                        target_datasets_dir=target_datasets_dir,
                        episode_files=episode_files,
                        dataset_name=final_name,
                        team_id=resolved_team_id,
                        created_by=user_id,
                        options=Hdf5ImportOptions(),
                        source_type="hdf5_zip",
                        session=db,
                    )

                job = await run_with_short_lived_db(request.app, _start_zip_hdf5)
                return JSONResponse(status_code=202, content={"async_job": job.model_dump()})

            # Already extracted LeRobot ZIP: continue validating/promoting from extract_dir.
            staged = await _run_cancellable_in_threadpool(
                request,
                prepare_staged_zip_import,
                zip_path=zip_path,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                original_filename=original_filename,
                dataset_name=dataset_name,
                team_id=resolved_team_id,
                unlink_source_zip=True,
            ) if zip_path.exists() else await _run_cancellable_in_threadpool(
                request,
                promote_extracted_lerobot_dataset,
                extract_dir=extract_dir,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                fallback_name=detected_name,
                dataset_name=dataset_name,
                team_id=resolved_team_id,
            )
        else:
            staged = await _run_cancellable_in_threadpool(
                request,
                prepare_staged_zip_import,
                zip_path=zip_path,
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                original_filename=original_filename,
                dataset_name=dataset_name,
                team_id=resolved_team_id,
                unlink_source_zip=True,
            )
        try:
            return await _index_staged_dataset(
                request.app,
                staged,
                team_id=resolved_team_id,
                created_by=current_user.id,
            )
        except BaseException:
            # Guard the gap between S3 upload completion and index_staged_dataset_import().
            if staged.storage_key:
                backend = get_storage_backend()
                if backend.backend_name == "s3":
                    with suppress(Exception):
                        await run_in_threadpool(backend.delete_prefix, staged.storage_key)
            raise
    except ImportCancelledError:
        return Response(status_code=CLIENT_CLOSED_REQUEST_STATUS)
    except DatasetConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/datasets/import-local", response_model=ImportDatasetResult)
async def post_import_local_dataset(
    payload: LocalImportRequest,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> ImportDatasetResult | Response:
    """Register a local LeRobot v3.0+ dataset directory via symlink or staged copy."""
    resolved_team_id = await _resolve_import_team_short_lived(
        request.app, current_user, payload.team_id
    )
    try:
        staged = await _run_cancellable_in_threadpool(
            request,
            prepare_local_dataset_import,
            source_path=payload.source_path,
            mode=payload.mode,
            dataset_name=payload.dataset_name,
            team_id=resolved_team_id,
        )
        try:
            return await _index_staged_dataset(
                request.app,
                staged,
                team_id=resolved_team_id,
                created_by=current_user.id,
            )
        except BaseException:
            if staged.storage_key:
                backend = get_storage_backend()
                if backend.backend_name == "s3":
                    with suppress(Exception):
                        await run_in_threadpool(backend.delete_prefix, staged.storage_key)
            raise
    except ImportCancelledError:
        return Response(status_code=CLIENT_CLOSED_REQUEST_STATUS)
    except DatasetConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


class _TempDirFileResponse(FileResponse):
    """FileResponse that always removes its temporary staging directory, even on client abort."""

    def __init__(self, *args: object, cleanup_dir: Path, **kwargs: object) -> None:
        super().__init__(*args, **kwargs)  # type: ignore[arg-type]
        self._cleanup_dir = cleanup_dir

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await run_in_threadpool(shutil.rmtree, self._cleanup_dir, ignore_errors=True)


@router.get("/datasets/{dataset_id}/export")
async def get_export_dataset(
    dataset_id: str,
    request: Request,
    episodes_per_shard: int | None = Query(default=None, ge=1, le=10000),
    current_user: User = Depends(require_authenticated_user),
) -> FileResponse:
    """Rebuild a clean LeRobot v3.0+ ZIP reflecting curated edits and stream it.

    Why no Depends(get_db): export_dataset_zip loads a short-lived DB snapshot and closes the
    session before running heavy PyAV re-encoding and ZIP packaging.
    """
    await authorize_dataset_access_short_lived(request.app, current_user, dataset_id, "can_export")
    try:
        temp_dir, zip_path, download_filename = await run_in_threadpool(
            export_dataset_zip,
            dataset_id,
            episodes_per_shard=episodes_per_shard,
        )
    except ExportNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ExportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return _TempDirFileResponse(
        path=zip_path,
        media_type="application/zip",
        filename=download_filename,
        headers={"Cache-Control": "no-store"},
        cleanup_dir=temp_dir,
    )


@router.get("/datasets/{dataset_id}/export/estimate", response_model=ExportEstimateResponse)
def get_export_estimate(
    dataset_id: str,
    export_format: ExportFormat = Query(default="lerobot_v3"),
    hdf5_compression: Hdf5ImageCompression = Query(default="jpeg"),
    jpeg_quality: int = Query(default=90, ge=1, le=100),
    _auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_export")),
    db: Session = Depends(get_db),
) -> ExportEstimateResponse:
    """Estimate export output size and check ROVON_MAX_EXPORT_BYTES + free disk before starting."""
    try:
        data = estimate_export_size(
            dataset_id,
            export_format=export_format,
            hdf5_compression=hdf5_compression,
            jpeg_quality=jpeg_quality,
            session=db,
        )
        return ExportEstimateResponse(**data)
    except ExportNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ExportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/export/jobs", response_model=ExportJobStatus, status_code=202)
def post_start_export_job(
    dataset_id: str,
    payload: ExportJobCreateRequest | None = None,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_export")),
    db: Session = Depends(get_db),
) -> ExportJobStatus:
    """Start an asynchronous sharded export job (LeRobot v3.0 or ALOHA HDF5)."""
    try:
        job = export_job_manager.start_job(
            dataset_id,
            episodes_per_shard=payload.episodes_per_shard if payload else None,
            export_format=payload.export_format if payload else "lerobot_v3",
            hdf5_compression=payload.hdf5_compression if payload else "jpeg",
            jpeg_quality=payload.jpeg_quality if payload else 90,
            created_by_user_id=str(auth_ctx.user.id),
            session=db,
        )
        db.commit()
        return job
    except ExportSizeLimitExceededError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except ExportNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ExportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/datasets/{dataset_id}/export/jobs/{job_id}", response_model=ExportJobStatus)
async def get_export_job_status(
    dataset_id: str,
    job_id: str,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> ExportJobStatus:
    """Poll progress and download readiness of an asynchronous export job."""
    perms = await authorize_dataset_access_short_lived(
        request.app, current_user, dataset_id, "can_export"
    )
    user_id_str = str(current_user.id)

    def _load(db: Session) -> ExportJobStatus | None:
        return export_job_manager.get_status(
            dataset_id,
            job_id,
            requester_user_id=user_id_str,
            allow_team_admin=perms.can_manage_members,
            session=db,
        )

    job_status = await run_with_short_lived_db(request.app, _load)
    if job_status is None:
        raise HTTPException(status_code=404, detail=f"Export job '{job_id}' not found")
    return job_status


@router.post("/datasets/{dataset_id}/export/jobs/{job_id}/cancel", response_model=ExportJobStatus)
async def post_cancel_export_job(
    dataset_id: str,
    job_id: str,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> ExportJobStatus:
    """Cancel an in-flight asynchronous export job (ZIP or Hugging Face)."""
    perms = await authorize_dataset_access_short_lived(
        request.app, current_user, dataset_id, "can_export"
    )
    user_id_str = str(current_user.id)

    def _cancel(db: Session) -> ExportJobStatus | None:
        return export_job_manager.cancel_job(
            dataset_id,
            job_id,
            requester_user_id=user_id_str,
            allow_team_admin=perms.can_manage_members,
            session=db,
        )

    job_status = await run_with_short_lived_db(request.app, _cancel)
    if job_status is None:
        raise HTTPException(status_code=404, detail=f"Export job '{job_id}' not found")
    return job_status


@router.get("/datasets/{dataset_id}/export/jobs/{job_id}/download")
async def download_export_job(
    dataset_id: str,
    job_id: str,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Stream or redirect to the completed ZIP archive produced by an async export job."""
    perms = await authorize_dataset_access_short_lived(
        request.app, current_user, dataset_id, "can_export"
    )
    user_id_str = str(current_user.id)

    def _resolve(db: Session):
        return export_job_manager.get_download_target(
            dataset_id,
            job_id,
            requester_user_id=user_id_str,
            allow_team_admin=perms.can_manage_members,
            session=db,
        )

    try:
        target = await run_with_short_lived_db(request.app, _resolve)
    except ExportJobNotReadyError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if target is None:
        raise HTTPException(status_code=404, detail=f"Export job '{job_id}' not found")

    if target.backend == "s3" and target.artifact_key:
        backend = get_storage_backend()
        if not isinstance(backend, S3StorageBackend):
            raise HTTPException(
                status_code=503,
                detail="Export artifact resides in S3 storage but active backend is not S3.",
            )
        if backend.profile.media_delivery_mode == "presigned":
            url = backend.generate_presigned_get_url(
                target.artifact_key,
                content_type="application/zip",
                download_filename=target.filename,
            )
            return RedirectResponse(
                url=url,
                status_code=302,
                headers={"Cache-Control": "private, no-store"},
            )
        try:
            status_code, headers, body_iter = backend.open_range_stream(
                target.artifact_key,
                request.headers.get("range"),
                content_type="application/zip",
            )
        except RangeNotSatisfiableError as exc:
            raise HTTPException(status_code=416, detail=str(exc)) from exc
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=f"Export job '{job_id}' artifact not found") from exc
        headers["Cache-Control"] = "no-store"
        headers["Content-Disposition"] = build_content_disposition(target.filename)
        return StreamingResponse(body_iter, status_code=status_code, headers=headers)

    assert target.local_path is not None
    return FileResponse(
        path=target.local_path,
        media_type="application/zip",
        filename=target.filename,
        headers={"Cache-Control": "no-store"},
    )


@router.get("/datasets/{dataset_id}/events")
async def stream_dataset_events(
    dataset_id: str,
    request: Request,
    max_events: int | None = Query(default=None, ge=1, le=100),
    actor_id: str | None = Query(default=None),
    auth_ctx: AuthenticatedContext = Depends(require_authenticated_context),
) -> StreamingResponse:
    """Stream real-time dataset mutation notifications over Server-Sent Events (SSE).

    Why no Depends(get_db): keeping a DB session open for the lifetime of an SSE stream
    would exhaust PostgreSQL connection pools under many concurrent clients. Instead, each
    stream re-verifies membership and session validity on access-change signals, before
    emitting mutation payloads, and on every heartbeat interval.
    """
    user_id = auth_ctx.user.id
    session_id = auth_ctx.session.id
    scoped_actor_id = (
        build_scoped_actor_id(user_id, actor_id) if actor_id and actor_id.strip() else None
    )
    team_id, initial_perms = await authorize_dataset_access_with_team_short_lived(
        request.app, auth_ctx.user, dataset_id, "can_view"
    )

    entry = dataset_event_hub.register(
        dataset_id,
        user_id=str(user_id),
        team_id=str(team_id),
        session_id=str(session_id),
        actor_id=scoped_actor_id,
    )
    _, queue = entry

    async def _check_access() -> tuple[bool, bool]:
        return await verify_sse_dataset_access_short_lived(
            request.app,
            user_id=user_id,
            session_id=session_id,
            dataset_id=dataset_id,
        )

    async def _event_stream() -> AsyncIterator[str]:
        sent_events = 0
        last_can_edit = bool(initial_perms.can_edit)
        try:
            yield ": connected\n\n"
            while max_events is None or sent_events < max_events:
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=SSE_HEARTBEAT_INTERVAL_S)
                    still_view, current_can_edit = await _check_access()
                    if not still_view:
                        yield (
                            "event: access_revoked\n"
                            f"data: {json.dumps({'type': 'access_revoked', 'dataset_id': dataset_id}, separators=(',', ':'))}\n\n"
                        )
                        break
                    if current_can_edit != last_can_edit:
                        last_can_edit = current_can_edit
                        yield (
                            "event: permissions_changed\n"
                            f"data: {json.dumps({'type': 'permissions_changed', 'dataset_id': dataset_id, 'can_edit': current_can_edit}, separators=(',', ':'))}\n\n"
                        )
                    if event.get("type") == "access_changed":
                        continue
                    event_type = str(event.get("type") or "dataset_mutated")
                    if event_type == "presence_changed":
                        yield f"event: {event_type}\ndata: {json.dumps(event, separators=(',', ':'))}\n\n"
                    else:
                        yield f"event: dataset_mutated\ndata: {json.dumps(event, separators=(',', ':'))}\n\n"
                    sent_events += 1
                except TimeoutError:
                    if await request.is_disconnected():
                        break
                    still_view, current_can_edit = await _check_access()
                    if not still_view:
                        yield (
                            "event: access_revoked\n"
                            f"data: {json.dumps({'type': 'access_revoked', 'dataset_id': dataset_id}, separators=(',', ':'))}\n\n"
                        )
                        break
                    if current_can_edit != last_can_edit:
                        last_can_edit = current_can_edit
                        yield (
                            "event: permissions_changed\n"
                            f"data: {json.dumps({'type': 'permissions_changed', 'dataset_id': dataset_id, 'can_edit': current_can_edit}, separators=(',', ':'))}\n\n"
                        )
                    yield ": ping\n\n"
        finally:
            dataset_event_hub.unregister(dataset_id, entry)
            if scoped_actor_id is not None and not dataset_event_hub.has_actor(
                dataset_id, scoped_actor_id
            ):
                with suppress(Exception):
                    # Grace window prevents a delayed disconnect on App Server A from wiping
                    # an active presence row recently heartbeated on App Server B.
                    await run_with_short_lived_db(
                        request.app,
                        leave_dataset_presence,
                        dataset_id=dataset_id,
                        actor_id=scoped_actor_id,
                        min_idle_seconds=5.0,
                    )

    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post(
    "/datasets/{dataset_id}/reset/preview",
    response_model=ResetDatasetPreviewResponse,
)
def post_preview_reset_dataset(
    dataset_id: str,
    payload: ResetDatasetRequest,
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_delete_dataset")),
    db: Session = Depends(get_db),
) -> ResetDatasetPreviewResponse:
    """Preview impact counts before executing a non-undoable dataset-wide reset."""
    options = ResetOptions(
        reset_structure=payload.reset_structure,
        reset_trim=payload.reset_trim,
        reset_task=payload.reset_task,
        reset_subtasks=payload.reset_subtasks,
        reset_deleted=payload.reset_deleted,
    )
    try:
        return preview_reset_dataset(dataset_id, options, session=db)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/reset", response_model=ResetDatasetResult)
def post_reset_dataset(
    dataset_id: str,
    payload: ResetDatasetRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_delete_dataset")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> ResetDatasetResult:
    """Force-reset an entire dataset back toward import state and clear all edit history."""
    options = ResetOptions(
        reset_structure=payload.reset_structure,
        reset_trim=payload.reset_trim,
        reset_task=payload.reset_task,
        reset_subtasks=payload.reset_subtasks,
        reset_deleted=payload.reset_deleted,
    )
    try:
        res = reset_dataset(
            dataset_id,
            options,
            actor_id=actor_id,
            editor_user_id=auth_ctx.user.id,
            session=db,
        )
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
