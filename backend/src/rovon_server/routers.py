"""HTTP API route handlers for Rovon.

Kept intentionally thin: all Parquet parsing, database queries, curation mutations,
export rebuilding, and HTTP Range calculations live in dedicated service modules.
"""

from __future__ import annotations

import asyncio
import json
import shutil
import threading
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import suppress
from pathlib import Path
from typing import NoReturn, TypeVar

from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.types import Receive, Scope, Send

from .auth import AuthenticatedContext, require_authenticated_context, require_authenticated_user
from .authorization import (
    AuthorizedDatasetContext,
    AuthorizedEpisodeContext,
    authorize_dataset_access,
    authorize_dataset_access_short_lived,
    authorize_dataset_access_with_team_short_lived,
    authorize_episode_access,
    authorize_team_access,
    build_scoped_actor_id,
    require_dataset_permission,
    require_episode_permission,
    run_with_short_lived_db,
    verify_sse_dataset_access_short_lived,
)
from .database import Dataset, TeamMember, User, get_db
from .editor import (
    EditConflictError,
    EditNotFoundError,
    EditValidationError,
    get_history_state,
    merge_episodes,
    redo_edit,
    reorder_episode_clips,
    reset_episode_trim,
    skip_history_conflict,
    split_episode,
    trim_episode,
    undo_edit,
    unmerge_clip,
    update_episode_task,
)
from .export_jobs import ExportJobNotReadyError, export_job_manager
from .exporter import ExportNotFoundError, ExportValidationError, export_dataset_zip
from .importer import (
    ZIP_UPLOAD_FILENAME,
    DatasetConflictError,
    ImportCancelledError,
    ImportValidationError,
    StagedDatasetImport,
    create_import_staging_dir,
    index_staged_dataset_import,
    prepare_local_dataset_import,
    prepare_staged_zip_import,
)
from .models import (
    CuratedEpisodeDetail,
    DatasetSummary,
    DeleteDatasetResponse,
    EditHistoryState,
    EditMutationResult,
    EpisodeStatusResult,
    EpisodeSummary,
    EpisodeTelemetryResponse,
    ExportJobCreateRequest,
    ExportJobStatus,
    ImportDatasetResult,
    LocalImportRequest,
    MergeEpisodesRequest,
    MoveDatasetRequest,
    PaginatedDatasetEpisodesResponse,
    ParquetPreviewResponse,
    ReorderClipsRequest,
    ResolvedDatasetEpisodesResponse,
    ScanResult,
    SkipHistoryConflictRequest,
    SplitEpisodeRequest,
    TrimEpisodeRequest,
    UnmergeClipRequest,
    UpdateTaskRequest,
    WorkspaceBootstrapResponse,
)
from .presence import EpisodeLockedError, leave_dataset_presence
from .realtime import SSE_HEARTBEAT_INTERVAL_S, dataset_event_hub
from .scanner import scan_datasets
from .services import (
    DEFAULT_EPISODE_PAGE_LIMIT,
    MAX_EPISODE_PAGE_LIMIT,
    get_episode_detail,
    get_episode_parquet_preview,
    get_episode_telemetry,
    get_workspace_bootstrap,
    list_datasets,
    list_episodes,
    list_paginated_dataset_episodes,
    list_resolved_dataset_episodes,
    resolve_dataset_sprite_block_specs,
    resolve_dataset_telemetry_block_specs,
    resolve_dataset_video_path,
    resolve_episode_first_frame_target,
    resolve_episode_video_path,
    set_episode_deleted,
)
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
from .telemetry_blocks import (
    TelemetryBlockError,
    compute_telemetry_block_fingerprint,
    get_or_build_telemetry_block,
)
from .upload_stream import stream_multipart_zip_to_staging
from .video_frame import (
    DEFAULT_FRAME_MAX_WIDTH,
    MAX_FRAME_MAX_WIDTH,
    MIN_FRAME_MAX_WIDTH,
    VideoFrameExtractionError,
    extract_video_frame_jpeg,
)
from .video_sprites import (
    SpriteGenerationError,
    compute_sprite_fingerprint,
    get_or_build_sprite_sheet,
)

router = APIRouter(
    prefix="/api",
    tags=["rovon"],
    dependencies=[Depends(require_authenticated_user)],
)

DISCONNECT_POLL_INTERVAL_S = 0.25
CLIENT_CLOSED_REQUEST_STATUS = 499
ACTOR_ID_HEADER = "X-Rovon-Actor-Id"
_T = TypeVar("_T")


def get_actor_id(
    current_user: User = Depends(require_authenticated_user),
    x_rovon_actor_id: str | None = Header(default=None, alias=ACTOR_ID_HEADER),
) -> str:
    """Bind the per-tab client actor identifier to the authenticated user for isolated Undo/Redo."""
    return build_scoped_actor_id(current_user.id, x_rovon_actor_id)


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
    return ScanResult(
        datasets_scanned=len(filtered_ids),
        episodes_indexed=result.episodes_indexed,
        dataset_ids=filtered_ids,
        errors=result.errors,
    )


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
    return delete_dataset(db, auth_ctx, delete_files=delete_files)


@router.post("/datasets/{dataset_id}/move", response_model=DatasetSummary)
def post_move_dataset(
    payload: MoveDatasetRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_move_dataset")),
    db: Session = Depends(get_db),
) -> DatasetSummary:
    """Move a dataset to another team where the user has import permission."""
    try:
        return move_dataset_to_team(db, auth_ctx, payload.target_team_id)
    except (TeamNotFoundError, TeamPermissionError, TeamConflictError, TeamValidationError) as exc:
        _raise_team_http_error(exc)


@router.post("/datasets/import", response_model=ImportDatasetResult)
async def post_import_dataset(
    request: Request,
    team_id: str | None = Query(default=None),
    current_user: User = Depends(require_authenticated_user),
) -> ImportDatasetResult | Response:
    """Stream-unpack a LeRobot v3.0+ ZIP directly onto the dataset volume and index it."""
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
        return await _index_staged_dataset(
            request.app,
            staged,
            team_id=resolved_team_id,
            created_by=current_user.id,
        )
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
        return await _index_staged_dataset(
            request.app,
            staged,
            team_id=resolved_team_id,
            created_by=current_user.id,
        )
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


@router.post("/datasets/{dataset_id}/export/jobs", response_model=ExportJobStatus, status_code=202)
def post_start_export_job(
    dataset_id: str,
    payload: ExportJobCreateRequest | None = None,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_export")),
    db: Session = Depends(get_db),
) -> ExportJobStatus:
    """Start an asynchronous sharded export job for ``dataset_id``."""
    try:
        return export_job_manager.start_job(
            dataset_id,
            episodes_per_shard=payload.episodes_per_shard if payload else None,
            created_by_user_id=str(auth_ctx.user.id),
            session=db,
        )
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
    job_status = export_job_manager.get_status(
        dataset_id,
        job_id,
        requester_user_id=str(current_user.id),
        allow_team_admin=perms.can_manage_members,
    )
    if job_status is None:
        raise HTTPException(status_code=404, detail=f"Export job '{job_id}' not found")
    return job_status


@router.get("/datasets/{dataset_id}/export/jobs/{job_id}/download")
async def download_export_job(
    dataset_id: str,
    job_id: str,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> FileResponse:
    """Stream the completed ZIP archive produced by an asynchronous export job."""
    perms = await authorize_dataset_access_short_lived(
        request.app, current_user, dataset_id, "can_export"
    )
    try:
        artifact = export_job_manager.get_download_artifact(
            dataset_id,
            job_id,
            requester_user_id=str(current_user.id),
            allow_team_admin=perms.can_manage_members,
        )
    except ExportJobNotReadyError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if artifact is None:
        raise HTTPException(status_code=404, detail=f"Export job '{job_id}' not found")

    zip_path, download_filename = artifact
    return FileResponse(
        path=zip_path,
        media_type="application/zip",
        filename=download_filename,
        headers={"Cache-Control": "no-store"},
    )


def _raise_episode_locked_http_error(exc: EpisodeLockedError) -> NoReturn:
    raise HTTPException(
        status_code=423,
        detail={
            "code": "episode_locked",
            "message": exc.message,
            "episode_id": exc.episode_id,
            "locked_by": exc.locked_by.model_dump(),
        },
    ) from exc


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
    team_id, _ = await authorize_dataset_access_with_team_short_lived(
        request.app, auth_ctx.user, dataset_id, "can_view"
    )

    entry = dataset_event_hub.register(
        dataset_id,
        user_id=str(user_id),
        team_id=str(team_id),
        session_id=str(session_id),
    )
    _, queue = entry

    async def _still_authorized() -> bool:
        return await verify_sse_dataset_access_short_lived(
            request.app,
            user_id=user_id,
            session_id=session_id,
            dataset_id=dataset_id,
        )

    async def _event_stream() -> AsyncIterator[str]:
        sent_events = 0
        try:
            yield ": connected\n\n"
            while max_events is None or sent_events < max_events:
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=SSE_HEARTBEAT_INTERVAL_S)
                    if event.get("type") == "access_changed":
                        if not await _still_authorized():
                            yield (
                                "event: access_revoked\n"
                                f"data: {json.dumps({'type': 'access_revoked', 'dataset_id': dataset_id}, separators=(',', ':'))}\n\n"
                            )
                            break
                        continue
                    if not await _still_authorized():
                        yield (
                            "event: access_revoked\n"
                            f"data: {json.dumps({'type': 'access_revoked', 'dataset_id': dataset_id}, separators=(',', ':'))}\n\n"
                        )
                        break
                    event_type = str(event.get("type") or "dataset_mutated")
                    if event_type in ("presence_changed", "team_settings_changed"):
                        yield f"event: {event_type}\ndata: {json.dumps(event, separators=(',', ':'))}\n\n"
                    else:
                        yield f"event: dataset_mutated\ndata: {json.dumps(event, separators=(',', ':'))}\n\n"
                    sent_events += 1
                except TimeoutError:
                    if await request.is_disconnected():
                        break
                    if not await _still_authorized():
                        yield (
                            "event: access_revoked\n"
                            f"data: {json.dumps({'type': 'access_revoked', 'dataset_id': dataset_id}, separators=(',', ':'))}\n\n"
                        )
                        break
                    yield ": ping\n\n"
        finally:
            dataset_event_hub.unregister(dataset_id, entry)
            if scoped_actor_id is not None:
                with suppress(Exception):
                    await run_with_short_lived_db(
                        request.app,
                        leave_dataset_presence,
                        dataset_id=dataset_id,
                        actor_id=scoped_actor_id,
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


@router.get("/datasets/{dataset_id}/episodes", response_model=list[EpisodeSummary])
def get_dataset_episodes(
    dataset_id: str,
    q: str | None = Query(default=None, description="Optional filter on task text or episode index"),
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    db: Session = Depends(get_db),
) -> list[EpisodeSummary]:
    """List curated episodes for a dataset with optional search filtering."""
    episodes = list_episodes(dataset_id=dataset_id, query=q, session=db)
    if episodes is None:
        raise HTTPException(status_code=404, detail=f"Dataset '{dataset_id}' not found")
    return episodes


@router.get(
    "/datasets/{dataset_id}/episodes/page",
    response_model=PaginatedDatasetEpisodesResponse,
)
def get_paginated_dataset_episodes(
    dataset_id: str,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=DEFAULT_EPISODE_PAGE_LIMIT, ge=1, le=MAX_EPISODE_PAGE_LIMIT),
    q: str | None = Query(default=None, description="Optional filter on task text or episode index"),
    include_deleted: bool = Query(default=True),
    include_first_playback: bool = Query(default=False),
    after_sort_key: str | None = Query(default=None),
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> PaginatedDatasetEpisodesResponse:
    """Fetch a paginated slice of curated episodes with keyset cursor & server-side filtering."""
    payload = list_paginated_dataset_episodes(
        dataset_id=dataset_id,
        offset=offset,
        limit=limit,
        query=q,
        include_deleted=include_deleted,
        include_first_playback=include_first_playback,
        after_sort_key=after_sort_key,
        actor_id=actor_id,
        session=db,
    )
    if payload is None:
        raise HTTPException(status_code=404, detail=f"Dataset '{dataset_id}' not found")
    return payload


@router.get(
    "/datasets/{dataset_id}/episodes/resolved",
    response_model=ResolvedDatasetEpisodesResponse,
)
def get_resolved_dataset_episodes(
    dataset_id: str,
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> ResolvedDatasetEpisodesResponse:
    """Fetch all curated episodes and clip coordinates for instant client switching."""
    payload = list_resolved_dataset_episodes(dataset_id=dataset_id, actor_id=actor_id, session=db)
    if payload is None:
        raise HTTPException(status_code=404, detail=f"Dataset '{dataset_id}' not found")
    return payload


@router.get("/datasets/{dataset_id}/history", response_model=EditHistoryState)
def get_dataset_history(
    dataset_id: str,
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditHistoryState:
    """Fetch Undo/Redo history availability for ``dataset_id`` and the requesting actor."""
    try:
        return get_history_state(dataset_id, actor_id=actor_id, session=db)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


def _attach_episode_detail(
    result: EditMutationResult,
    db: Session,
    actor_id: str,
) -> EditMutationResult:
    """Populate ``episode_detail`` in-band without Parquet preview I/O for fast edit roundtrips."""
    if result.selected_episode_id:
        result.episode_detail = get_episode_detail(
            result.selected_episode_id,
            session=db,
            include_preview=False,
            actor_id=actor_id,
        )
    return result


@router.post("/datasets/{dataset_id}/episodes/merge", response_model=EditMutationResult)
def post_merge_episodes(
    dataset_id: str,
    payload: MergeEpisodesRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Concatenate 2+ curated episodes into a single unified episode."""
    try:
        return _attach_episode_detail(
            merge_episodes(
                dataset_id,
                payload.episode_ids,
                expected_versions=payload.expected_versions,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/undo", response_model=EditMutationResult)
def post_undo_edit(
    dataset_id: str,
    episode_id: str | None = Query(default=None),
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Undo the most recent curation operation for ``(dataset_id, actor_id)``."""
    try:
        return _attach_episode_detail(
            undo_edit(
                dataset_id,
                preferred_episode_id=episode_id,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/redo", response_model=EditMutationResult)
def post_redo_edit(
    dataset_id: str,
    episode_id: str | None = Query(default=None),
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Redo the next curation operation for ``(dataset_id, actor_id)``."""
    try:
        return _attach_episode_detail(
            redo_edit(
                dataset_id,
                preferred_episode_id=episode_id,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/history/skip", response_model=EditHistoryState)
def post_skip_history_conflict(
    dataset_id: str,
    payload: SkipHistoryConflictRequest,
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditHistoryState:
    """Discard the top conflicting Undo or Redo entry for ``(dataset_id, actor_id)``."""
    try:
        return skip_history_conflict(
            dataset_id,
            direction=payload.direction,
            actor_id=actor_id,
            session=db,
        )
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/episodes/{episode_id}", response_model=CuratedEpisodeDetail)
def get_episode(
    episode_id: str,
    include_preview: bool = Query(default=True),
    _auth: AuthorizedEpisodeContext = Depends(require_episode_permission("can_view")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> CuratedEpisodeDetail:
    """Fetch curated episode metadata, resolved clips, optional Parquet preview, and history."""
    detail = get_episode_detail(
        episode_id,
        session=db,
        include_preview=include_preview,
        actor_id=actor_id,
    )
    if detail is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return detail


@router.get("/episodes/{episode_id}/preview", response_model=ParquetPreviewResponse)
def get_episode_preview(
    episode_id: str,
    _auth: AuthorizedEpisodeContext = Depends(require_episode_permission("can_view")),
    db: Session = Depends(get_db),
) -> ParquetPreviewResponse:
    """Fetch LRU-cached Parquet preview rows on demand when viewing the Data tab."""
    preview = get_episode_parquet_preview(episode_id, session=db)
    if preview is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return preview


@router.get("/episodes/{episode_id}/telemetry", response_model=EpisodeTelemetryResponse)
def get_episode_telemetry_endpoint(
    episode_id: str,
    _auth: AuthorizedEpisodeContext = Depends(require_episode_permission("can_view")),
    db: Session = Depends(get_db),
) -> EpisodeTelemetryResponse:
    """Fetch LRU-cached state/action telemetry waveforms across a curated episode's clips."""
    telemetry = get_episode_telemetry(episode_id, session=db)
    if telemetry is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return telemetry


@router.patch("/episodes/{episode_id}/trim", response_model=EditMutationResult)
def patch_trim_episode(
    episode_id: str,
    payload: TrimEpisodeRequest,
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Trim a curated episode to inclusive ``[start_frame, end_frame]``."""
    try:
        return _attach_episode_detail(
            trim_episode(
                episode_id,
                payload.start_frame,
                payload.end_frame,
                expected_version=payload.expected_version,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/episodes/{episode_id}/trim/reset", response_model=EditMutationResult)
def post_reset_trim_episode(
    episode_id: str,
    expected_version: int | None = Query(default=None, ge=1),
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Restore each clip in a curated episode to its full underlying source length."""
    try:
        return _attach_episode_detail(
            reset_episode_trim(
                episode_id,
                expected_version=expected_version,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.patch("/episodes/{episode_id}/task", response_model=EditMutationResult)
def patch_update_episode_task(
    episode_id: str,
    payload: UpdateTaskRequest,
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Update the natural-language task instruction for a curated episode."""
    try:
        return _attach_episode_detail(
            update_episode_task(
                episode_id,
                payload.task_text,
                expected_version=payload.expected_version,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/episodes/{episode_id}/split", response_model=EditMutationResult)
def post_split_episode(
    episode_id: str,
    payload: SplitEpisodeRequest,
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Split a curated episode into two consecutive curated episodes at ``split_at_frame``."""
    try:
        return _attach_episode_detail(
            split_episode(
                episode_id,
                payload.split_at_frame,
                expected_version=payload.expected_version,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.patch("/episodes/{episode_id}/clips/reorder", response_model=EditMutationResult)
def patch_reorder_episode_clips(
    episode_id: str,
    payload: ReorderClipsRequest,
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Reorder clips inside a multi-clip curated episode."""
    try:
        return _attach_episode_detail(
            reorder_episode_clips(
                episode_id,
                payload.clip_indices,
                expected_version=payload.expected_version,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/episodes/{episode_id}/clips/unmerge", response_model=EditMutationResult)
def post_unmerge_clip(
    episode_id: str,
    payload: UnmergeClipRequest,
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Extract one clip from a merged episode into a standalone curated episode."""
    try:
        return _attach_episode_detail(
            unmerge_clip(
                episode_id,
                payload.clip_index,
                expected_version=payload.expected_version,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.delete("/episodes/{episode_id}", response_model=EpisodeStatusResult)
def delete_episode(
    episode_id: str,
    expected_version: int | None = Query(default=None, ge=1),
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EpisodeStatusResult:
    """Logically mark a curated episode as deleted (non-destructive; reversible via restore)."""
    try:
        result = set_episode_deleted(
            episode_id,
            is_deleted=True,
            expected_version=expected_version,
            actor_id=actor_id,
            editor_user_id=auth_ctx.user.id,
            session=db,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return result


@router.post("/episodes/{episode_id}/restore", response_model=EpisodeStatusResult)
def restore_episode(
    episode_id: str,
    expected_version: int | None = Query(default=None, ge=1),
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EpisodeStatusResult:
    """Restore a logically deleted curated episode (Undo)."""
    try:
        result = set_episode_deleted(
            episode_id,
            is_deleted=False,
            expected_version=expected_version,
            actor_id=actor_id,
            editor_user_id=auth_ctx.user.id,
            session=db,
        )
    except EpisodeLockedError as exc:
        _raise_episode_locked_http_error(exc)
    except EditConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return result


def _build_video_stream_response(video_path: Path, request: Request) -> Response:
    """Serve an MP4 shard using Starlette FileResponse (zero-copy sendfile + HTTP Range/ETag)."""
    stat_result = video_path.stat()
    file_response = FileResponse(
        path=video_path,
        media_type="video/mp4",
        stat_result=stat_result,
        headers={"Cache-Control": "private, max-age=3600"},
    )
    etag = file_response.headers.get("etag", "")
    if (
        not request.headers.get("range")
        and etag
        and request.headers.get("if-none-match", "").strip() == etag
    ):
        return Response(
            status_code=304,
            headers={
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=3600",
                "ETag": etag,
                "Last-Modified": file_response.headers.get("last-modified", ""),
            },
        )
    return file_response


@router.get("/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}/frame")
async def get_dataset_video_frame(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    request: Request,
    t: float = Query(default=0.0, ge=0.0),
    w: int = Query(default=DEFAULT_FRAME_MAX_WIDTH, ge=MIN_FRAME_MAX_WIDTH, le=MAX_FRAME_MAX_WIDTH),
    fast: bool = Query(default=False),
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a fast still-frame JPEG preview near timestamp ``t`` while the MP4 stream buffers."""
    user_id = current_user.id

    def _authorize_and_resolve(db: Session) -> Path | None:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
        return resolve_dataset_video_path(
            dataset_id, camera_key, chunk_index, file_index, session=db
        )

    video_path = await run_with_short_lived_db(request.app, _authorize_and_resolve)

    if video_path is None or not video_path.is_file():
        raise HTTPException(
            status_code=404,
            detail=(
                f"Video stream not found for dataset '{dataset_id}' camera '{camera_key}' "
                f"(chunk {chunk_index}, file {file_index})"
            ),
        )

    try:
        stat_result = video_path.stat()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="Video shard file is unavailable") from exc

    etag = f'"{stat_result.st_mtime_ns:x}-{stat_result.st_size:x}-{round(t, 3):.3f}-{w}-{int(fast)}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
        )

    try:
        jpeg_bytes = await run_in_threadpool(extract_video_frame_jpeg, video_path, t, w, fast=fast)
    except VideoFrameExtractionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=jpeg_bytes,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
    )


@router.get("/episodes/{episode_id}/frame/{camera_key}")
async def get_episode_fast_frame(
    episode_id: str,
    camera_key: str,
    request: Request,
    w: int = Query(default=DEFAULT_FRAME_MAX_WIDTH, ge=MIN_FRAME_MAX_WIDTH, le=MAX_FRAME_MAX_WIDTH),
    fast: bool = Query(default=True),
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a fast first-frame JPEG for an edited or uncached curated episode."""
    user_id = current_user.id

    def _authorize_and_resolve(db: Session) -> tuple[Path, float] | None:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_episode_access(db, fresh_user, episode_id, "can_view")
        return resolve_episode_first_frame_target(episode_id, camera_key, session=db)

    target = await run_with_short_lived_db(request.app, _authorize_and_resolve)
    if target is None:
        raise HTTPException(
            status_code=404,
            detail=f"Preview frame not found for episode '{episode_id}' camera '{camera_key}'",
        )
    video_path, target_ts = target
    try:
        stat_result = video_path.stat()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="Video shard file is unavailable") from exc

    etag = f'"{stat_result.st_mtime_ns:x}-{stat_result.st_size:x}-{round(target_ts, 3):.3f}-{w}-{int(fast)}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
        )

    try:
        jpeg_bytes = await run_in_threadpool(
            extract_video_frame_jpeg, video_path, target_ts, w, fast=fast
        )
    except VideoFrameExtractionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=jpeg_bytes,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
    )


@router.get("/datasets/{dataset_id}/sprites/{camera_key}/{block_index}")
async def get_dataset_camera_sprite(
    dataset_id: str,
    camera_key: str,
    block_index: int,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a lazy-generated disk-cached 10x10 WebP sprite sheet for 100 source episodes."""
    if block_index < 0:
        raise HTTPException(status_code=404, detail="Sprite block index must be non-negative")

    user_id = current_user.id

    def _authorize_and_resolve(db: Session):
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
        return resolve_dataset_sprite_block_specs(dataset_id, camera_key, block_index, session=db)

    slot_specs = await run_with_short_lived_db(request.app, _authorize_and_resolve)
    if not slot_specs:
        raise HTTPException(
            status_code=404,
            detail=f"Sprite block {block_index} not found for '{dataset_id}' camera '{camera_key}'",
        )

    fingerprint = compute_sprite_fingerprint(slot_specs)
    etag = f'"{fingerprint}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=86400", "ETag": etag},
        )

    try:
        sprite = await run_in_threadpool(
            get_or_build_sprite_sheet,
            dataset_id,
            camera_key,
            block_index,
            slot_specs,
            fingerprint,
        )
    except SpriteGenerationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=sprite.content,
        media_type=sprite.media_type,
        headers={
            "Cache-Control": "private, max-age=86400",
            "ETag": etag,
            "X-Rovon-Sprite-Cols": str(sprite.cols),
            "X-Rovon-Sprite-Rows": str(sprite.rows),
            "X-Rovon-Sprite-Tile-Width": str(sprite.tile_width),
            "X-Rovon-Sprite-Tile-Height": str(sprite.tile_height),
        },
    )


@router.get("/datasets/{dataset_id}/telemetry/blocks/{block_index}")
async def get_dataset_telemetry_block(
    dataset_id: str,
    block_index: int,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a lazy-generated disk-cached TLB1 binary telemetry block for 100 episodes."""
    if block_index < 0:
        raise HTTPException(status_code=404, detail="Telemetry block index must be non-negative")

    user_id = current_user.id

    def _authorize_and_resolve(db: Session):
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
        return resolve_dataset_telemetry_block_specs(dataset_id, block_index, session=db)

    resolved = await run_with_short_lived_db(request.app, _authorize_and_resolve)
    if resolved is None or not resolved.slot_specs:
        raise HTTPException(
            status_code=404,
            detail=f"Telemetry block {block_index} not found for dataset '{dataset_id}'",
        )

    fingerprint = compute_telemetry_block_fingerprint(
        resolved.slot_specs,
        resolved.state_names,
        resolved.action_names,
        resolved.fps,
    )
    etag = f'"{fingerprint}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=86400", "ETag": etag},
        )

    try:
        block = await run_in_threadpool(
            get_or_build_telemetry_block,
            dataset_id,
            block_index,
            resolved.slot_specs,
            resolved.state_names,
            resolved.action_names,
            resolved.fps,
            fingerprint,
        )
    except TelemetryBlockError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=block.content,
        media_type="application/octet-stream",
        headers={
            "Cache-Control": "private, max-age=86400",
            "ETag": etag,
            "X-Rovon-Telemetry-Slots": str(block.slot_count),
            "X-Rovon-Telemetry-Samples": str(block.samples_per_slot),
            "X-Rovon-Telemetry-State-Dim": str(block.state_dim),
            "X-Rovon-Telemetry-Action-Dim": str(block.action_dim),
        },
    )


@router.api_route(
    "/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}",
    methods=["GET", "HEAD"],
)
def stream_dataset_video(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    request: Request,
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    db: Session = Depends(get_db),
) -> Response:
    """Stream a physical dataset camera MP4 shard with bounded HTTP Range support."""
    video_path = resolve_dataset_video_path(
        dataset_id, camera_key, chunk_index, file_index, session=db
    )
    if video_path is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"Video stream not found for dataset '{dataset_id}' camera '{camera_key}' "
                f"(chunk {chunk_index}, file {file_index})"
            ),
        )
    return _build_video_stream_response(video_path, request)


@router.api_route("/episodes/{episode_id}/videos/{camera_key}", methods=["GET", "HEAD"])
def stream_episode_video(
    episode_id: str,
    camera_key: str,
    request: Request,
    _auth: AuthorizedEpisodeContext = Depends(require_episode_permission("can_view")),
    db: Session = Depends(get_db),
) -> Response:
    """Stream an episode's MP4 file with bounded HTTP Range (206 Partial Content) support."""
    video_path = resolve_episode_video_path(episode_id, camera_key, session=db)
    if video_path is None:
        raise HTTPException(
            status_code=404,
            detail=f"Video stream not found for episode '{episode_id}' camera '{camera_key}'",
        )
    return _build_video_stream_response(video_path, request)
