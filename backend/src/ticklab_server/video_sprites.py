"""Lazy disk-cached WebP sprite sheet generator for 60fps episode scrub previews."""

from __future__ import annotations

import hashlib
import io
import math
import os
import tempfile
import threading
from collections import defaultdict
from collections.abc import Sequence
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import av
from PIL import Image, ImageOps, features

from .database import get_cache_dir

SPRITE_BLOCK_SIZE = 100
SPRITE_COLUMNS = 10
SPRITE_TILE_WIDTH = 240
SPRITE_TILE_HEIGHT = 135
SPRITE_WEBP_QUALITY = 75
SPRITE_WEBP_METHOD = 4
SPRITE_JPEG_QUALITY = 78
SPRITE_BG_RGB = (15, 23, 42)

_inflight_registry_lock = threading.Lock()
_inflight_block_locks: dict[tuple[str, str, int], threading.Lock] = {}


class SpriteGenerationError(ValueError):
    """Raised when a camera sprite sheet cannot be generated from source MP4 shards."""


@dataclass(frozen=True, slots=True)
class SpriteSlotSpec:
    """One episode slot inside a 10x10 sprite sheet block."""

    slot: int
    video_path: Path
    from_timestamp: float


@dataclass(frozen=True, slots=True)
class SpriteSheetResult:
    """Encoded sprite sheet bytes and layout geometry headers."""

    content: bytes
    media_type: str
    rows: int
    cols: int
    tile_width: int
    tile_height: int


def _normalize_timestamp(timestamp_s: float) -> float:
    if not math.isfinite(timestamp_s) or timestamp_s < 0.0:
        return 0.0
    return float(timestamp_s)


def _supports_webp() -> bool:
    try:
        return bool(features.check("webp"))
    except Exception:
        return False


def _get_block_lock(dataset_id: str, camera_key: str, block_index: int) -> threading.Lock:
    key = (dataset_id, camera_key, block_index)
    with _inflight_registry_lock:
        lock = _inflight_block_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _inflight_block_locks[key] = lock
        return lock


def compute_sprite_fingerprint(slot_specs: Sequence[SpriteSlotSpec]) -> str:
    """Compute a deterministic content fingerprint across all slot MP4 shards and timestamps."""
    digest = hashlib.sha256()
    for spec in sorted(slot_specs, key=lambda item: item.slot):
        try:
            st = spec.video_path.stat()
            mtime_ns = st.st_mtime_ns
            size = st.st_size
        except OSError:
            mtime_ns = -1
            size = -1
        safe_ts = round(_normalize_timestamp(spec.from_timestamp), 3)
        digest.update(
            f"{spec.slot}|{spec.video_path}|{mtime_ns}|{size}|{safe_ts:.3f}\n".encode("utf-8")
        )
    return digest.hexdigest()[:16]


def _extract_keyframe_image(container: Any, stream: Any, safe_ts: float) -> Image.Image | None:
    """Seek near ``safe_ts`` using ``NONKEY`` skipping and decode one PIL RGB thumbnail."""
    try:
        if safe_ts > 0.0 and stream.time_base is not None:
            seek_pts = max(0, int(round(safe_ts / float(stream.time_base))))
            container.seek(seek_pts, any_frame=False, backward=True, stream=stream)
        else:
            container.seek(0, any_frame=False, backward=True, stream=stream)

        decoded: Any | None = None
        for frame in container.decode(video=0):
            decoded = frame
            break

        if decoded is None and safe_ts > 0.0:
            container.seek(0, any_frame=False, backward=True, stream=stream)
            for frame in container.decode(video=0):
                decoded = frame
                break
    except (av.AVError, OSError, ValueError):
        return None

    if decoded is None:
        return None

    img = decoded.to_image()
    if img.mode != "RGB":
        img = img.convert("RGB")
    return img


def _render_sprite_sheet_bytes(
    slot_specs: Sequence[SpriteSlotSpec],
    rows: int,
    ext: str,
) -> bytes:
    """Open each distinct MP4 shard once, sample keyframe tiles, and encode a sprite sheet."""
    canvas_width = SPRITE_COLUMNS * SPRITE_TILE_WIDTH
    canvas_height = rows * SPRITE_TILE_HEIGHT
    canvas = Image.new("RGB", (canvas_width, canvas_height), SPRITE_BG_RGB)

    slots_by_video: dict[Path, list[SpriteSlotSpec]] = defaultdict(list)
    for spec in slot_specs:
        if 0 <= spec.slot < SPRITE_BLOCK_SIZE:
            slots_by_video[spec.video_path].append(spec)

    for video_path, specs in slots_by_video.items():
        if not video_path.is_file():
            continue
        try:
            container = av.open(str(video_path), mode="r")
        except av.AVError:
            continue

        try:
            if not container.streams.video:
                continue
            stream = container.streams.video[0]
            stream.codec_context.thread_type = "AUTO"
            stream.codec_context.skip_frame = "NONKEY"

            for spec in sorted(specs, key=lambda item: item.from_timestamp):
                img = _extract_keyframe_image(
                    container, stream, _normalize_timestamp(spec.from_timestamp)
                )
                if img is None:
                    continue
                fitted = ImageOps.contain(
                    img,
                    (SPRITE_TILE_WIDTH, SPRITE_TILE_HEIGHT),
                    method=Image.Resampling.BILINEAR,
                )
                tile_x = (spec.slot % SPRITE_COLUMNS) * SPRITE_TILE_WIDTH
                tile_y = (spec.slot // SPRITE_COLUMNS) * SPRITE_TILE_HEIGHT
                offset_x = (SPRITE_TILE_WIDTH - fitted.width) // 2
                offset_y = (SPRITE_TILE_HEIGHT - fitted.height) // 2
                canvas.paste(fitted, (tile_x + offset_x, tile_y + offset_y))
        finally:
            container.close()

    buf = io.BytesIO()
    if ext == "webp":
        canvas.save(
            buf,
            format="WEBP",
            quality=SPRITE_WEBP_QUALITY,
            method=SPRITE_WEBP_METHOD,
        )
    else:
        canvas.save(buf, format="JPEG", quality=SPRITE_JPEG_QUALITY)
    return buf.getvalue()


def _write_sprite_atomically(
    block_dir: Path,
    block_index: int,
    target_path: Path,
    ext: str,
    payload: bytes,
) -> None:
    """Persist sprite bytes via atomic rename and prune superseded fingerprints for the block."""
    block_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        dir=str(block_dir),
        prefix=f".tmp_block_{block_index:05d}_",
        suffix=f".{ext}",
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
        os.replace(tmp_path, target_path)
    except BaseException:
        with suppress(OSError):
            tmp_path.unlink()
        raise

    for stale in block_dir.glob(f"block_{block_index:05d}_*"):
        if stale != target_path:
            with suppress(OSError):
                stale.unlink()


def get_or_build_sprite_sheet(
    dataset_id: str,
    camera_key: str,
    block_index: int,
    slot_specs: Sequence[SpriteSlotSpec],
    fingerprint: str,
    cache_dir: Path | None = None,
) -> SpriteSheetResult:
    """Return cached WebP/JPEG sprite sheet for ``(dataset_id, camera_key, block_index)`` or build it once."""
    if not slot_specs:
        raise SpriteGenerationError(
            f"No episodes found for sprite block {block_index} of '{dataset_id}/{camera_key}'."
        )

    max_slot = max(spec.slot for spec in slot_specs)
    rows = max(1, (max_slot // SPRITE_COLUMNS) + 1)

    use_webp = _supports_webp()
    ext = "webp" if use_webp else "jpg"
    media_type = "image/webp" if use_webp else "image/jpeg"

    namespace = hashlib.sha256(f"{dataset_id}\0{camera_key}".encode("utf-8")).hexdigest()[:24]
    root_cache_dir = cache_dir if cache_dir is not None else get_cache_dir()
    block_dir = root_cache_dir / "sprites" / namespace
    target_path = block_dir / f"block_{block_index:05d}_{fingerprint}.{ext}"

    if target_path.is_file():
        return SpriteSheetResult(
            content=target_path.read_bytes(),
            media_type=media_type,
            rows=rows,
            cols=SPRITE_COLUMNS,
            tile_width=SPRITE_TILE_WIDTH,
            tile_height=SPRITE_TILE_HEIGHT,
        )

    block_lock = _get_block_lock(dataset_id, camera_key, block_index)
    with block_lock:
        if target_path.is_file():
            return SpriteSheetResult(
                content=target_path.read_bytes(),
                media_type=media_type,
                rows=rows,
                cols=SPRITE_COLUMNS,
                tile_width=SPRITE_TILE_WIDTH,
                tile_height=SPRITE_TILE_HEIGHT,
            )

        payload = _render_sprite_sheet_bytes(slot_specs, rows, ext)
        _write_sprite_atomically(block_dir, block_index, target_path, ext, payload)
        return SpriteSheetResult(
            content=payload,
            media_type=media_type,
            rows=rows,
            cols=SPRITE_COLUMNS,
            tile_width=SPRITE_TILE_WIDTH,
            tile_height=SPRITE_TILE_HEIGHT,
        )
