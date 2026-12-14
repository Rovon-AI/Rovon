"""HTTP API routes for real-time dataset presence and episode lock management."""

from __future__ import annotations

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from .auth import require_authenticated_user
from .authorization import (
    AuthorizedDatasetContext,
    AuthorizedTeamContext,
    build_scoped_actor_id,
    require_dataset_permission,
    require_team_permission,
)
from .database import get_db
from .models import (
    DatasetPresenceResponse,
    PresenceUpdateResponse,
    PresenceUpsertRequest,
    TeamPresenceResponse,
)
from .presence import (
    force_release_episode_lock,
    leave_dataset_presence,
    list_dataset_presence,
    list_team_presence,
    upsert_dataset_presence,
)
from .routers import get_actor_id

presence_router = APIRouter(
    prefix="/api",
    tags=["presence"],
    dependencies=[Depends(require_authenticated_user)],
)


@presence_router.get(
    "/datasets/{dataset_id}/presence",
    response_model=DatasetPresenceResponse,
)
def get_dataset_presence(
    dataset_id: str,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    db: Session = Depends(get_db),
) -> DatasetPresenceResponse:
    """List active collaborators and lock statuses inside ``dataset_id``."""
    return list_dataset_presence(db, dataset_id=dataset_id, team=auth_ctx.team)


@presence_router.put(
    "/datasets/{dataset_id}/presence",
    response_model=PresenceUpdateResponse,
)
def put_dataset_presence(
    dataset_id: str,
    payload: PresenceUpsertRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> PresenceUpdateResponse:
    """Heartbeat or switch active episode presence (and acquire lease lock when enabled)."""
    return upsert_dataset_presence(
        db,
        dataset_id=dataset_id,
        team=auth_ctx.team,
        user=auth_ctx.user,
        actor_id=actor_id,
        can_edit=bool(auth_ctx.permissions.can_edit),
        episode_id=payload.episode_id,
        request_lock=payload.request_lock,
    )


@presence_router.delete(
    "/datasets/{dataset_id}/presence",
    response_model=dict[str, bool],
)
def delete_dataset_presence(
    dataset_id: str,
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> dict[str, bool]:
    """Explicitly leave presence and release any active lock for this browser tab."""
    removed = leave_dataset_presence(db, dataset_id=dataset_id, actor_id=actor_id)
    return {"ok": True, "removed": removed}


@presence_router.post(
    "/datasets/{dataset_id}/presence/leave",
    response_model=dict[str, bool],
)
def post_leave_dataset_presence(
    dataset_id: str,
    actor_id_query: str | None = Query(default=None, alias="actor_id"),
    payload: dict[str, str] | None = Body(default=None),
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_view")),
    header_actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> dict[str, bool]:
    """Beacon-friendly POST endpoint to clean up tab presence on page unload."""
    raw_actor = None
    if isinstance(payload, dict) and isinstance(payload.get("actor_id"), str):
        raw_actor = payload["actor_id"]
    elif actor_id_query:
        raw_actor = actor_id_query
    scoped_actor = (
        build_scoped_actor_id(auth_ctx.user.id, raw_actor) if raw_actor else header_actor_id
    )
    removed = leave_dataset_presence(db, dataset_id=dataset_id, actor_id=scoped_actor)
    return {"ok": True, "removed": removed}


@presence_router.post(
    "/datasets/{dataset_id}/episodes/{episode_id}/lock/force-release",
    response_model=DatasetPresenceResponse,
)
def post_force_release_episode_lock(
    dataset_id: str,
    episode_id: str,
    acquire: bool = Query(default=False),
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_manage_members")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> DatasetPresenceResponse:
    """Force-release another member's active episode lock (team Owner / Admin only)."""
    result = force_release_episode_lock(
        db,
        dataset_id=dataset_id,
        team=auth_ctx.team,
        episode_id=episode_id,
        requester_actor_id=actor_id,
        requester_user=auth_ctx.user,
        requester_can_edit=bool(auth_ctx.permissions.can_edit),
        acquire_for_requester=acquire,
    )
    if result is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Episode '{episode_id}' not found",
        )
    return result


@presence_router.get(
    "/teams/{team_id}/presence",
    response_model=TeamPresenceResponse,
)
def get_team_presence(
    auth_ctx: AuthorizedTeamContext = Depends(require_team_permission("can_view")),
    db: Session = Depends(get_db),
) -> TeamPresenceResponse:
    """List active collaborators across all datasets belonging to ``team_id``."""
    return list_team_presence(db, team_id=auth_ctx.team.id)
