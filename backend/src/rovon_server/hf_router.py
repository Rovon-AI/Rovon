"""HTTP endpoints for Hugging Face token settings and async dataset import/export."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select
from sqlalchemy.orm import Session

from .auth import require_authenticated_user
from .authorization import (
    authorize_team_access,
    run_with_short_lived_db,
)
from .database import Dataset, User, get_db
from .export_jobs import export_job_manager
from .exporter import ExportNotFoundError, ExportValidationError
from .hf_client import (
    HfClientError,
    HfValidationInputError,
    check_hf_dataset_repo_exists,
    validate_hf_repo_id,
    validate_hf_revision,
)
from .hf_crypto import HfTokenDecryptError
from .hf_import_jobs import hf_import_job_manager
from .hf_tokens import (
    HfTokenUpstreamError,
    HfTokenValidationError,
    delete_user_hf_token,
    get_user_hf_token_status,
    resolve_effective_hf_token,
    save_user_hf_token,
    verify_hf_token,
)
from .import_validation import ImportValidationError, sanitize_dataset_name
from .models import (
    ExportJobStatus,
    HfExportJobCreateRequest,
    HfImportJobCreateRequest,
    HfImportJobStatus,
    HuggingFaceTokenStatusResponse,
    SetHuggingFaceTokenRequest,
)
from .teams import (
    TeamConflictError,
    TeamNotFoundError,
    TeamPermissionError,
    TeamValidationError,
    resolve_import_target_team,
)

hf_user_router = APIRouter(prefix="/api/users", tags=["huggingface"])
hf_dataset_router = APIRouter(prefix="/api", tags=["huggingface"])


def _apply_no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"


def _can_manage_job_team(db: Session, user: User, team_id_str: str | None) -> bool:
    if not team_id_str:
        return False
    try:
        ctx = authorize_team_access(db, user, team_id_str, "can_manage_members")
        return bool(ctx.permissions.can_manage_members)
    except HTTPException:
        return False


@hf_user_router.get(
    "/me/integrations/huggingface",
    response_model=HuggingFaceTokenStatusResponse,
)
def get_hf_token_status(
    response: Response,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> HuggingFaceTokenStatusResponse:
    """Return masked Hugging Face access token status for the current user."""
    _apply_no_store(response)
    return get_user_hf_token_status(db, current_user.id)


@hf_user_router.put(
    "/me/integrations/huggingface",
    response_model=HuggingFaceTokenStatusResponse,
)
async def put_hf_token(
    payload: SetHuggingFaceTokenRequest,
    request: Request,
    response: Response,
    current_user: User = Depends(require_authenticated_user),
) -> HuggingFaceTokenStatusResponse:
    """Verify a Hugging Face token via ``whoami`` and store it encrypted with per-record salt."""
    _apply_no_store(response)
    try:
        hf_username = await run_in_threadpool(verify_hf_token, payload.token)
    except HfTokenValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except HfTokenUpstreamError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc

    user_id = current_user.id

    def _persist(db: Session) -> HuggingFaceTokenStatusResponse:
        status_resp = save_user_hf_token(
            db,
            user_id,
            payload.token,
            verified_username=hf_username,
        )
        db.commit()
        return status_resp

    return await run_with_short_lived_db(request.app, _persist)


@hf_user_router.delete(
    "/me/integrations/huggingface",
    response_model=HuggingFaceTokenStatusResponse,
)
def delete_hf_token(
    response: Response,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> HuggingFaceTokenStatusResponse:
    """Delete the authenticated user's stored Hugging Face access token."""
    _apply_no_store(response)
    status_resp = delete_user_hf_token(db, current_user.id)
    db.commit()
    return status_resp


@hf_dataset_router.post(
    "/datasets/import-hf/jobs",
    response_model=HfImportJobStatus,
    status_code=202,
)
def post_start_hf_import_job(
    payload: HfImportJobCreateRequest,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> HfImportJobStatus:
    """Validate target team/repo inputs and enqueue an async Hugging Face dataset import."""
    try:
        repo_id = validate_hf_repo_id(payload.repo_id)
        revision = validate_hf_revision(payload.revision)
    except HfValidationInputError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        target_ctx = resolve_import_target_team(db, current_user, payload.team_id)
    except TeamPermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except TeamNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except TeamConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except TeamValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        effective_token = resolve_effective_hf_token(db, current_user.id, payload.token)
    except HfTokenDecryptError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    try:
        default_name = repo_id.split("/", 1)[-1]
        candidate_name = sanitize_dataset_name(
            payload.dataset_name if payload.dataset_name and payload.dataset_name.strip() else default_name
        )
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    existing_ds = db.scalar(
        select(Dataset.id).where(
            Dataset.team_id == target_ctx.team.id,
            Dataset.name == candidate_name,
        )
    )
    if existing_ds is not None:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Dataset '{candidate_name}' already exists in this team. "
                "Provide a different dataset name."
            ),
        )

    try:
        job = hf_import_job_manager.start_job(
            repo_id=repo_id,
            revision=revision,
            dataset_name=candidate_name,
            team_id=target_ctx.team.id,
            created_by=current_user.id,
            token=effective_token,
            session=db,
        )
        db.commit()
        return job
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@hf_dataset_router.get(
    "/datasets/import-hf/jobs/{job_id}",
    response_model=HfImportJobStatus,
)
def get_hf_import_job_status(
    job_id: str,
    response: Response,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> HfImportJobStatus:
    """Poll progress and completion status of an asynchronous HF dataset import job."""
    _apply_no_store(response)
    team_id_str = hf_import_job_manager.get_job_team_id(job_id, session=db)
    allow_admin = _can_manage_job_team(db, current_user, team_id_str)
    status_resp, _ = hf_import_job_manager.get_status(
        job_id,
        requester_user_id=str(current_user.id),
        allow_team_admin=allow_admin,
        session=db,
    )
    if status_resp is None:
        raise HTTPException(status_code=404, detail=f"HF import job '{job_id}' not found")
    return status_resp


@hf_dataset_router.post(
    "/datasets/import-hf/jobs/{job_id}/cancel",
    response_model=HfImportJobStatus,
)
def post_cancel_hf_import_job(
    job_id: str,
    current_user: User = Depends(require_authenticated_user),
    db: Session = Depends(get_db),
) -> HfImportJobStatus:
    """Cancel an in-flight Hugging Face dataset import job."""
    team_id_str = hf_import_job_manager.get_job_team_id(job_id, session=db)
    allow_admin = _can_manage_job_team(db, current_user, team_id_str)
    status_resp = hf_import_job_manager.cancel_job(
        job_id,
        requester_user_id=str(current_user.id),
        allow_team_admin=allow_admin,
        session=db,
    )
    if status_resp is None:
        raise HTTPException(status_code=404, detail=f"HF import job '{job_id}' not found")
    return status_resp


@hf_dataset_router.post(
    "/datasets/{dataset_id}/export-hf/jobs",
    response_model=ExportJobStatus,
    status_code=202,
)
async def post_start_hf_export_job(
    dataset_id: str,
    payload: HfExportJobCreateRequest,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> ExportJobStatus:
    """Start an asynchronous export job that pushes curated LeRobot v3.0+ shards to HF Hub."""
    try:
        repo_id = validate_hf_repo_id(payload.repo_id)
    except HfValidationInputError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if payload.repo_mode == "new" and payload.create_pr:
        raise HTTPException(
            status_code=400,
            detail="Pull requests cannot be created when creating a new repository.",
        )

    user_id = current_user.id

    def _authorize_and_resolve_token(db: Session) -> str | None:
        from .authorization import authorize_dataset_access

        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_export")
        try:
            return resolve_effective_hf_token(db, fresh_user.id, payload.token)
        except HfTokenDecryptError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    effective_token = await run_with_short_lived_db(request.app, _authorize_and_resolve_token)
    if not effective_token:
        raise HTTPException(
            status_code=400,
            detail=(
                "A Hugging Face access token is required to push datasets. "
                "Save one in Settings > Integrations or provide one in the export dialog."
            ),
        )

    try:
        repo_exists = await run_in_threadpool(
            check_hf_dataset_repo_exists, repo_id=repo_id, token=effective_token
        )
    except HfClientError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if payload.repo_mode == "existing" and not repo_exists:
        raise HTTPException(
            status_code=404,
            detail=f"Dataset repository '{repo_id}' was not found on Hugging Face Hub.",
        )
    if payload.repo_mode == "new" and repo_exists and not payload.overwrite_existing:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "hf_repo_already_exists",
                "message": f"Dataset repository '{repo_id}' already exists on Hugging Face Hub.",
            },
        )

    def _create_job(db: Session) -> ExportJobStatus:
        try:
            job = export_job_manager.start_hf_job(
                dataset_id,
                repo_id=repo_id,
                repo_mode=payload.repo_mode,
                overwrite_existing=payload.overwrite_existing,
                private=payload.private,
                create_pr=payload.create_pr,
                commit_message=payload.commit_message,
                episodes_per_shard=payload.episodes_per_shard,
                token=effective_token,
                created_by_user_id=str(user_id),
                session=db,
            )
            db.commit()
            return job
        except ExportNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ExportValidationError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    return await run_with_short_lived_db(request.app, _create_job)
