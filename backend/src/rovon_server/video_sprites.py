"""Lazy disk-cached WebP sprite sheet generator for 60fps episode scrub previews."""

from __future__ import annotations

import hashlib
import io
import math
import os
import tempfile
import threading
from collections import defaultdict
from collections.abc import Iterator, Sequence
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
SPRITE_FORMAT_VERSION = "v2"
MAX_FORWARD_DECODE_STEP_S = 4.0
MAX_DECODE_FRAMES_PER_SPRITE_SLOT = 400
FRAME_TIMESTAMP_TOLERANCE_S = 0.002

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
    digest.update(f"{SPRITE_FORMAT_VERSION}|".encode())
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
            f"{spec.slot}|{spec.video_path}|{mtime_ns}|{size}|{safe_ts:.3f}\n".encode()
        )
    return digest.hexdigest()[:16]


def _video_frame_to_rgb(frame: Any) -> Image.Image | None:
    try:
        img = frame.to_image()
        if img.mode != "RGB":
            img = img.convert("RGB")
        return img
    except (av.AVError, OSError, ValueError):
        return None


def _extract_slot_frames_from_container(
    container: Any,
    stream: Any,
    sorted_specs: Sequence[SpriteSlotSpec],
) -> Iterator[tuple[SpriteSlotSpec, Image.Image]]:
    """Extract timestamp-accurate PIL frames sequentially or via keyframe seek for sorted slots.

    Why sequential-when-close: consecutive LeRobot episodes sharing a long GOP avoid redundant
    backward seeks while still landing on each episode's true start frame instead of the same IDR.
    """
    frame_iter = container.decode(video=0)
    last_frame: Any | None = None
    last_time: float | None = None

    for spec in sorted_specs:
        safe_ts = _normalize_timestamp(spec.from_timestamp)
        if (
            last_frame is not None
            and last_time is not None
            and abs(last_time - safe_ts) <= FRAME_TIMESTAMP_TOLERANCE_S
        ):
            img = _video_frame_to_rgb(last_frame)
            if img is not None:
                yield spec, img
            continue

        need_seek = (
            last_time is None
            or safe_ts < last_time - FRAME_TIMESTAMP_TOLERANCE_S
            or (safe_ts - last_time) > MAX_FORWARD_DECODE_STEP_S
        )
        if need_seek:
            try:
                if safe_ts > 0.0 and stream.time_base is not None:
                    start_pts = int(stream.start_time) if stream.start_time is not None else 0
                    seek_pts = max(0, start_pts + int(round(safe_ts / float(stream.time_base))))
                    container.seek(seek_pts, any_frame=False, backward=True, stream=stream)
                else:
                    container.seek(0, any_frame=False, backward=True, stream=stream)
                frame_iter = container.decode(video=0)
            except (av.AVError, OSError, ValueError):
                continue
            last_frame = None
            last_time = None

        selected: Any | None = None
        decoded_count = 0
        try:
            while decoded_count < MAX_DECODE_FRAMES_PER_SPRITE_SLOT:
                frame = next(frame_iter)
                decoded_count += 1
                frame_time = float(frame.time) if frame.time is not None else 0.0
                last_frame = frame
                last_time = frame_time
                selected = frame
                if frame_time >= safe_ts - FRAME_TIMESTAMP_TOLERANCE_S:
                    break
        except StopIteration:
            pass
        except (av.AVError, OSError, ValueError):
            selected = None

        if selected is None and last_frame is not None:
            selected = last_frame

        if selected is None and safe_ts > 0.0:
            try:
                container.seek(0, any_frame=False, backward=True, stream=stream)
                frame_iter = container.decode(video=0)
                selected = next(frame_iter, None)
                if selected is not None:
                    last_frame = selected
                    last_time = float(selected.time) if selected.time is not None else 0.0
            except (av.AVError, OSError, ValueError):
                selected = None

        if selected is not None:
            img = _video_frame_to_rgb(selected)
            if img is not None:
                yield spec, img


def _render_sprite_sheet_bytes(
    slot_specs: Sequence[SpriteSlotSpec],
    rows: int,
    ext: str,
) -> bytes:
    """Open each distinct MP4 shard once, decode slot start frames, and encode a sprite sheet."""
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

            sorted_specs = sorted(specs, key=lambda item: item.from_timestamp)
            for spec, img in _extract_slot_frames_from_container(container, stream, sorted_specs):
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


def get_sprite_cache_namespace(dataset_id: str, camera_key: str) -> str:
    """Return the deterministic disk cache namespace directory name for a camera's sprites."""
    return hashlib.sha256(f"{dataset_id}\0{camera_key}".encode()).hexdigest()[:24]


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

    namespace = get_sprite_cache_namespace(dataset_id, camera_key)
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
