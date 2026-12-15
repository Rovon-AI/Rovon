"""Main HTTP API router aggregator for Rovon."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from .auth import require_authenticated_user
from .dataset_router import router as dataset_router
from .episode_router import router as episode_router
from .media_router import router as media_router
from .router_common import ACTOR_ID_HEADER, get_actor_id

router = APIRouter(
    prefix="/api",
    tags=["rovon"],
    dependencies=[Depends(require_authenticated_user)],
)
router.include_router(dataset_router)
router.include_router(episode_router)
router.include_router(media_router)

__all__ = ["ACTOR_ID_HEADER", "get_actor_id", "router"]
