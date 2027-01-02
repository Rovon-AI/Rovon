"""HTTP API routes for MP4 shard Range streaming, JPEG frame extraction, sprites, and TLB1 blocks."""

from __future__ import annotations

import hashlib
from contextlib import ExitStack
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse, StreamingResponse
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from .auth import require_authenticated_user
from .authorization import (
    authorize_dataset_access,
    authorize_episode_access,
    run_with_short_lived_db,
)
from .database import User
from .media_paths import (
    resolve_dataset_sprite_block_key_specs,
    resolve_dataset_telemetry_block_key_specs,
    resolve_dataset_video_key,
    resolve_episode_first_frame_key_target,
    resolve_episode_video_key,
)
from .services import (
    resolve_dataset_sprite_block_specs,
    resolve_dataset_telemetry_block_specs,
    resolve_dataset_video_path,
    resolve_episode_first_frame_target,
    resolve_episode_video_path,
)
from .storage_backend import get_storage_backend
from .storage_s3 import RangeNotSatisfiableError, S3StorageBackend
from .telemetry_blocks import (
    TELEMETRY_BLOCK_FORMAT_VERSION,
    TelemetryBlockError,
    TelemetrySlotSpec,
    compute_telemetry_block_fingerprint,
    get_or_build_telemetry_block,
)
from .video_frame import (
    DEFAULT_FRAME_MAX_WIDTH,
    MAX_FRAME_MAX_WIDTH,
    MIN_FRAME_MAX_WIDTH,
    VideoFrameExtractionError,
    extract_video_frame_jpeg,
)
from .video_sprites import (
    SPRITE_FORMAT_VERSION,
    SpriteGenerationError,
    SpriteSlotSpec,
    compute_sprite_fingerprint,
    get_or_build_sprite_sheet,
)

router = APIRouter()


def _build_video_stream_response(video_path: Path, request: Request) -> Response:
    """Serve an MP4 shard using Starlette FileResponse (zero-copy sendfile + HTTP Range/ETag)."""
    stat_result = video_path.stat()
    file_response = FileResponse(
        path=video_path,
        media_type="video/mp4",
        stat_result=stat_result,
        headers={"Cache-Control": "private, max-age=3600"},
    )
    etag = file_response.headers.get("etag", "")
    if (
        not request.headers.get("range")
        and etag
        and request.headers.get("if-none-match", "").strip() == etag
    ):
        return Response(
            status_code=304,
            headers={
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, max-age=3600",
                "ETag": etag,
                "Last-Modified": file_response.headers.get("last-modified", ""),
            },
        )
    return file_response


def _build_s3_video_stream_response(
    backend: S3StorageBackend,
    key: str,
    request: Request,
    *,
    not_found_detail: str,
) -> Response:
    """Serve an S3-backed MP4 shard via presigned 302 redirect or App Range proxy."""
    try:
        target = backend.resolve_media_target(key, content_type="video/mp4")
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=not_found_detail) from exc

    if target.mode == "presigned" and target.url:
        return RedirectResponse(
            url=target.url,
            status_code=302,
            headers={"Cache-Control": "private, no-store"},
        )

    if request.method == "HEAD":
        obj_stat = backend.stat(key)
        if obj_stat is None:
            raise HTTPException(status_code=404, detail=not_found_detail)
        headers: dict[str, str] = {
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, max-age=3600",
            "Content-Length": str(obj_stat.size),
            "Content-Type": "video/mp4",
        }
        if obj_stat.etag:
            headers["ETag"] = obj_stat.etag
        return Response(status_code=200, headers=headers)

    if_none_match = request.headers.get("if-none-match", "").strip()
    if not request.headers.get("range") and if_none_match:
        obj_stat = backend.stat(key)
        if obj_stat is not None and obj_stat.etag and if_none_match == obj_stat.etag:
            return Response(
                status_code=304,
                headers={
                    "Accept-Ranges": "bytes",
                    "Cache-Control": "private, max-age=3600",
                    "ETag": obj_stat.etag,
                },
            )

    try:
        status_code, headers, body_iter = backend.open_range_stream(
            key,
            request.headers.get("range"),
            content_type="video/mp4",
        )
    except RangeNotSatisfiableError as exc:
        raise HTTPException(status_code=416, detail=str(exc)) from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=not_found_detail) from exc

    return StreamingResponse(body_iter, status_code=status_code, headers=headers)


@router.get("/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}/frame")
async def get_dataset_video_frame(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    request: Request,
    t: float = Query(default=0.0, ge=0.0),
    w: int = Query(default=DEFAULT_FRAME_MAX_WIDTH, ge=MIN_FRAME_MAX_WIDTH, le=MAX_FRAME_MAX_WIDTH),
    fast: bool = Query(default=False),
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a fast still-frame JPEG preview near timestamp ``t`` while the MP4 stream buffers."""
    user_id = current_user.id
    backend = get_storage_backend()

    if isinstance(backend, S3StorageBackend):
        def _authorize_key(db: Session) -> str | None:
            fresh_user = db.get(User, user_id)
            if fresh_user is None:
                raise HTTPException(status_code=401, detail="Authentication required.")
            authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
            return resolve_dataset_video_key(
                dataset_id, camera_key, chunk_index, file_index, session=db
            )

        obj_key = await run_with_short_lived_db(request.app, _authorize_key)
        if obj_key is None:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"Video stream not found for dataset '{dataset_id}' camera '{camera_key}' "
                    f"(chunk {chunk_index}, file {file_index})"
                ),
            )
        obj_stat = await run_in_threadpool(backend.stat, obj_key)
        if obj_stat is None:
            raise HTTPException(status_code=404, detail="Video shard file is unavailable")
        etag_basis = obj_stat.etag or f"{obj_stat.size}"
        etag = f'"{etag_basis.strip(chr(34))}-{round(t, 3):.3f}-{w}-{int(fast)}"'
        if request.headers.get("if-none-match", "").strip() == etag:
            return Response(
                status_code=304,
                headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
            )

        def _extract_s3() -> bytes:
            with backend.materialize_local_path(obj_key) as local_video:
                return extract_video_frame_jpeg(local_video, t, w, fast=fast)

        try:
            jpeg_bytes = await run_in_threadpool(_extract_s3)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail="Video shard file is unavailable") from exc
        except VideoFrameExtractionError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return Response(
            content=jpeg_bytes,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
        )

    def _authorize_and_resolve(db: Session) -> Path | None:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
        return resolve_dataset_video_path(
            dataset_id, camera_key, chunk_index, file_index, session=db
        )

    video_path = await run_with_short_lived_db(request.app, _authorize_and_resolve)

    if video_path is None or not video_path.is_file():
        raise HTTPException(
            status_code=404,
            detail=(
                f"Video stream not found for dataset '{dataset_id}' camera '{camera_key}' "
                f"(chunk {chunk_index}, file {file_index})"
            ),
        )

    try:
        stat_result = video_path.stat()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="Video shard file is unavailable") from exc

    etag = f'"{stat_result.st_mtime_ns:x}-{stat_result.st_size:x}-{round(t, 3):.3f}-{w}-{int(fast)}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
        )

    try:
        jpeg_bytes = await run_in_threadpool(extract_video_frame_jpeg, video_path, t, w, fast=fast)
    except VideoFrameExtractionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=jpeg_bytes,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
    )


@router.get("/episodes/{episode_id}/frame/{camera_key}")
async def get_episode_fast_frame(
    episode_id: str,
    camera_key: str,
    request: Request,
    w: int = Query(default=DEFAULT_FRAME_MAX_WIDTH, ge=MIN_FRAME_MAX_WIDTH, le=MAX_FRAME_MAX_WIDTH),
    fast: bool = Query(default=True),
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a fast first-frame JPEG for an edited or uncached curated episode."""
    user_id = current_user.id
    backend = get_storage_backend()

    if isinstance(backend, S3StorageBackend):
        def _authorize_key_target(db: Session) -> tuple[str, float] | None:
            fresh_user = db.get(User, user_id)
            if fresh_user is None:
                raise HTTPException(status_code=401, detail="Authentication required.")
            authorize_episode_access(db, fresh_user, episode_id, "can_view")
            return resolve_episode_first_frame_key_target(episode_id, camera_key, session=db)

        key_target = await run_with_short_lived_db(request.app, _authorize_key_target)
        if key_target is None:
            raise HTTPException(
                status_code=404,
                detail=f"Preview frame not found for episode '{episode_id}' camera '{camera_key}'",
            )
        obj_key, target_ts = key_target
        obj_stat = await run_in_threadpool(backend.stat, obj_key)
        if obj_stat is None:
            raise HTTPException(status_code=404, detail="Video shard file is unavailable")
        etag_basis = obj_stat.etag or f"{obj_stat.size}"
        etag = f'"{etag_basis.strip(chr(34))}-{round(target_ts, 3):.3f}-{w}-{int(fast)}"'
        if request.headers.get("if-none-match", "").strip() == etag:
            return Response(
                status_code=304,
                headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
            )

        def _extract_s3() -> bytes:
            with backend.materialize_local_path(obj_key) as local_video:
                return extract_video_frame_jpeg(local_video, target_ts, w, fast=fast)

        try:
            jpeg_bytes = await run_in_threadpool(_extract_s3)
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail="Video shard file is unavailable") from exc
        except VideoFrameExtractionError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return Response(
            content=jpeg_bytes,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
        )

    def _authorize_and_resolve(db: Session) -> tuple[Path, float] | None:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_episode_access(db, fresh_user, episode_id, "can_view")
        return resolve_episode_first_frame_target(episode_id, camera_key, session=db)

    target = await run_with_short_lived_db(request.app, _authorize_and_resolve)
    if target is None:
        raise HTTPException(
            status_code=404,
            detail=f"Preview frame not found for episode '{episode_id}' camera '{camera_key}'",
        )
    video_path, target_ts = target
    try:
        stat_result = video_path.stat()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="Video shard file is unavailable") from exc

    etag = f'"{stat_result.st_mtime_ns:x}-{stat_result.st_size:x}-{round(target_ts, 3):.3f}-{w}-{int(fast)}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
        )

    try:
        jpeg_bytes = await run_in_threadpool(
            extract_video_frame_jpeg, video_path, target_ts, w, fast=fast
        )
    except VideoFrameExtractionError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=jpeg_bytes,
        media_type="image/jpeg",
        headers={"Cache-Control": "private, max-age=3600", "ETag": etag},
    )


@router.get("/datasets/{dataset_id}/sprites/{camera_key}/{block_index}")
async def get_dataset_camera_sprite(
    dataset_id: str,
    camera_key: str,
    block_index: int,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a lazy-generated disk-cached 10x10 WebP sprite sheet for 100 source episodes."""
    if block_index < 0:
        raise HTTPException(status_code=404, detail="Sprite block index must be non-negative")

    user_id = current_user.id
    backend = get_storage_backend()

    if isinstance(backend, S3StorageBackend):
        def _authorize_sprite_keys(db: Session):
            fresh_user = db.get(User, user_id)
            if fresh_user is None:
                raise HTTPException(status_code=401, detail="Authentication required.")
            authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
            return resolve_dataset_sprite_block_key_specs(
                dataset_id, camera_key, block_index, session=db
            )

        key_specs = await run_with_short_lived_db(request.app, _authorize_sprite_keys)
        if not key_specs:
            raise HTTPException(
                status_code=404,
                detail=f"Sprite block {block_index} not found for '{dataset_id}' camera '{camera_key}'",
            )

        def _compute_s3_sprite_fp() -> str:
            digest = hashlib.sha256(f"{SPRITE_FORMAT_VERSION}|s3|".encode())
            stat_cache: dict[str, tuple[int, str]] = {}
            for spec in sorted(key_specs, key=lambda item: item.slot):
                if spec.key not in stat_cache:
                    st = backend.stat(spec.key)
                    stat_cache[spec.key] = (st.size if st else -1, st.etag or "" if st else "")
                sz, et = stat_cache[spec.key]
                digest.update(f"{spec.slot}|{spec.key}|{sz}|{et}|{round(spec.from_timestamp, 3):.3f}\n".encode())
            return digest.hexdigest()[:16]

        fingerprint = await run_in_threadpool(_compute_s3_sprite_fp)
        etag = f'"{fingerprint}"'
        if request.headers.get("if-none-match", "").strip() == etag:
            return Response(
                status_code=304,
                headers={"Cache-Control": "private, max-age=86400", "ETag": etag},
            )

        def _build_s3_sprite():
            with ExitStack() as stack:
                local_by_key: dict[str, Path] = {}
                local_specs: list[SpriteSlotSpec] = []
                for spec in key_specs:
                    if spec.key not in local_by_key:
                        local_by_key[spec.key] = stack.enter_context(
                            backend.materialize_local_path(spec.key)
                        )
                    local_specs.append(
                        SpriteSlotSpec(
                            slot=spec.slot,
                            video_path=local_by_key[spec.key],
                            from_timestamp=spec.from_timestamp,
                        )
                    )
                return get_or_build_sprite_sheet(
                    dataset_id, camera_key, block_index, local_specs, fingerprint
                )

        try:
            sprite = await run_in_threadpool(_build_s3_sprite)
        except SpriteGenerationError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return Response(
            content=sprite.content,
            media_type=sprite.media_type,
            headers={
                "Cache-Control": "private, max-age=86400",
                "ETag": etag,
                "X-Rovon-Sprite-Cols": str(sprite.cols),
                "X-Rovon-Sprite-Rows": str(sprite.rows),
                "X-Rovon-Sprite-Tile-Width": str(sprite.tile_width),
                "X-Rovon-Sprite-Tile-Height": str(sprite.tile_height),
            },
        )

    def _authorize_and_resolve(db: Session):
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
        return resolve_dataset_sprite_block_specs(dataset_id, camera_key, block_index, session=db)

    slot_specs = await run_with_short_lived_db(request.app, _authorize_and_resolve)
    if not slot_specs:
        raise HTTPException(
            status_code=404,
            detail=f"Sprite block {block_index} not found for '{dataset_id}' camera '{camera_key}'",
        )

    fingerprint = compute_sprite_fingerprint(slot_specs)
    etag = f'"{fingerprint}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=86400", "ETag": etag},
        )

    try:
        sprite = await run_in_threadpool(
            get_or_build_sprite_sheet,
            dataset_id,
            camera_key,
            block_index,
            slot_specs,
            fingerprint,
        )
    except SpriteGenerationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=sprite.content,
        media_type=sprite.media_type,
        headers={
            "Cache-Control": "private, max-age=86400",
            "ETag": etag,
            "X-Rovon-Sprite-Cols": str(sprite.cols),
            "X-Rovon-Sprite-Rows": str(sprite.rows),
            "X-Rovon-Sprite-Tile-Width": str(sprite.tile_width),
            "X-Rovon-Sprite-Tile-Height": str(sprite.tile_height),
        },
    )


@router.get("/datasets/{dataset_id}/telemetry/blocks/{block_index}")
async def get_dataset_telemetry_block(
    dataset_id: str,
    block_index: int,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Serve a lazy-generated disk-cached TLB1 binary telemetry block for 100 episodes."""
    if block_index < 0:
        raise HTTPException(status_code=404, detail="Telemetry block index must be non-negative")

    user_id = current_user.id
    backend = get_storage_backend()

    if isinstance(backend, S3StorageBackend):
        def _authorize_tel_keys(db: Session):
            fresh_user = db.get(User, user_id)
            if fresh_user is None:
                raise HTTPException(status_code=401, detail="Authentication required.")
            authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
            return resolve_dataset_telemetry_block_key_specs(dataset_id, block_index, session=db)

        resolved_keys = await run_with_short_lived_db(request.app, _authorize_tel_keys)
        if resolved_keys is None or not resolved_keys.slot_specs:
            raise HTTPException(
                status_code=404,
                detail=f"Telemetry block {block_index} not found for dataset '{dataset_id}'",
            )

        def _compute_s3_tel_fp() -> str:
            digest = hashlib.sha256(
                f"{TELEMETRY_BLOCK_FORMAT_VERSION}|s3|{int(resolved_keys.fps)}|"
                f"{list(resolved_keys.state_names)}|{list(resolved_keys.action_names)}\n".encode()
            )
            stat_cache: dict[str, tuple[int, str]] = {}
            for spec in sorted(resolved_keys.slot_specs, key=lambda item: item.slot):
                if spec.key not in stat_cache:
                    st = backend.stat(spec.key)
                    stat_cache[spec.key] = (st.size if st else -1, st.etag or "" if st else "")
                sz, et = stat_cache[spec.key]
                digest.update(
                    f"{spec.slot}|{spec.episode_index}|{spec.key}|{sz}|{et}|{spec.length}\n".encode()
                )
            return digest.hexdigest()[:16]

        fingerprint = await run_in_threadpool(_compute_s3_tel_fp)
        etag = f'"{fingerprint}"'
        if request.headers.get("if-none-match", "").strip() == etag:
            return Response(
                status_code=304,
                headers={"Cache-Control": "private, max-age=86400", "ETag": etag},
            )

        def _build_s3_tel():
            with ExitStack() as stack:
                local_by_key: dict[str, Path] = {}
                local_specs: list[TelemetrySlotSpec] = []
                for spec in resolved_keys.slot_specs:
                    if spec.key not in local_by_key:
                        local_by_key[spec.key] = stack.enter_context(
                            backend.materialize_local_path(spec.key)
                        )
                    local_specs.append(
                        TelemetrySlotSpec(
                            slot=spec.slot,
                            episode_index=spec.episode_index,
                            parquet_path=local_by_key[spec.key],
                            length=spec.length,
                        )
                    )
                return get_or_build_telemetry_block(
                    dataset_id,
                    block_index,
                    local_specs,
                    resolved_keys.state_names,
                    resolved_keys.action_names,
                    resolved_keys.fps,
                    fingerprint,
                )

        try:
            block = await run_in_threadpool(_build_s3_tel)
        except TelemetryBlockError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return Response(
            content=block.content,
            media_type="application/octet-stream",
            headers={
                "Cache-Control": "private, max-age=86400",
                "ETag": etag,
                "X-Rovon-Telemetry-Slots": str(block.slot_count),
                "X-Rovon-Telemetry-Samples": str(block.samples_per_slot),
                "X-Rovon-Telemetry-State-Dim": str(block.state_dim),
                "X-Rovon-Telemetry-Action-Dim": str(block.action_dim),
            },
        )

    def _authorize_and_resolve(db: Session):
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
        return resolve_dataset_telemetry_block_specs(dataset_id, block_index, session=db)

    resolved = await run_with_short_lived_db(request.app, _authorize_and_resolve)
    if resolved is None or not resolved.slot_specs:
        raise HTTPException(
            status_code=404,
            detail=f"Telemetry block {block_index} not found for dataset '{dataset_id}'",
        )

    fingerprint = compute_telemetry_block_fingerprint(
        resolved.slot_specs,
        resolved.state_names,
        resolved.action_names,
        resolved.fps,
    )
    etag = f'"{fingerprint}"'
    if request.headers.get("if-none-match", "").strip() == etag:
        return Response(
            status_code=304,
            headers={"Cache-Control": "private, max-age=86400", "ETag": etag},
        )

    try:
        block = await run_in_threadpool(
            get_or_build_telemetry_block,
            dataset_id,
            block_index,
            resolved.slot_specs,
            resolved.state_names,
            resolved.action_names,
            resolved.fps,
            fingerprint,
        )
    except TelemetryBlockError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    return Response(
        content=block.content,
        media_type="application/octet-stream",
        headers={
            "Cache-Control": "private, max-age=86400",
            "ETag": etag,
            "X-Rovon-Telemetry-Slots": str(block.slot_count),
            "X-Rovon-Telemetry-Samples": str(block.samples_per_slot),
            "X-Rovon-Telemetry-State-Dim": str(block.state_dim),
            "X-Rovon-Telemetry-Action-Dim": str(block.action_dim),
        },
    )


@router.api_route(
    "/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}",
    methods=["GET", "HEAD"],
)
async def stream_dataset_video(
    dataset_id: str,
    camera_key: str,
    chunk_index: int,
    file_index: int,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Stream a physical dataset camera MP4 shard with bounded HTTP Range support."""
    not_found_detail = (
        f"Video stream not found for dataset '{dataset_id}' camera '{camera_key}' "
        f"(chunk {chunk_index}, file {file_index})"
    )
    user_id = current_user.id
    backend = get_storage_backend()
    if isinstance(backend, S3StorageBackend):
        def _resolve_key(db: Session) -> str | None:
            fresh_user = db.get(User, user_id)
            if fresh_user is None:
                raise HTTPException(status_code=401, detail="Authentication required.")
            authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
            return resolve_dataset_video_key(
                dataset_id, camera_key, chunk_index, file_index, session=db
            )

        key = await run_with_short_lived_db(request.app, _resolve_key)
        if key is None:
            raise HTTPException(status_code=404, detail=not_found_detail)
        return await run_in_threadpool(
            _build_s3_video_stream_response,
            backend,
            key,
            request,
            not_found_detail=not_found_detail,
        )

    def _resolve_path(db: Session) -> Path | None:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_dataset_access(db, fresh_user, dataset_id, "can_view")
        return resolve_dataset_video_path(
            dataset_id, camera_key, chunk_index, file_index, session=db
        )

    video_path = await run_with_short_lived_db(request.app, _resolve_path)
    if video_path is None:
        raise HTTPException(status_code=404, detail=not_found_detail)
    return _build_video_stream_response(video_path, request)


@router.api_route("/episodes/{episode_id}/videos/{camera_key}", methods=["GET", "HEAD"])
async def stream_episode_video(
    episode_id: str,
    camera_key: str,
    request: Request,
    current_user: User = Depends(require_authenticated_user),
) -> Response:
    """Stream an episode's MP4 file with bounded HTTP Range (206 Partial Content) support."""
    not_found_detail = f"Video stream not found for episode '{episode_id}' camera '{camera_key}'"
    user_id = current_user.id
    backend = get_storage_backend()
    if isinstance(backend, S3StorageBackend):
        def _resolve_key(db: Session) -> str | None:
            fresh_user = db.get(User, user_id)
            if fresh_user is None:
                raise HTTPException(status_code=401, detail="Authentication required.")
            authorize_episode_access(db, fresh_user, episode_id, "can_view")
            return resolve_episode_video_key(episode_id, camera_key, session=db)

        key = await run_with_short_lived_db(request.app, _resolve_key)
        if key is None:
            raise HTTPException(status_code=404, detail=not_found_detail)
        return await run_in_threadpool(
            _build_s3_video_stream_response,
            backend,
            key,
            request,
            not_found_detail=not_found_detail,
        )

    def _resolve_path(db: Session) -> Path | None:
        fresh_user = db.get(User, user_id)
        if fresh_user is None:
            raise HTTPException(status_code=401, detail="Authentication required.")
        authorize_episode_access(db, fresh_user, episode_id, "can_view")
        return resolve_episode_video_path(episode_id, camera_key, session=db)

    video_path = await run_with_short_lived_db(request.app, _resolve_path)
    if video_path is None:
        raise HTTPException(status_code=404, detail=not_found_detail)
    return _build_video_stream_response(video_path, request)
