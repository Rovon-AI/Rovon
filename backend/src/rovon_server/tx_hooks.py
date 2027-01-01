"""Transaction-bound SQLAlchemy post-commit callbacks cleared safely on rollback."""

from __future__ import annotations

import logging
from collections.abc import Callable

from sqlalchemy import event
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

_AFTER_COMMIT_KEY = "_rovon_after_commit_callbacks"
_AFTER_ROLLBACK_KEY = "_rovon_after_rollback_callbacks"

PostCommitCallback = Callable[[], object]


def defer_after_commit(session: Session, callback: PostCommitCallback) -> None:
    """Queue ``callback`` to run strictly after ``session`` commits, discarding it on rollback.

    Why not ``event.listen(session, "after_commit", ..., once=True)``: SQLAlchemy only
    auto-removes a ``once=True`` listener when the event *fires*, not when a transaction
    rolls back. On a reused session, a rolled-back delete or job submission would
    otherwise fire spuriously during a later unrelated commit.
    """
    callbacks: list[PostCommitCallback] = session.info.setdefault(_AFTER_COMMIT_KEY, [])
    callbacks.append(callback)


def defer_on_rollback(session: Session, callback: PostCommitCallback) -> None:
    """Queue a compensating ``callback`` to run if ``session`` rolls back, discarding on commit."""
    callbacks: list[PostCommitCallback] = session.info.setdefault(_AFTER_ROLLBACK_KEY, [])
    callbacks.append(callback)


@event.listens_for(Session, "after_commit")
def _run_deferred_after_commit(session: Session) -> None:
    session.info.pop(_AFTER_ROLLBACK_KEY, None)
    callbacks: list[PostCommitCallback] | None = session.info.pop(_AFTER_COMMIT_KEY, None)
    if not callbacks:
        return
    for callback in callbacks:
        try:
            callback()
        except Exception:
            logger.exception("Deferred after_commit callback failed")


@event.listens_for(Session, "after_rollback")
def _discard_deferred_after_rollback(session: Session) -> None:
    session.info.pop(_AFTER_COMMIT_KEY, None)
    rb_callbacks: list[PostCommitCallback] | None = session.info.pop(_AFTER_ROLLBACK_KEY, None)
    if not rb_callbacks:
        return
    for callback in reversed(rb_callbacks):
        try:
            callback()
        except Exception:
            logger.exception("Rollback compensating callback failed")
