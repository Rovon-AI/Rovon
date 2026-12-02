"""HTTP API route handlers for TickLab.

Kept intentionally thin: all Parquet parsing, database queries, import validation,
export rebuilding, and HTTP Range calculations live in dedicated service modules.
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from sqlalchemy.orm import Session
from starlette.background import BackgroundTask

from .database import get_db
from .exporter import ExportNotFoundError, ExportValidationError, export_dataset_zip
from .importer import DatasetConflictError, ImportValidationError, import_dataset_zip
from .models import (
    DatasetSummary,
    EpisodeDetail,
    EpisodeStatusResult,
    EpisodeSummary,
    ImportDatasetResult,
    ScanResult,
)
from .scanner import scan_datasets
from .services import (
    MAX_RANGE_CHUNK_BYTES,
    InvalidRangeError,
    get_episode_detail,
    iter_file_range,
    list_datasets,
    list_episodes,
    parse_byte_range,
    resolve_dataset_video_path,
    resolve_episode_video_path,
    set_episode_deleted,
)

UPLOAD_CHUNK_BYTES = 1_048_576  # 1 MiB streaming buffer for ZIP uploads

router = APIRouter(prefix="/api", tags=["ticklab"])


@router.post("/scan", response_model=ScanResult)
def post_scan(db: Session = Depends(get_db)) -> ScanResult:
    """Scan local datasets directory and synchronize PostgreSQL index."""
    return scan_datasets(session=db)


@router.get("/datasets", response_model=list[DatasetSummary])
def get_datasets(db: Session = Depends(get_db)) -> list[DatasetSummary]:
    """List all indexed LeRobot datasets."""
    return list_datasets(session=db)


@router.post("/datasets/import", response_model=ImportDatasetResult)
def post_import_dataset(
    file: UploadFile = File(...),
    dataset_name: str | None = Form(default=None),
    db: Session = Depends(get_db),
) -> ImportDatasetResult:
    """Upload a LeRobot v3.0+ ZIP archive, validate it, and index it into TickLab."""
    with tempfile.NamedTemporaryFile(suffix=".zip", delete=False) as tmp_file:
        tmp_path = Path(tmp_file.name)
        while chunk := file.file.read(UPLOAD_CHUNK_BYTES):
            tmp_file.write(chunk)

    try:
        return import_dataset_zip(
            zip_path=tmp_path,
            original_filename=file.filename or "dataset.zip",
            dataset_name=dataset_name,
            session=db,
        )
    except DatasetConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ImportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    finally:
        tmp_path.unlink(missing_ok=True)


@router.get("/datasets/{dataset_id}/export")
def get_export_dataset(
    dataset_id: str,
    db: Session = Depends(get_db),
) -> FileResponse:
    """Rebuild a clean LeRobot v3.0+ ZIP excluding deleted episodes and stream it."""
    try:
        temp_dir, zip_path, download_filename = export_dataset_zip(dataset_id, session=db)
    except ExportNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ExportValidationError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return FileResponse(
        path=zip_path,
        media_type="application/zip",
        filename=download_filename,
        background=BackgroundTask(shutil.rmtree, temp_dir, ignore_errors=True),
    )


@router.get("/datasets/{dataset_id}/episodes", response_model=list[EpisodeSummary])
def get_dataset_episodes(
    dataset_id: str,
    q: str | None = Query(default=None, description="Optional filter on task text or episode index"),
    db: Session = Depends(get_db),
) -> list[EpisodeSummary]:
    """List episodes for a dataset with optional search filtering."""
    episodes = list_episodes(dataset_id=dataset_id, query=q, session=db)
    if episodes is None:
        raise HTTPException(status_code=404, detail=f"Dataset '{dataset_id}' not found")
    return episodes


@router.get("/episodes/{episode_id}", response_model=EpisodeDetail)
def get_episode(
    episode_id: str,
    db: Session = Depends(get_db),
) -> EpisodeDetail:
    """Fetch full episode metadata, camera video segments, and Parquet preview rows."""
    detail = get_episode_detail(episode_id, session=db)
    if detail is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return detail


@router.delete("/episodes/{episode_id}", response_model=EpisodeStatusResult)
def delete_episode(
    episode_id: str,
    db: Session = Depends(get_db),
) -> EpisodeStatusResult:
    """Logically mark an episode as deleted (non-destructive; reversible via restore)."""
    result = set_episode_deleted(episode_id, is_deleted=True, session=db)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return result


@router.post("/episodes/{episode_id}/restore", response_model=EpisodeStatusResult)
def restore_episode(
    episode_id: str,
    db: Session = Depends(get_db),
) -> EpisodeStatusResult:
    """Restore a logically deleted episode (Undo)."""
    result = set_episode_deleted(episode_id, is_deleted=False, session=db)
    if result is None:
        raise HTTPException(status_code=404, detail=f"Episode '{episode_id}' not found")
    return result


def _build_video_stream_response(video_path: Path, request: Request) -> Response:
    """Serve an MP4 file with HTTP caching headers and bounded HTTP Range (206) support."""
    file_stat = video_path.stat()
    file_size = file_stat.st_size
    etag = f'"{file_stat.st_mtime_ns:x}-{file_size:x}"'
    base_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
        "ETag": etag,
    }

    range_header = request.headers.get("range")
    if_range = request.headers.get("if-range")
    if range_header and if_range:
        stripped_if_range = if_range.strip()
        if (stripped_if_range.startswith('"') or stripped_if_range.startswith('W/"')) and stripped_if_range != etag:
            range_header = None

    is_head = request.method == "HEAD"

    if not range_header:
        if request.headers.get("if-none-match", "").strip() == etag:
            return Response(status_code=304, headers=base_headers)
        headers = {
            **base_headers,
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
        start, end = parse_byte_range(
            range_header,
            file_size,
            max_range_bytes=MAX_RANGE_CHUNK_BYTES,
        )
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
        **base_headers,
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


@router.api_route(
    "/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}",
    methods=["GET", "HEAD"],
)
def stream_dataset_video(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    request: Request,
    db: Session = Depends(get_db),
) -> Response:
    """Stream a physical dataset camera MP4 shard with bounded HTTP Range support."""
    video_path = resolve_dataset_video_path(
        dataset_id, camera_key, chunk_index, file_index, session=db
    )
    if video_path is None:
        raise HTTPException(
            status_code=404,
            detail=(
                f"Video stream not found for dataset '{dataset_id}' camera '{camera_key}' "
                f"(chunk {chunk_index}, file {file_index})"
            ),
        )
    return _build_video_stream_response(video_path, request)


@router.api_route("/episodes/{episode_id}/videos/{camera_key}", methods=["GET", "HEAD"])
def stream_episode_video(
    episode_id: str,
    camera_key: str,
    request: Request,
    db: Session = Depends(get_db),
) -> Response:
    """Stream an episode's MP4 file with bounded HTTP Range (206 Partial Content) support."""
    video_path = resolve_episode_video_path(episode_id, camera_key, session=db)
    if video_path is None:
        raise HTTPException(
            status_code=404,
            detail=f"Video stream not found for episode '{episode_id}' camera '{camera_key}'",
        )
    return _build_video_stream_response(video_path, request)
