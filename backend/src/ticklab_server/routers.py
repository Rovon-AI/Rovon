"""HTTP API route handlers for TickLab.

Kept intentionally thin: all Parquet parsing, database queries, and HTTP Range
calculations live in ``scanner.py`` and ``services.py``.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse

from .models import DatasetSummary, EpisodeDetail, EpisodeSummary, ScanResult
from .scanner import scan_datasets
from .services import (
    InvalidRangeError,
    get_episode_detail,
    iter_file_range,
    list_datasets,
    list_episodes,
    parse_byte_range,
    resolve_episode_video_path,
)

router = APIRouter(prefix="/api", tags=["ticklab"])


@router.post("/scan", response_model=ScanResult)
def post_scan() -> ScanResult:
    """Scan local datasets directory and synchronize SQLite index."""
    return scan_datasets()


@router.get("/datasets", response_model=list[DatasetSummary])
def get_datasets() -> list[DatasetSummary]:
    """List all indexed LeRobot datasets."""
    return list_datasets()


@router.get("/datasets/{dataset_id}/episodes", response_model=list[EpisodeSummary])
def get_dataset_episodes(
    dataset_id: str,
    q: str | None = Query(default=None, description="Optional filter on task text or episode index"),
) -> list[EpisodeSummary]:
    """List episodes for a dataset with optional search filtering."""
    episodes = list_episodes(dataset_id=dataset_id, query=q)
    if episodes is None:
        raise HTTPException(status_code=404, detail=f"Dataset '{dataset_id}' not found")
    return episodes


@router.get("/episodes/{episode_id}", response_model=EpisodeDetail)
def get_episode(episode_id: str) -> EpisodeDetail:
    """Fetch full episode metadata, camera video segments, and Parquet preview rows."""
    detail = get_episode_detail(episode_id)
    if detail is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return detail


@router.api_route("/episodes/{episode_id}/videos/{camera_key}", methods=["GET", "HEAD"])
def stream_episode_video(episode_id: str, camera_key: str, request: Request) -> Response:
    """Stream an episode's MP4 file with full HTTP Range (206 Partial Content) support."""
    video_path = resolve_episode_video_path(episode_id, camera_key)
    if video_path is None:
        raise HTTPException(
            status_code=404,
            detail=f"Video stream not found for episode '{episode_id}' camera '{camera_key}'",
        )

    file_size = video_path.stat().st_size
    range_header = request.headers.get("range")
    is_head = request.method == "HEAD"

    if not range_header:
        headers = {
            "Accept-Ranges": "bytes",
            "Content-Length": str(file_size),
        }
        if is_head:
            return Response(status_code=200, media_type="video/mp4", headers=headers)
        return StreamingResponse(
            iter_file_range(video_path, 0, file_size - 1),
            status_code=200,
            media_type="video/mp4",
            headers=headers,
        )

    try:
        start, end = parse_byte_range(range_header, file_size)
    except InvalidRangeError as exc:
        return Response(
            status_code=416,
            headers={
                "Accept-Ranges": "bytes",
                "Content-Range": f"bytes */{file_size}",
            },
            content=str(exc),
        )

    content_length = end - start + 1
    headers = {
        "Accept-Ranges": "bytes",
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Content-Length": str(content_length),
    }
    if is_head:
        return Response(status_code=206, media_type="video/mp4", headers=headers)

    return StreamingResponse(
        iter_file_range(video_path, start, end),
        status_code=206,
        media_type="video/mp4",
        headers=headers,
    )
