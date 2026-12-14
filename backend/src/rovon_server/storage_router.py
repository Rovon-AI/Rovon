"""HTTP API endpoints for user-scoped storage metrics and preview cache management."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .auth import require_authenticated_user
from .authorization import run_with_short_lived_db
from .database import User
from .models import (
    ClearPreviewCacheRequest,
    ClearPreviewCacheResponse,
    StorageSummaryResponse,
)
from .storage import (
    StorageNotFoundError,
    StoragePermissionError,
    StorageValidationError,
    TeamStorageSnapshot,
    clear_preview_cache,
    compute_storage_summary,
    load_user_storage_snapshots,
)

storage_router = APIRouter(
    prefix="/api/storage",
    tags=["storage"],
    dependencies=[Depends(require_authenticated_user)],
)


async def _load_snapshots_short_lived(
    request: Request,
    current_user: User,
) -> list[TeamStorageSnapshot]:
    """Load storage snapshots in a short-lived DB session released before disk traversal."""
    user_id = current_user.id

    def _load(db: Session) -> list[TeamStorageSnapshot]:
        fresh_user = db.get(User, user_id)
        if fresh_user is None or not fresh_user.is_active:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication required.",
            )
        return load_user_storage_snapshots(db, user_id)

    return await run_with_short_lived_db(request.app, _load)


@storage_router.get("/summary", response_model=StorageSummaryResponse)
async def get_storage_summary_endpoint(
    request: Request,
    response: Response,
    current_user: User = Depends(require_authenticated_user),
) -> StorageSummaryResponse:
    """Return user-scoped dataset volume capacity and preview cache breakdown."""
    response.headers["Cache-Control"] = "private, no-store"
    snapshots = await _load_snapshots_short_lived(request, current_user)
    return await run_in_threadpool(compute_storage_summary, snapshots)


@storage_router.post("/cache/clear", response_model=ClearPreviewCacheResponse)
async def post_clear_preview_cache_endpoint(
    payload: ClearPreviewCacheRequest,
    request: Request,
    response: Response,
    current_user: User = Depends(require_authenticated_user),
) -> ClearPreviewCacheResponse:
    """Clear generated WebP sprite sheets and/or TLB1 telemetry caches for authorized teams."""
    response.headers["Cache-Control"] = "private, no-store"
    snapshots = await _load_snapshots_short_lived(request, current_user)
    try:
        return await run_in_threadpool(
            clear_preview_cache,
            snapshots,
            target=payload.target,
            team_id=payload.team_id,
        )
    except StorageNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except StoragePermissionError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    except StorageValidationError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
