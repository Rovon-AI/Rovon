"""PyAV-based fast seek + presentation-timestamp video clip extractor and encoder."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path
from typing import Any

import av

try:
    from av.video.frame import PictureType

    _PICT_TYPE_NONE: Any = PictureType.NONE
except ImportError:
    _PICT_TYPE_NONE = 0

# Why libx264 + yuv420p + fixed GOP without B-frames: browser <video> range-seeking requires
# deterministic IDR keyframes and wide H.264 baseline/main decoder compatibility.
EXPORT_VIDEO_CODEC = "libx264"
EXPORT_PIX_FMT = "yuv420p"
EXPORT_GOP_SIZE = 15
# Why veryfast: keeps full-dataset export interactive (5x+ faster than fast) at visually lossless CRF 23.
EXPORT_X264_PRESET = "veryfast"
EXPORT_X264_CRF = "23"
# Why 1001 denominator cap: preserves NTSC rates (e.g. 29.97 -> 30000/1001) without huge rational fractions.
EXPORT_FPS_MAX_DENOMINATOR = 1001
# Why 1-frame preroll: ensures backward keyframe seek lands on or before the target clip start frame.
SEEK_PREROLL_FRAMES = 1
# Why <= 2 filled frames: absorbs minor container timestamp jitter/rounding at clip boundaries while
# still failing loudly on truncated or mismatched source videos.
MAX_FILLED_FRAMES_PER_CLIP = 2


class VideoClipExtractionError(ValueError):
    """Raised when source video clips cannot be decoded or aligned cleanly."""


@dataclass(frozen=True, slots=True)
class VideoClipSpec:
    """Inclusive frame range ``[start_frame, end_frame]`` relative to an episode segment in an MP4."""

    source_path: Path
    segment_from_timestamp: float
    start_frame: int
    end_frame: int

    @property
    def frame_count(self) -> int:
        """Return total frames covered by this inclusive clip range."""
        return self.end_frame - self.start_frame + 1


def to_stream_rate(fps: float) -> Fraction:
    """Convert a floating-point FPS into a clean rational stream rate."""
    if fps <= 0:
        raise VideoClipExtractionError(f"FPS must be positive, got {fps!r}.")
    return Fraction(fps).limit_denominator(EXPORT_FPS_MAX_DENOMINATOR)


def _encode_reformatted_frame(
    reformatted: av.VideoFrame,
    out_stream: Any,
    out_container: Any,
    dst_frame_idx: int,
    out_time_base: Fraction,
) -> None:
    """Clear source picture-type hints, stamp monotonic PTS, and mux encoded packets."""
    # Why reset pict_type: source frames retain I/P/B hints (and reformat may return the input frame
    # unchanged), which conflicts with bf=0 fixed-GOP encoding if left set.
    reformatted.pict_type = _PICT_TYPE_NONE
    reformatted.pts = dst_frame_idx
    reformatted.time_base = out_time_base
    for out_pkt in out_stream.encode(reformatted):
        out_container.mux(out_pkt)


def _open_input_container(source_path: Path, in_containers: dict[Path, Any]) -> Any:
    """Return a cached read-only PyAV container for ``source_path`` with multi-threaded decoding."""
    cached = in_containers.get(source_path)
    if cached is not None:
        return cached
    container = av.open(str(source_path), mode="r")
    if not container.streams.video:
        container.close()
        raise VideoClipExtractionError(f"No video stream found in {source_path.name}.")
    container.streams.video[0].codec_context.thread_type = "AUTO"
    in_containers[source_path] = container
    return container


def _extract_clip_frames(
    clip: VideoClipSpec,
    in_containers: dict[Path, Any],
    out_stream: Any,
    out_container: Any,
    width: int,
    height: int,
    fps: float,
    out_time_base: Fraction,
    dst_frame_idx: int,
) -> int:
    """Seek near ``clip`` start, select frames by presentation timestamp, and stream-encode them."""
    frame_count = clip.frame_count
    if frame_count <= 0:
        return dst_frame_idx

    in_container = _open_input_container(clip.source_path, in_containers)
    in_stream = in_container.streams.video[0]

    t0 = clip.segment_from_timestamp + clip.start_frame / fps
    target_ts = max(0.0, t0 - SEEK_PREROLL_FRAMES / fps)
    used_seek = False
    retried_from_start = False

    if in_stream.time_base is not None:
        seek_pts = int(target_ts / float(in_stream.time_base))
        try:
            in_container.seek(seek_pts, stream=in_stream, backward=True, any_frame=False)
            used_seek = True
        except av.FFmpegError:
            in_container.close()
            del in_containers[clip.source_path]
            in_container = _open_input_container(clip.source_path, in_containers)
            in_stream = in_container.streams.video[0]
            retried_from_start = True
    else:
        # Non-seekable stream without time_base: reopen so demux always starts from frame 0.
        in_container.close()
        del in_containers[clip.source_path]
        in_container = _open_input_container(clip.source_path, in_containers)
        in_stream = in_container.streams.video[0]

    while True:
        next_local = 0
        filled_count = 0
        last_reformatted: av.VideoFrame | None = None
        need_retry = False
        reached_clip_end = False

        for packet in in_container.demux(in_stream):
            for frame in packet.decode():
                frame_time = frame.time
                if frame_time is None:
                    raise VideoClipExtractionError(
                        f"Decoded frame missing presentation timestamp in {clip.source_path.name}."
                    )
                local = round((float(frame_time) - clip.segment_from_timestamp) * fps) - clip.start_frame

                if used_seek and not retried_from_start and next_local == 0 and local > 0:
                    need_retry = True
                    break

                if local < next_local:
                    continue
                if local >= frame_count:
                    reached_clip_end = True
                    break

                while next_local < local:
                    if last_reformatted is None or filled_count >= MAX_FILLED_FRAMES_PER_CLIP:
                        raise VideoClipExtractionError(
                            f"Video clip frame mismatch in {clip.source_path.name}: expected {frame_count}, "
                            f"missing local frame {next_local} (next decoded {local}, filled {filled_count}) "
                            f"for [{clip.start_frame}, {clip.end_frame}]."
                        )
                    _encode_reformatted_frame(
                        last_reformatted, out_stream, out_container, dst_frame_idx, out_time_base
                    )
                    dst_frame_idx += 1
                    next_local += 1
                    filled_count += 1

                reformatted = frame.reformat(width=width, height=height, format=EXPORT_PIX_FMT)
                _encode_reformatted_frame(
                    reformatted, out_stream, out_container, dst_frame_idx, out_time_base
                )
                last_reformatted = reformatted
                dst_frame_idx += 1
                next_local += 1

            if need_retry or reached_clip_end or next_local >= frame_count:
                break

        if need_retry:
            retried_from_start = True
            used_seek = False
            in_container.seek(
                int(in_stream.start_time or 0),
                stream=in_stream,
                backward=True,
                any_frame=False,
            )
            continue

        while next_local < frame_count:
            if last_reformatted is None or filled_count >= MAX_FILLED_FRAMES_PER_CLIP:
                raise VideoClipExtractionError(
                    f"Video clip frame mismatch in {clip.source_path.name}: expected {frame_count}, "
                    f"decoded {next_local} (filled {filled_count}) "
                    f"for [{clip.start_frame}, {clip.end_frame}]."
                )
            _encode_reformatted_frame(
                last_reformatted, out_stream, out_container, dst_frame_idx, out_time_base
            )
            dst_frame_idx += 1
            next_local += 1
            filled_count += 1

        return dst_frame_idx


def rebuild_camera_video(
    clips: Sequence[VideoClipSpec],
    output_path: Path,
    fps: float,
) -> int:
    """Decode exact curated clips via keyframe seek + PTS matching and encode one MP4 shard."""
    if not clips:
        raise VideoClipExtractionError("No video clips provided for export.")

    rate = to_stream_rate(fps)
    out_time_base = Fraction(1) / rate
    output_path.parent.mkdir(parents=True, exist_ok=True)

    first_src = clips[0].source_path
    with av.open(str(first_src), mode="r") as probe_container:
        if not probe_container.streams.video:
            raise VideoClipExtractionError(f"No video stream found in {first_src.name}.")
        probe_stream = probe_container.streams.video[0]
        width = int(probe_stream.codec_context.width)
        height = int(probe_stream.codec_context.height)

    in_containers: dict[Path, Any] = {}
    out_container = av.open(str(output_path), mode="w", options={"movflags": "faststart"})
    try:
        out_stream = out_container.add_stream(EXPORT_VIDEO_CODEC, rate=rate)
        out_stream.width = width
        out_stream.height = height
        out_stream.pix_fmt = EXPORT_PIX_FMT
        out_stream.time_base = out_time_base
        out_stream.options = {
            "g": str(EXPORT_GOP_SIZE),
            "keyint_min": str(EXPORT_GOP_SIZE),
            "sc_threshold": "0",
            "bf": "0",
            "preset": EXPORT_X264_PRESET,
            "crf": EXPORT_X264_CRF,
        }

        dst_frame_idx = 0
        for clip in clips:
            dst_frame_idx = _extract_clip_frames(
                clip=clip,
                in_containers=in_containers,
                out_stream=out_stream,
                out_container=out_container,
                width=width,
                height=height,
                fps=fps,
                out_time_base=out_time_base,
                dst_frame_idx=dst_frame_idx,
            )

        for out_pkt in out_stream.encode():
            out_container.mux(out_pkt)
        return dst_frame_idx
    finally:
        for container in in_containers.values():
            try:
                container.close()
            except Exception:
                pass
        out_container.close()


def probe_video_info(video_path: Path, default_fps: float) -> dict[str, Any]:
    """Probe an exported MP4 via PyAV to refresh ``meta/info.json`` video metadata."""
    with av.open(str(video_path), mode="r") as container:
        stream = container.streams.video[0]
        rate = float(stream.base_rate) if stream.base_rate else float(default_fps)
        fps_val: int | float = int(rate) if rate.is_integer() else rate
        return {
            "video.height": int(stream.height),
            "video.width": int(stream.width),
            "video.codec": str(stream.codec.canonical_name),
            "video.pix_fmt": str(stream.pix_fmt),
            "video.fps": fps_val,
            "video.channels": 3,
        }
