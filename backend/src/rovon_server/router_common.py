"""Shared FastAPI dependencies and HTTP error helpers for Rovon API routers."""

from __future__ import annotations

from typing import NoReturn

from fastapi import Depends, Header, HTTPException

from .auth import require_authenticated_user
from .authorization import build_scoped_actor_id
from .database import User
from .presence import EpisodeLockedError

DISCONNECT_POLL_INTERVAL_S = 0.25
CLIENT_CLOSED_REQUEST_STATUS = 499
ACTOR_ID_HEADER = "X-Rovon-Actor-Id"


def get_actor_id(
    current_user: User = Depends(require_authenticated_user),
    x_rovon_actor_id: str | None = Header(default=None, alias=ACTOR_ID_HEADER),
) -> str:
    """Bind the per-tab client actor identifier to the authenticated user for isolated Undo/Redo."""
    return build_scoped_actor_id(current_user.id, x_rovon_actor_id)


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
