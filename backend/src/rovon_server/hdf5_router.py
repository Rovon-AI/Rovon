"""HTTP API routes for ALOHA / ACT HDF5 chunked upload sessions and async import jobs."""

from __future__ import annotations

import shutil
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .auth import require_authenticated_user
from .authorization import resolve_member_permissions, run_with_short_lived_db
from .database import TeamMember, User, get_db
from .dataset_import_jobs import dataset_import_job_manager
from .hdf5_importer import Hdf5ImportOptions
from .hdf5_upload_sessions import (
    DEFAULT_HDF5_UPLOAD_CHUNK_BYTES,
    UploadSessionNotFoundError,
    UploadSessionSizeLimitError,
    get_max_hdf5_upload_bytes,
    hdf5_upload_session_manager,
)
from .import_validation import (
    DatasetConflictError,
    ImportCancelledError,
    ImportValidationError,
    create_import_staging_dir,
)
from .models import (
    DatasetImportJobStatus,
    Hdf5LocalImportJobRequest,
    Hdf5UploadSessionCreateRequest,
    Hdf5UploadSessionResponse,
)
from .router_common import CLIENT_CLOSED_REQUEST_STATUS
from .teams import resolve_import_target_team
from .upload_stream import stream_multipart_hdf5_to_staging

hdf5_router = APIRouter(prefix="/api", tags=["hdf5"])


def _parse_bool_flag(raw: str | None) -> bool:
    if raw is None:
        return False
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _parse_positive_fps(raw: str | None, default: float = 50.0) -> float:
    if raw is None or not raw.strip():
        return default
    try:
        fps = float(raw.strip())
    except ValueError as exc:
        raise ImportValidationError(f"Invalid fps value: {raw!r}") from exc
    if not (0 < fps <= 1000.0):
        raise ImportValidationError(f"fps must be between 0 and 1000, got {fps!r}.")
    return fps


def _load_user_team_scopes(db: Session, user_id: uuid.UUID) -> tuple[set[uuid.UUID], set[uuid.UUID]]:
    memberships = list(
        db.scalars(select(TeamMember).where(TeamMember.user_id == user_id)).all()
    )
    allowed: set[uuid.UUID] = set()
    admins: set[uuid.UUID] = set()
    for tm in memberships:
        allowed.add(tm.team_id)
        if resolve_member_permissions(tm.role, tm.permissions_json).can_manage_members:
            admins.add(tm.team_id)
    return allowed, admins


@hdf5_router.post(
    "/datasets/import-hdf5/sessions",
    response_model=Hdf5UploadSessionResponse,
    status_code=201,
)
def post_create_hdf5_upload_session(
    payload: Hdf5UploadSessionCreateRequest,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> Hdf5UploadSessionResponse:
    """Create a staged chunked upload session for multi-file HDF5 browser imports."""
    target_ctx = resolve_import_target_team(db, current_user, payload.team_id)
    options = Hdf5ImportOptions(
        fps=payload.fps,
        robot_type=payload.robot_type,
        default_task=payload.default_task,
        swap_bgr_rgb=bool(payload.swap_bgr_rgb),
    )
    try:
        created = hdf5_upload_session_manager.create_session(
            team_id=target_ctx.team.id,
            user_id=current_user.id,
            dataset_name=payload.dataset_name,
            files_manifest=[f.model_dump() for f in payload.files],
            options=options,
        )
    except UploadSessionSizeLimitError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Hdf5UploadSessionResponse(**created)


@hdf5_router.put("/datasets/import-hdf5/sessions/{session_id}/files/{file_index}/chunks/{chunk_index}")
async def put_hdf5_upload_chunk(
    session_id: str,
    file_index: int,
    chunk_index: int,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> JSONResponse:
    """Upload one <= 32 MiB raw binary chunk for ``file_index`` within an upload session."""
    # Read chunk with hard cap + 1 byte so oversized bodies are rejected before buffering arbitrarily.
    buf = bytearray()
    async for piece in request.stream():
        if not piece:
            continue
        buf.extend(piece)
        if len(buf) > DEFAULT_HDF5_UPLOAD_CHUNK_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"Chunk exceeds maximum allowed size ({DEFAULT_HDF5_UPLOAD_CHUNK_BYTES} bytes).",
            )

    try:
        result = await run_in_threadpool(
            hdf5_upload_session_manager.write_chunk,
            session_id=session_id,
            user_id=current_user.id,
            file_index=file_index,
            chunk_index=chunk_index,
            chunk_bytes=bytes(buf),
        )
    except UploadSessionNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except UploadSessionSizeLimitError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return JSONResponse(status_code=200, content=result)


@hdf5_router.post(
    "/datasets/import-hdf5/sessions/{session_id}/commit",
    response_model=DatasetImportJobStatus,
    status_code=202,
)
def post_commit_hdf5_upload_session(
    session_id: str,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> DatasetImportJobStatus:
    """Finalize a chunked HDF5 upload session and enqueue async LeRobot v3.0 conversion."""
    try:
        staging_dir, ordered_files, dataset_name, team_id, options = (
            hdf5_upload_session_manager.commit_session(
                session_id=session_id,
                user_id=current_user.id,
            )
        )
    except UploadSessionNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    # Re-authorize team import permission at commit time (membership could have changed mid-upload).
    try:
        resolve_import_target_team(db, current_user, str(team_id))
        target_datasets_dir = staging_dir.parent
        job = dataset_import_job_manager.start_staged_hdf5_job(
            staging_dir=staging_dir,
            target_datasets_dir=target_datasets_dir,
            episode_files=ordered_files,
            dataset_name=dataset_name,
            team_id=team_id,
            created_by=current_user.id,
            options=options,
            source_type="hdf5_files",
            session=db,
        )
        db.commit()
        return job
    except HTTPException:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise
    except DatasetConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@hdf5_router.delete("/datasets/import-hdf5/sessions/{session_id}")
def delete_hdf5_upload_session(
    session_id: str,
    current_user: User = Depends(require_authenticated_user),
) -> dict[str, bool]:
    """Abort an uncommitted HDF5 upload session and delete staged files immediately."""
    aborted = hdf5_upload_session_manager.abort_session(
        session_id=session_id,
        user_id=current_user.id,
    )
    if not aborted:
        raise HTTPException(status_code=404, detail=f"HDF5 upload session '{session_id}' not found.")
    return {"ok": True}


@hdf5_router.post(
    "/datasets/import-hdf5/jobs",
    response_model=DatasetImportJobStatus,
    status_code=202,
)
async def post_import_hdf5_multipart_job(
    request: Request,
    team_id: str | None = Query(default=None),
    current_user: User = Depends(require_authenticated_user),
) -> DatasetImportJobStatus | Response:
    """Direct single/multi-file ``.hdf5`` multipart import for small scripts or tests."""
    user_id = current_user.id

    def _resolve_team(db: Session, requested_tid: str | None) -> uuid.UUID:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        return resolve_import_target_team(db, fresh_user, requested_tid).team.id

    resolved_team_id = await run_with_short_lived_db(
        request.app, lambda db: _resolve_team(db, team_id)
    )
    target_datasets_dir, staging_dir = await run_in_threadpool(create_import_staging_dir)
    uploads_dir = staging_dir / "uploads"
    try:
        saved_files, fields = await stream_multipart_hdf5_to_staging(
            request,
            uploads_dir,
            max_total_bytes=get_max_hdf5_upload_bytes(),
        )
        form_team_id = (fields.get("team_id") or "").strip() or None
        if form_team_id and form_team_id != str(resolved_team_id):
            resolved_team_id = await run_with_short_lived_db(
                request.app, lambda db: _resolve_team(db, form_team_id)
            )
        raw_name = (fields.get("dataset_name") or "").strip() or saved_files[0].stem.split("_", 1)[-1]
        options = Hdf5ImportOptions(
            fps=_parse_positive_fps(fields.get("fps")),
            robot_type=(fields.get("robot_type") or "").strip() or None,
            default_task=(fields.get("default_task") or "").strip() or None,
            swap_bgr_rgb=_parse_bool_flag(fields.get("swap_bgr_rgb")),
        )
        # Preserve multipart upload order (prefixed 000000_, 000001_, ...).
        def _start(db: Session) -> DatasetImportJobStatus:
            return dataset_import_job_manager.start_staged_hdf5_job(
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                episode_files=saved_files,
                dataset_name=raw_name,
                team_id=resolved_team_id,
                created_by=user_id,
                options=options,
                source_type="hdf5_files",
                session=db,
            )

        return await run_with_short_lived_db(request.app, _start)
    except ImportCancelledError:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        return Response(status_code=CLIENT_CLOSED_REQUEST_STATUS)
    except DatasetConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ImportValidationError as exc:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except BaseException:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        raise


@hdf5_router.post(
    "/datasets/import-hdf5/local/jobs",
    response_model=DatasetImportJobStatus,
    status_code=202,
)
def post_import_hdf5_local_job(
    payload: Hdf5LocalImportJobRequest,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> DatasetImportJobStatus:
    """Validate local path boundaries and start an async HDF5 import job."""
    target_ctx = resolve_import_target_team(db, current_user, payload.team_id)
    options = Hdf5ImportOptions(
        fps=payload.fps,
        robot_type=payload.robot_type,
        default_task=payload.default_task,
        swap_bgr_rgb=bool(payload.swap_bgr_rgb),
    )
    try:
        job = dataset_import_job_manager.start_local_hdf5_job(
            source_path=payload.source_path,
            dataset_name=payload.dataset_name,
            team_id=target_ctx.team.id,
            created_by=current_user.id,
            options=options,
            session=db,
        )
        db.commit()
        return job
    except DatasetConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@hdf5_router.get("/datasets/import/jobs/{job_id}", response_model=DatasetImportJobStatus)
async def get_dataset_import_job_status(
    job_id: str,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> DatasetImportJobStatus:
    """Poll progress and outcome of an asynchronous HDF5 dataset import job."""
    user_id = current_user.id

    def _load(db: Session) -> DatasetImportJobStatus | None:
        allowed, admins = _load_user_team_scopes(db, user_id)
        return dataset_import_job_manager.get_status(
            job_id,
            allowed_team_ids=allowed,
            requester_user_id=user_id,
            admin_team_ids=admins,
            session=db,
        )

    status = await run_with_short_lived_db(request.app, _load)
    if status is None:
        raise HTTPException(status_code=404, detail=f"Import job '{job_id}' not found")
    return status


@hdf5_router.post("/datasets/import/jobs/{job_id}/cancel", response_model=DatasetImportJobStatus)
async def post_cancel_dataset_import_job(
    job_id: str,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> DatasetImportJobStatus:
    """Cancel an in-flight asynchronous HDF5 import job (cross-node via PG NOTIFY)."""
    user_id = current_user.id

    def _cancel(db: Session) -> DatasetImportJobStatus | None:
        allowed, admins = _load_user_team_scopes(db, user_id)
        return dataset_import_job_manager.cancel_job(
            job_id,
            allowed_team_ids=allowed,
            requester_user_id=user_id,
            admin_team_ids=admins,
            session=db,
        )

    status = await run_with_short_lived_db(request.app, _cancel)
    if status is None:
        raise HTTPException(status_code=404, detail=f"Import job '{job_id}' not found")
    return status
