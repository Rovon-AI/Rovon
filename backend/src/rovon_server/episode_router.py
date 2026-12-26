"""HTTP API routes for curated episode queries, curation mutations, and Undo/Redo history."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.orm import Session

from .authorization import (
    AuthorizedDatasetContext,
    AuthorizedEpisodeContext,
    require_dataset_permission,
    require_episode_permission,
)
from .database import get_db
from .editor import (
    EditConflictError,
    EditNotFoundError,
    EditValidationError,
    bulk_delete_episodes,
    bulk_restore_episodes,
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
    update_episode_subtasks,
    update_episode_task,
)
from .editor_reset import (
    ResetOptions,
    preview_reset_episodes,
    reset_episodes,
)
from .models import (
    BulkDeleteEpisodesRequest,
    BulkRestoreEpisodesRequest,
    CuratedEpisodeDetail,
    EditHistoryState,
    EditMutationResult,
    EpisodeStatusResult,
    EpisodeSummary,
    EpisodeTelemetryResponse,
    MergeEpisodesRequest,
    PaginatedDatasetEpisodesResponse,
    ParquetPreviewResponse,
    ReorderClipsRequest,
    ResetEpisodesPreviewRequest,
    ResetEpisodesPreviewResponse,
    ResetEpisodesRequest,
    ResolvedDatasetEpisodesResponse,
    SkipHistoryConflictRequest,
    SplitEpisodeRequest,
    TrimEpisodeRequest,
    UnmergeClipRequest,
    UpdateSubtasksRequest,
    UpdateTaskRequest,
)
from .router_common import _raise_edit_conflict_http_error, get_actor_id
from .services import (
    DEFAULT_EPISODE_PAGE_LIMIT,
    MAX_EPISODE_PAGE_LIMIT,
    get_episode_detail,
    get_episode_parquet_preview,
    get_episode_telemetry,
    list_episodes,
    list_paginated_dataset_episodes,
    list_resolved_dataset_episodes,
    set_episode_deleted,
)

router = APIRouter()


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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


@router.post("/datasets/{dataset_id}/episodes/bulk-delete", response_model=EditMutationResult)
def post_bulk_delete_episodes(
    dataset_id: str,
    payload: BulkDeleteEpisodesRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Logically mark 1+ curated episodes as deleted in a single undoable operation."""
    try:
        res = bulk_delete_episodes(
            dataset_id,
            payload.episode_ids,
            expected_versions=payload.expected_versions,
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
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


@router.post("/datasets/{dataset_id}/episodes/bulk-restore", response_model=EditMutationResult)
def post_bulk_restore_episodes(
    dataset_id: str,
    payload: BulkRestoreEpisodesRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Restore 1+ logically deleted curated episodes in a single undoable operation."""
    try:
        res = bulk_restore_episodes(
            dataset_id,
            payload.episode_ids,
            expected_versions=payload.expected_versions,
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
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


@router.post(
    "/datasets/{dataset_id}/episodes/reset/preview",
    response_model=ResetEpisodesPreviewResponse,
)
def post_preview_reset_episodes(
    dataset_id: str,
    payload: ResetEpisodesPreviewRequest,
    _auth: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    db: Session = Depends(get_db),
) -> ResetEpisodesPreviewResponse:
    """Preview affected episodes (including Split/Merge groups) before an episode-level reset."""
    options = ResetOptions(
        reset_structure=payload.reset_structure,
        reset_trim=payload.reset_trim,
        reset_task=payload.reset_task,
        reset_subtasks=payload.reset_subtasks,
        reset_deleted=payload.reset_deleted,
    )
    try:
        return preview_reset_episodes(dataset_id, payload.episode_ids, options, session=db)
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/datasets/{dataset_id}/episodes/reset", response_model=EditMutationResult)
def post_reset_episodes(
    dataset_id: str,
    payload: ResetEpisodesRequest,
    auth_ctx: AuthorizedDatasetContext = Depends(require_dataset_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Reset 1+ curated episodes back toward import state in a single undoable operation."""
    options = ResetOptions(
        reset_structure=payload.reset_structure,
        reset_trim=payload.reset_trim,
        reset_task=payload.reset_task,
        reset_subtasks=payload.reset_subtasks,
        reset_deleted=payload.reset_deleted,
    )
    try:
        res = _attach_episode_detail(
            reset_episodes(
                dataset_id,
                payload.episode_ids,
                options,
                expected_versions=payload.expected_versions,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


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
        res = skip_history_conflict(
            dataset_id,
            direction=payload.direction,
            actor_id=actor_id,
            session=db,
        )
        db.commit()
        return res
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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


@router.post("/episodes/{episode_id}/trim/reset", response_model=EditMutationResult)
def post_reset_trim_episode(
    episode_id: str,
    expected_version: int = Query(..., ge=1),
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Restore each clip in a curated episode to its full underlying source length."""
    try:
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


@router.put("/episodes/{episode_id}/subtasks", response_model=EditMutationResult)
def put_update_episode_subtasks(
    episode_id: str,
    payload: UpdateSubtasksRequest,
    auth_ctx: AuthorizedEpisodeContext = Depends(require_episode_permission("can_edit")),
    actor_id: str = Depends(get_actor_id),
    db: Session = Depends(get_db),
) -> EditMutationResult:
    """Replace contiguous half-open subtask segments for a curated episode."""
    try:
        res = _attach_episode_detail(
            update_episode_subtasks(
                episode_id,
                payload.subtasks,
                expected_version=payload.expected_version,
                actor_id=actor_id,
                editor_user_id=auth_ctx.user.id,
                session=db,
            ),
            db,
            actor_id,
        )
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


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
        res = _attach_episode_detail(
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
        db.commit()
        return res
    except EditNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)


@router.delete("/episodes/{episode_id}", response_model=EpisodeStatusResult)
def delete_episode(
    episode_id: str,
    expected_version: int = Query(..., ge=1),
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
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    db.commit()
    return result


@router.post("/episodes/{episode_id}/restore", response_model=EpisodeStatusResult)
def restore_episode(
    episode_id: str,
    expected_version: int = Query(..., ge=1),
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
    except EditValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except EditConflictError as exc:
        _raise_edit_conflict_http_error(exc)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    db.commit()
    return result
