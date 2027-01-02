"""HTTP API routes for ROS 2 CDR MCAP inspection, chunked uploads, and async import jobs."""

from __future__ import annotations

import json
import shutil
import uuid

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .auth import require_authenticated_user
from .authorization import run_with_short_lived_db
from .database import User, get_db
from .dataset_import_jobs import dataset_import_job_manager
from .hdf5_upload_sessions import (
    DEFAULT_HDF5_UPLOAD_CHUNK_BYTES,
    UploadSessionNotFoundError,
    UploadSessionSizeLimitError,
    get_max_direct_upload_bytes,
    mcap_upload_session_manager,
)
from .import_validation import (
    DatasetConflictError,
    ImportCancelledError,
    ImportValidationError,
    create_import_staging_dir,
)
from .importer import resolve_and_validate_local_import_source
from .mcap_importer import (
    McapCameraBinding,
    McapImportOptions,
    McapVectorTopicBinding,
    discover_mcap_episode_files,
)
from .mcap_schema import (
    MAX_INSPECT_SUMMARY_BYTES,
    MCAP_MAGIC,
    McapInspectInfo,
    inspect_mcap_file,
    inspect_mcap_summary_slice,
)
from .models import (
    DatasetImportJobStatus,
    Hdf5UploadSessionResponse,
    McapImportOptionsModel,
    McapInspectResponse,
    McapLocalImportJobRequest,
    McapLocalInspectRequest,
    McapSuggestedMapping,
    McapTopicSummary,
    McapUploadSessionCommitRequest,
    McapUploadSessionCreateRequest,
)
from .router_common import CLIENT_CLOSED_REQUEST_STATUS
from .teams import resolve_import_target_team
from .upload_stream import stream_multipart_mcap_to_staging

mcap_router = APIRouter(prefix="/api", tags=["mcap"])


def _to_import_options(model: McapImportOptionsModel) -> McapImportOptions:
    return McapImportOptions(
        fps=model.fps,
        cameras=tuple(
            McapCameraBinding(topic=c.topic.strip(), camera_name=c.camera_name)
            for c in model.cameras
        ),
        state_topic=(
            McapVectorTopicBinding(topic=model.state_topic.topic.strip(), field=model.state_topic.field)
            if model.state_topic is not None
            else None
        ),
        action_mode=model.action_mode,
        action_topic=(
            McapVectorTopicBinding(topic=model.action_topic.topic.strip(), field=model.action_topic.field)
            if model.action_topic is not None
            else None
        ),
        include_joint_velocity=bool(model.include_joint_velocity),
        include_joint_effort=bool(model.include_joint_effort),
        robot_type=model.robot_type,
        default_task=model.default_task,
        swap_bgr_rgb=bool(model.swap_bgr_rgb),
    )


def _to_inspect_response(info: McapInspectInfo) -> McapInspectResponse:
    suggested = None
    if info.suggested_mapping is not None:
        sm = info.suggested_mapping
        suggested = McapSuggestedMapping(
            fps=sm.fps,
            camera_topics=list(sm.camera_topics),
            state_topic=sm.state_topic,
            state_field=sm.state_field,
            action_mode=sm.action_mode,  # type: ignore[arg-type]
            action_topic=sm.action_topic,
            action_field=sm.action_field,
        )
    return McapInspectResponse(
        filename=info.filename,
        has_summary=info.has_summary,
        duration_s=info.duration_s,
        message_count=info.message_count,
        topics=[
            McapTopicSummary(
                topic=t.topic,
                schema_name=t.schema_name,
                message_encoding=t.message_encoding,
                message_count=t.message_count,
                category=t.category,  # type: ignore[arg-type]
                supported_fields=list(t.supported_fields),
                estimated_hz=t.estimated_hz,
                duration_s=t.duration_s,
                warning=t.warning,
            )
            for t in info.topics
        ],
        suggested_mapping=suggested,
        warnings=list(info.warnings),
    )


@mcap_router.post("/datasets/import-mcap/inspect-summary", response_model=McapInspectResponse)
async def post_inspect_mcap_summary(
    tail_file: UploadFile = File(...),
    total_size: int = Form(..., gt=0),
    filename: str = Form(..., min_length=1, max_length=255),
    head_magic: UploadFile | None = File(default=None),
    _current_user: User = Depends(require_authenticated_user),
) -> McapInspectResponse:
    """Inspect MCAP topics via an uploaded tail slice (<= 8 MiB) before uploading full files."""
    buf = bytearray()
    while True:
        chunk = await tail_file.read(64 * 1024)
        if not chunk:
            break
        buf.extend(chunk)
        if len(buf) > MAX_INSPECT_SUMMARY_BYTES:
            raise HTTPException(
                status_code=413,
                detail=f"Inspection slice exceeds maximum allowed size ({MAX_INSPECT_SUMMARY_BYTES} bytes).",
            )

    head_bytes: bytes | None = None
    if head_magic is not None:
        raw_head = await head_magic.read(len(MCAP_MAGIC) + 1)
        head_bytes = raw_head[: len(MCAP_MAGIC)]

    try:
        info = await run_in_threadpool(
            inspect_mcap_summary_slice,
            bytes(buf),
            total_size=total_size,
            filename=filename.strip(),
            head_bytes=head_bytes,
        )
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _to_inspect_response(info)


@mcap_router.post("/datasets/import-mcap/inspect-local", response_model=McapInspectResponse)
def post_inspect_local_mcap(
    payload: McapLocalInspectRequest,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> McapInspectResponse:
    """Inspect the first ``.mcap`` file at an allowlisted local server path."""
    resolve_import_target_team(db, current_user, payload.team_id)
    try:
        resolved_source, _ = resolve_and_validate_local_import_source(
            payload.source_path,
            allow_file=True,
        )
        episode_files = discover_mcap_episode_files(resolved_source)
        info = inspect_mcap_file(episode_files[0])
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _to_inspect_response(info)


@mcap_router.post(
    "/datasets/import-mcap/sessions",
    response_model=Hdf5UploadSessionResponse,
    status_code=201,
)
def post_create_mcap_upload_session(
    payload: McapUploadSessionCreateRequest,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> Hdf5UploadSessionResponse:
    """Create a staged chunked upload session for multi-file ROS 2 CDR MCAP browser imports."""
    target_ctx = resolve_import_target_team(db, current_user, payload.team_id)
    options = _to_import_options(payload.options)
    try:
        created = mcap_upload_session_manager.create_session(
            team_id=target_ctx.team.id,
            user_id=current_user.id,
            dataset_name=payload.dataset_name,
            files_manifest=[f.model_dump() for f in payload.files],
            options=options,  # type: ignore[arg-type]
        )
    except UploadSessionSizeLimitError as exc:
        raise HTTPException(status_code=413, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return Hdf5UploadSessionResponse(**created)


@mcap_router.put("/datasets/import-mcap/sessions/{session_id}/files/{file_index}/chunks/{chunk_index}")
async def put_mcap_upload_chunk(
    session_id: str,
    file_index: int,
    chunk_index: int,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> JSONResponse:
    """Upload one <= 32 MiB raw binary chunk for ``file_index`` within an MCAP session."""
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
            mcap_upload_session_manager.write_chunk,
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


@mcap_router.post(
    "/datasets/import-mcap/sessions/{session_id}/inspect",
    response_model=McapInspectResponse,
)
async def post_inspect_mcap_session(
    session_id: str,
    current_user: User = Depends(require_authenticated_user),
) -> McapInspectResponse:
    """Inspect the first uploaded ``.mcap`` file in an uncommitted session (unindexed fallback)."""
    try:
        first_path = mcap_upload_session_manager.get_first_staged_file(
            session_id=session_id,
            user_id=current_user.id,
        )
        info = await run_in_threadpool(inspect_mcap_file, first_path)
    except UploadSessionNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return _to_inspect_response(info)


@mcap_router.post(
    "/datasets/import-mcap/sessions/{session_id}/commit",
    response_model=DatasetImportJobStatus,
    status_code=202,
)
def post_commit_mcap_upload_session(
    session_id: str,
    payload: McapUploadSessionCommitRequest | None = None,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> DatasetImportJobStatus:
    """Finalize a chunked MCAP upload session and enqueue async LeRobot v3.0 conversion."""
    override_opts = _to_import_options(payload.options) if (payload and payload.options is not None) else None
    try:
        staging_dir, ordered_files, dataset_name, team_id, options = (
            mcap_upload_session_manager.commit_session(
                session_id=session_id,
                user_id=current_user.id,
                options_override=override_opts,
            )
        )
    except UploadSessionNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        resolve_import_target_team(db, current_user, str(team_id))
        target_datasets_dir = staging_dir.parent
        job = dataset_import_job_manager.start_staged_mcap_job(
            staging_dir=staging_dir,
            target_datasets_dir=target_datasets_dir,
            episode_files=ordered_files,
            dataset_name=dataset_name,
            team_id=team_id,
            created_by=current_user.id,
            options=options,
            source_type="mcap_files",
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


@mcap_router.delete("/datasets/import-mcap/sessions/{session_id}")
def delete_mcap_upload_session(
    session_id: str,
    current_user: User = Depends(require_authenticated_user),
) -> dict[str, bool]:
    """Abort an uncommitted MCAP upload session and delete staged files immediately."""
    aborted = mcap_upload_session_manager.abort_session(
        session_id=session_id,
        user_id=current_user.id,
    )
    if not aborted:
        raise HTTPException(status_code=404, detail=f"MCAP upload session '{session_id}' not found.")
    return {"ok": True}


@mcap_router.post(
    "/datasets/import-mcap/jobs",
    response_model=DatasetImportJobStatus,
    status_code=202,
)
async def post_import_mcap_multipart_job(
    request: Request,
    team_id: str | None = Query(default=None),
    current_user: User = Depends(require_authenticated_user),
) -> DatasetImportJobStatus | Response:
    """Direct single/multi-file ``.mcap`` multipart import for small scripts or tests."""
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
        saved_files, fields = await stream_multipart_mcap_to_staging(
            request,
            uploads_dir,
            max_total_bytes=get_max_direct_upload_bytes(),
        )
        form_team_id = (fields.get("team_id") or "").strip() or None
        if form_team_id and form_team_id != str(resolved_team_id):
            resolved_team_id = await run_with_short_lived_db(
                request.app, lambda db: _resolve_team(db, form_team_id)
            )
        raw_name = (fields.get("dataset_name") or "").strip() or saved_files[0].stem
        raw_opts = (fields.get("options") or "").strip()
        if raw_opts:
            try:
                opts_model = McapImportOptionsModel.model_validate(json.loads(raw_opts))
            except Exception as exc:
                raise ImportValidationError(f"Invalid MCAP options JSON: {exc}") from exc
        else:
            opts_model = McapImportOptionsModel()
        options = _to_import_options(opts_model)

        def _start(db: Session) -> DatasetImportJobStatus:
            return dataset_import_job_manager.start_staged_mcap_job(
                staging_dir=staging_dir,
                target_datasets_dir=target_datasets_dir,
                episode_files=saved_files,
                dataset_name=raw_name,
                team_id=resolved_team_id,
                created_by=user_id,
                options=options,
                source_type="mcap_files",
                session=db,
            )

        return await run_with_short_lived_db(request.app, _start)
    except ImportCancelledError:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        return Response(status_code=CLIENT_CLOSED_REQUEST_STATUS)
    except DatasetConflictError as exc:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ImportValidationError as exc:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HTTPException:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        raise
    except Exception:
        await run_in_threadpool(shutil.rmtree, staging_dir, True)
        raise


@mcap_router.post(
    "/datasets/import-mcap/local/jobs",
    response_model=DatasetImportJobStatus,
    status_code=202,
)
def post_import_local_mcap_job(
    payload: McapLocalImportJobRequest,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> DatasetImportJobStatus:
    """Validate an allowlisted local MCAP file/folder and start async LeRobot v3.0 conversion."""
    target_ctx = resolve_import_target_team(db, current_user, payload.team_id)
    options = _to_import_options(payload.options)
    try:
        job = dataset_import_job_manager.start_local_mcap_job(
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
