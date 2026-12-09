"""PyAV single-frame JPEG preview extractor with bounded thread-safe LRU cache."""

from __future__ import annotations

import io
import math
import threading
from collections import OrderedDict
from pathlib import Path
from typing import Any

import av
from PIL import Image

DEFAULT_FRAME_MAX_WIDTH = 640
MIN_FRAME_MAX_WIDTH = 160
MAX_FRAME_MAX_WIDTH = 1280
FRAME_JPEG_QUALITY = 80
FAST_FRAME_JPEG_QUALITY = 70
FRAME_CACHE_CAPACITY = 256
# Why bounded decode loop: prevents a corrupt or missing-timestamp stream from burning CPU.
MAX_DECODE_FRAMES_PER_PREVIEW = 300
FAST_MAX_DECODE_FRAMES = 180
FRAME_TIMESTAMP_TOLERANCE_S = 0.002

_FrameCacheKey = tuple[str, int, int, float, int, bool]
_cache_lock = threading.Lock()
_frame_cache: OrderedDict[_FrameCacheKey, bytes] = OrderedDict()


class VideoFrameExtractionError(ValueError):
    """Raised when a single preview frame cannot be decoded from a video shard."""


def _normalize_timestamp(timestamp_s: float) -> float:
    if not math.isfinite(timestamp_s) or timestamp_s < 0.0:
        return 0.0
    return float(timestamp_s)


def _clamp_max_width(max_width: int) -> int:
    return max(MIN_FRAME_MAX_WIDTH, min(MAX_FRAME_MAX_WIDTH, int(max_width)))


def _decode_closest_frame(
    container: Any,
    stream: Any,
    safe_ts: float,
    *,
    fast: bool = False,
) -> Any | None:
    """Seek near ``safe_ts`` and advance to the timestamp-accurate frame."""
    if safe_ts > 0.0 and stream.time_base is not None:
        start_pts = int(stream.start_time) if stream.start_time is not None else 0
        seek_pts = max(0, start_pts + int(round(safe_ts / float(stream.time_base))))
        container.seek(seek_pts, any_frame=False, backward=True, stream=stream)

    max_decode = FAST_MAX_DECODE_FRAMES if fast else MAX_DECODE_FRAMES_PER_PREVIEW
    selected_frame: Any | None = None
    decoded_count = 0
    for frame in container.decode(video=0):
        decoded_count += 1
        selected_frame = frame
        frame_time = float(frame.time) if frame.time is not None else 0.0
        if frame_time >= safe_ts - FRAME_TIMESTAMP_TOLERANCE_S:
            return frame
        if decoded_count >= max_decode:
            return frame

    # If seeking past EOF yielded zero frames, retry from the start of the shard.
    if selected_frame is None and safe_ts > 0.0:
        container.seek(0, any_frame=False, backward=True, stream=stream)
        for frame in container.decode(video=0):
            return frame
    return selected_frame


def _encode_frame_jpeg(frame: Any, safe_width: int, *, fast: bool = False) -> bytes:
    """Convert one decoded PyAV VideoFrame into an optionally downscaled JPEG payload."""
    img = frame.to_image()
    if img.mode != "RGB":
        img = img.convert("RGB")

    width, height = img.size
    if width > safe_width and width > 0 and height > 0:
        scaled_height = max(1, int(round(height * (safe_width / float(width)))))
        img = img.resize((safe_width, scaled_height), Image.Resampling.BILINEAR)

    buf = io.BytesIO()
    quality = FAST_FRAME_JPEG_QUALITY if fast else FRAME_JPEG_QUALITY
    img.save(buf, format="JPEG", quality=quality, optimize=not fast)
    return buf.getvalue()


def extract_video_frame_jpeg(
    video_path: Path,
    timestamp_s: float = 0.0,
    max_width: int = DEFAULT_FRAME_MAX_WIDTH,
    *,
    fast: bool = False,
) -> bytes:
    """Decode one video frame near ``timestamp_s`` and return a cached JPEG byte string."""
    safe_ts = _normalize_timestamp(timestamp_s)
    safe_width = _clamp_max_width(max_width)

    try:
        stat_result = video_path.stat()
    except OSError as exc:
        raise VideoFrameExtractionError(f"Video shard is unavailable: {video_path.name}") from exc

    cache_key: _FrameCacheKey = (
        str(video_path),
        stat_result.st_mtime_ns,
        stat_result.st_size,
        round(safe_ts, 3),
        safe_width,
        bool(fast),
    )
    with _cache_lock:
        cached = _frame_cache.get(cache_key)
        if cached is not None:
            _frame_cache.move_to_end(cache_key)
            return cached

    try:
        container = av.open(str(video_path), mode="r")
    except av.AVError as exc:
        raise VideoFrameExtractionError(f"Failed to open video shard '{video_path.name}': {exc}") from exc

    try:
        if not container.streams.video:
            raise VideoFrameExtractionError(f"No video stream found in '{video_path.name}'.")
        stream = container.streams.video[0]
        stream.codec_context.thread_type = "AUTO"
        frame = _decode_closest_frame(container, stream, safe_ts, fast=fast)
        if frame is None:
            raise VideoFrameExtractionError(f"Video shard '{video_path.name}' contains no decodable frames.")
        jpeg_bytes = _encode_frame_jpeg(frame, safe_width, fast=fast)
    except VideoFrameExtractionError:
        raise
    except (av.AVError, OSError, ValueError) as exc:
        raise VideoFrameExtractionError(
            f"Failed to decode frame at {safe_ts:.3f}s from '{video_path.name}': {exc}"
        ) from exc
    finally:
        container.close()

    with _cache_lock:
        if cache_key in _frame_cache:
            _frame_cache.move_to_end(cache_key)
        _frame_cache[cache_key] = jpeg_bytes
        while len(_frame_cache) > FRAME_CACHE_CAPACITY:
            _frame_cache.popitem(last=False)

    return jpeg_bytes
