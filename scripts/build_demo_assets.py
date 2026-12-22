#!/usr/bin/env python3
"""Extract lightweight H.264 MP4 clips and JSON telemetry for the Cloudflare Pages demo.

Reads local LeRobot v3.0 datasets under ``data/datasets/`` and writes self-contained
assets strictly inside ``frontend/demo-assets/`` so normal frontend builds stay clean.

Usage:
    backend/.venv/bin/python scripts/build_demo_assets.py
"""

from __future__ import annotations

import glob
import json
import math
import os
import shutil
import sys
from fractions import Fraction
from pathlib import Path
from typing import Any

import av
import pyarrow.parquet as pq

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_ROOT = REPO_ROOT / "data" / "datasets"
OUT_ROOT = REPO_ROOT / "frontend" / "demo-assets"

MAX_SINGLE_FILE_BYTES = 25 * 1024 * 1024  # Cloudflare Pages per-file limit (25 MiB)
TARGET_TOTAL_WARN_BYTES = 20 * 1024 * 1024  # Soft budget for fast demo loading
PREVIEW_ROW_COUNT = 20

DEMO_SPECS: list[dict[str, Any]] = [
    {
        "slug": "svla_so100_sorting",
        "dataset_id": "demo-svla-so100-sorting",
        "display_name": "svla_so100_sorting",
        "source_repo": "lerobot/svla_so100_sorting",
        "source_url": "https://huggingface.co/datasets/lerobot/svla_so100_sorting",
        "license": "Apache-2.0",
        "episodes": [0, 1, 2],
        "out_width": 426,
        "out_height": 320,
        "out_fps": 30,
        "crf": 31,
        "gop": 15,
        "camera_short_names": {
            "observation.images.top": "top",
            "observation.images.wrist": "wrist",
        },
        "camera_labels": {
            "observation.images.top": "Top",
            "observation.images.wrist": "Wrist",
        },
    },
    {
        "slug": "aloha_static_coffee",
        "dataset_id": "demo-aloha-static-coffee",
        "display_name": "aloha_static_coffee",
        "source_repo": "lerobot/aloha_static_coffee",
        "source_url": "https://huggingface.co/datasets/lerobot/aloha_static_coffee",
        "license": "MIT",
        "episodes": [0, 1],
        "out_width": 320,
        "out_height": 240,
        "out_fps": 25,
        "crf": 33,
        "gop": 15,
        "camera_short_names": {
            "observation.images.cam_high": "cam_high",
            "observation.images.cam_low": "cam_low",
            "observation.images.cam_left_wrist": "cam_left_wrist",
            "observation.images.cam_right_wrist": "cam_right_wrist",
        },
        "camera_labels": {
            "observation.images.cam_high": "Cam High",
            "observation.images.cam_low": "Cam Low",
            "observation.images.cam_left_wrist": "Left Wrist",
            "observation.images.cam_right_wrist": "Right Wrist",
        },
    },
]


def _extract_axis_names(feature: dict[str, Any] | None) -> list[str]:
    if not feature:
        return []
    names = feature.get("names")
    if isinstance(names, list):
        return [str(x) for x in names]
    if isinstance(names, dict):
        for val in names.values():
            if isinstance(val, list):
                return [str(x) for x in val]
    shape = feature.get("shape")
    dim = int(shape[0]) if isinstance(shape, list) and shape else 0
    return [f"dim_{i}" for i in range(dim)]


def _round_value(val: Any) -> Any:
    if val is None:
        return None
    if isinstance(val, bool):
        return val
    if isinstance(val, float):
        if not math.isfinite(val):
            return None
        return round(val, 4)
    if isinstance(val, list):
        return [_round_value(x) for x in val]
    return val


def _transcode_segment(
    src_path: Path,
    dst_path: Path,
    from_ts: float,
    to_ts: float,
    out_width: int,
    out_height: int,
    out_fps: int,
    crf: int,
    gop: int,
) -> float:
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    duration = max(0.0, to_ts - from_ts)
    if duration <= 0:
        raise ValueError(f"Invalid segment duration {from_ts}..{to_ts} for {src_path}")

    with av.open(str(src_path)) as inp:
        in_stream = inp.streams.video[0]
        if from_ts > 0 and in_stream.time_base is not None:
            seek_pts = int(max(0.0, from_ts - 0.5) / float(in_stream.time_base))
            inp.seek(seek_pts, stream=in_stream, any_frame=False, backward=True)

        # Ensure even dimensions for yuv420p / H.264.
        enc_w = out_width if out_width % 2 == 0 else out_width - 1
        enc_h = out_height if out_height % 2 == 0 else out_height - 1

        with av.open(str(dst_path), mode="w", options={"movflags": "+faststart"}) as out:
            out_stream = out.add_stream("libx264", rate=out_fps)
            out_stream.width = enc_w
            out_stream.height = enc_h
            out_stream.pix_fmt = "yuv420p"
            out_stream.options = {
                "crf": str(crf),
                "preset": "medium",
                "g": str(gop),
                "keyint_min": str(gop),
                "sc_threshold": "0",
                "bf": "0",
                "profile:v": "baseline",
                "level": "3.0",
            }
            out_stream.time_base = Fraction(1, out_fps)

            next_emit_t = 0.0
            emit_step = 1.0 / out_fps
            out_pts = 0
            last_frame: av.VideoFrame | None = None

            for frame in inp.decode(in_stream):
                if frame.time is None:
                    continue
                t = float(frame.time)
                if t < from_ts - 1e-4:
                    continue
                if t >= to_ts + 1e-4:
                    break

                rel_t = t - from_ts
                if rel_t + 1e-4 < next_emit_t:
                    continue

                rgb = frame.reformat(width=enc_w, height=enc_h, format="yuv420p")
                while next_emit_t <= rel_t + 1e-4 and next_emit_t < duration - 1e-5:
                    rgb.pts = out_pts
                    rgb.time_base = Fraction(1, out_fps)
                    for pkt in out_stream.encode(rgb):
                        out.mux(pkt)
                    last_frame = rgb
                    out_pts += 1
                    next_emit_t += emit_step

            # Pad slightly if source stream stopped a frame short of requested duration.
            while last_frame is not None and next_emit_t < duration - emit_step * 0.5:
                last_frame.pts = out_pts
                last_frame.time_base = Fraction(1, out_fps)
                for pkt in out_stream.encode(last_frame):
                    out.mux(pkt)
                out_pts += 1
                next_emit_t += emit_step

            for pkt in out_stream.encode():
                out.mux(pkt)

    return round(out_pts / out_fps, 6)


def _load_episode_meta_rows(dataset_dir: Path) -> dict[int, dict[str, Any]]:
    rows_by_ep: dict[int, dict[str, Any]] = {}
    for p in sorted(glob.glob(str(dataset_dir / "meta" / "episodes" / "*" / "*.parquet"))):
        table = pq.read_table(p)
        for row in table.to_pylist():
            ep_idx = int(row["episode_index"])
            rows_by_ep[ep_idx] = row
    return rows_by_ep


def _load_episode_data_rows(
    dataset_dir: Path,
    info: dict[str, Any],
    meta_row: dict[str, Any],
    ep_idx: int,
) -> tuple[list[dict[str, str]], list[dict[str, Any]], list[list[float | None]], list[list[float | None]]]:
    data_chunk = int(meta_row["data/chunk_index"])
    data_file = int(meta_row["data/file_index"])
    data_rel = info["data_path"].format(chunk_index=data_chunk, file_index=data_file)
    table = pq.read_table(dataset_dir / data_rel)

    ep_col = table["episode_index"].to_pylist()
    indices = [i for i, v in enumerate(ep_col) if int(v) == ep_idx]
    sub = table.take(indices)

    parquet_columns = [
        {"name": field.name, "arrow_type": str(field.type)}
        for field in sub.schema
    ]

    preview_table = sub.slice(0, min(PREVIEW_ROW_COUNT, sub.num_rows))
    preview_rows: list[dict[str, Any]] = []
    for row in preview_table.to_pylist():
        preview_rows.append({k: _round_value(v) for k, v in row.items()})

    state_feat = info["features"].get("observation.state")
    action_feat = info["features"].get("action")
    state_dim = int(state_feat["shape"][0]) if state_feat else 0
    action_dim = int(action_feat["shape"][0]) if action_feat else 0

    state_series: list[list[float | None]] = [[] for _ in range(state_dim)]
    if state_dim > 0 and "observation.state" in sub.column_names:
        for vec in sub["observation.state"].to_pylist():
            for d in range(state_dim):
                val = float(vec[d]) if vec is not None and d < len(vec) else None
                state_series[d].append(round(val, 4) if val is not None and math.isfinite(val) else None)

    action_series: list[list[float | None]] = [[] for _ in range(action_dim)]
    if action_dim > 0 and "action" in sub.column_names:
        for vec in sub["action"].to_pylist():
            for d in range(action_dim):
                val = float(vec[d]) if vec is not None and d < len(vec) else None
                action_series[d].append(round(val, 4) if val is not None and math.isfinite(val) else None)

    return parquet_columns, preview_rows, state_series, action_series


def build_all() -> int:
    media_root = OUT_ROOT / "media"
    data_root = OUT_ROOT / "data"
    if media_root.exists():
        shutil.rmtree(media_root)
    if data_root.exists():
        shutil.rmtree(data_root)
    media_root.mkdir(parents=True, exist_ok=True)
    data_root.mkdir(parents=True, exist_ok=True)

    manifest_datasets: list[dict[str, Any]] = []

    for spec in DEMO_SPECS:
        slug = spec["slug"]
        src_dir = DATA_ROOT / slug
        if not src_dir.is_dir():
            print(f"ERROR: source dataset not found: {src_dir}", file=sys.stderr)
            return 1

        info = json.loads((src_dir / "meta" / "info.json").read_text(encoding="utf-8"))
        fps = float(info["fps"])
        meta_rows = _load_episode_meta_rows(src_dir)
        features = info["features"]

        state_feat = features.get("observation.state")
        action_feat = features.get("action")
        state_names = _extract_axis_names(state_feat)
        action_names = _extract_axis_names(action_feat)

        cameras: list[dict[str, Any]] = []
        for cam_key, short_name in spec["camera_short_names"].items():
            cameras.append(
                {
                    "key": cam_key,
                    "short_name": short_name,
                    "label": spec["camera_labels"][cam_key],
                    "width": spec["out_width"],
                    "height": spec["out_height"],
                    "fps": spec["out_fps"],
                    "codec": "h264",
                    "pix_fmt": "yuv420p",
                    "is_depth_map": False,
                }
            )

        dataset_out_data_dir = data_root / slug
        dataset_out_data_dir.mkdir(parents=True, exist_ok=True)

        manifest_episodes: list[dict[str, Any]] = []
        for display_order, ep_idx in enumerate(spec["episodes"]):
            if ep_idx not in meta_rows:
                print(f"ERROR: episode {ep_idx} missing in {slug}", file=sys.stderr)
                return 1
            meta_row = meta_rows[ep_idx]
            length = int(meta_row["length"])
            duration_s = round(length / fps, 6)
            tasks = [str(t) for t in (meta_row.get("tasks") or [])]

            ep_cameras: list[dict[str, Any]] = []
            for cam in cameras:
                cam_key = cam["key"]
                short_name = cam["short_name"]
                v_chunk = int(meta_row[f"videos/{cam_key}/chunk_index"])
                v_file = int(meta_row[f"videos/{cam_key}/file_index"])
                from_ts = float(meta_row[f"videos/{cam_key}/from_timestamp"])
                to_ts = float(meta_row[f"videos/{cam_key}/to_timestamp"])

                src_video = src_dir / info["video_path"].format(
                    video_key=cam_key,
                    chunk_index=v_chunk,
                    file_index=v_file,
                )
                rel_mp4 = f"media/{slug}/ep{ep_idx}_{short_name}.mp4"
                dst_mp4 = OUT_ROOT / rel_mp4
                encoded_dur = _transcode_segment(
                    src_path=src_video,
                    dst_path=dst_mp4,
                    from_ts=from_ts,
                    to_ts=to_ts,
                    out_width=spec["out_width"],
                    out_height=spec["out_height"],
                    out_fps=spec["out_fps"],
                    crf=spec["crf"],
                    gop=spec["gop"],
                )
                size_bytes = dst_mp4.stat().st_size
                print(
                    f"  wrote {rel_mp4} ({size_bytes / 1024:.1f} KB, "
                    f"dur={encoded_dur:.2f}s / src={to_ts - from_ts:.2f}s)"
                )
                ep_cameras.append(
                    {
                        "camera_key": cam_key,
                        "label": cam["label"],
                        "chunk_index": 0,
                        "file_index": ep_idx,
                        "relative_path": rel_mp4,
                        "stream_url": f"/{rel_mp4}",
                        "source_duration_s": round(to_ts - from_ts, 6),
                        "width": spec["out_width"],
                        "height": spec["out_height"],
                        "fps": spec["out_fps"],
                        "codec": "h264",
                    }
                )

            parquet_columns, preview_rows, state_series, action_series = _load_episode_data_rows(
                src_dir, info, meta_row, ep_idx
            )
            telemetry_rel = f"data/{slug}/ep{ep_idx}_telemetry.json"
            (OUT_ROOT / telemetry_rel).write_text(
                json.dumps(
                    {
                        "episode_id": f"{spec['dataset_id']}-ep-{ep_idx}",
                        "fps": fps,
                        "total_frames": length,
                        "state_axis_names": state_names,
                        "action_axis_names": action_names,
                        "state_series": state_series,
                        "action_series": action_series,
                    },
                    separators=(",", ":"),
                ),
                encoding="utf-8",
            )
            preview_rel = f"data/{slug}/ep{ep_idx}_preview.json"
            (OUT_ROOT / preview_rel).write_text(
                json.dumps(
                    {
                        "episode_id": f"{spec['dataset_id']}-ep-{ep_idx}",
                        "parquet_columns": parquet_columns,
                        "preview_rows": preview_rows,
                    },
                    separators=(",", ":"),
                ),
                encoding="utf-8",
            )

            manifest_episodes.append(
                {
                    "id": f"{spec['dataset_id']}-ep-{ep_idx}",
                    "episode_index": ep_idx,
                    "display_order": display_order,
                    "length": length,
                    "duration_s": duration_s,
                    "tasks": tasks,
                    "cameras": ep_cameras,
                    "telemetry_url": f"/{telemetry_rel}",
                    "preview_url": f"/{preview_rel}",
                }
            )

        manifest_datasets.append(
            {
                "id": spec["dataset_id"],
                "slug": slug,
                "name": spec["display_name"],
                "source_repo": spec["source_repo"],
                "source_url": spec["source_url"],
                "license": spec["license"],
                "codebase_version": str(info.get("codebase_version", "v3.0")),
                "robot_type": info.get("robot_type"),
                "fps": fps,
                "cameras": cameras,
                "state_info": (
                    {
                        "feature_key": "observation.state",
                        "dtype": str(state_feat.get("dtype", "float32")),
                        "dimension": len(state_names),
                        "axis_names": state_names,
                    }
                    if state_feat
                    else None
                ),
                "action_info": (
                    {
                        "feature_key": "action",
                        "dtype": str(action_feat.get("dtype", "float32")),
                        "dimension": len(action_names),
                        "axis_names": action_names,
                    }
                    if action_feat
                    else None
                ),
                "episodes": manifest_episodes,
            }
        )

    manifest_path = data_root / "manifest.json"
    manifest_path.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "datasets": manifest_datasets,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    # Audit output file sizes against Cloudflare Pages limits.
    total_bytes = 0
    oversized: list[tuple[Path, int]] = []
    for p in sorted(OUT_ROOT.rglob("*")):
        if p.is_file():
            sz = p.stat().st_size
            total_bytes += sz
            if sz > MAX_SINGLE_FILE_BYTES:
                oversized.append((p, sz))

    print(f"\nTotal demo-assets size: {total_bytes / (1024 * 1024):.2f} MB")
    if oversized:
        for p, sz in oversized:
            print(f"ERROR: exceeds 25 MiB limit: {p} ({sz / (1024 * 1024):.2f} MB)", file=sys.stderr)
        return 1
    if total_bytes > TARGET_TOTAL_WARN_BYTES:
        print(
            f"WARNING: total size exceeds soft budget ({TARGET_TOTAL_WARN_BYTES / (1024 * 1024):.0f} MB)",
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(build_all())
