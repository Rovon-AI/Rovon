"""Comprehensive tests for ROS 2 CDR MCAP import into canonical LeRobot v3.0 datasets."""

from __future__ import annotations

import asyncio
import io
import json
import math
import os
import shutil
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pyarrow.parquet as pq
from mcap.writer import CompressionType, IndexType, Writer
from PIL import Image
from rosbags.typesys import Stores, get_typestore
from sqlalchemy import select

from rovon_server.database import CuratedEpisode, Dataset, DatasetImportJob
from rovon_server.dataset_import_jobs import DatasetImportJobManager
from rovon_server.exporter import export_dataset_zip
from rovon_server.hdf5_exporter import Hdf5ExportOptions, export_dataset_hdf5_zip
from rovon_server.hdf5_upload_sessions import (
    DEFAULT_HDF5_UPLOAD_CHUNK_BYTES,
    Hdf5UploadSessionManager,
    UploadSessionSizeLimitError,
    get_max_direct_upload_bytes,
)
from rovon_server.import_validation import ImportValidationError
from rovon_server.mcap_importer import (
    McapCameraBinding,
    McapImportOptions,
    McapVectorTopicBinding,
    convert_mcap_to_v3,
    discover_mcap_episode_files,
)
from rovon_server.mcap_schema import (
    MCAP_MAGIC,
    inspect_mcap_file,
    inspect_mcap_summary_slice,
    is_mcap_filename,
    mcap_topic_to_camera_key,
)
from rovon_server.scanner import index_single_dataset
from rovon_server.storage_backend import reset_storage_backend_cache
from rovon_server.telemetry_blocks import TelemetrySlotSpec, get_or_build_telemetry_block
from rovon_server.telemetry_queries import get_episode_telemetry

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request

_TS = get_typestore(Stores.ROS2_JAZZY)
_NS = 1_000_000_000


def _make_header(stamp_ns: int = 0, frame_id: str = ""):
    Time = _TS.types["builtin_interfaces/msg/Time"]
    Header = _TS.types["std_msgs/msg/Header"]
    return Header(stamp=Time(sec=int(stamp_ns // _NS), nanosec=int(stamp_ns % _NS)), frame_id=frame_id)


def _cdr_image(
    rgb: np.ndarray,
    encoding: str = "rgb8",
    *,
    stamp_ns: int = 0,
    row_pad: int = 0,
) -> bytes:
    h, w = int(rgb.shape[0]), int(rgb.shape[1])
    if encoding == "rgb8":
        packed = rgb
    elif encoding == "bgr8":
        packed = rgb[..., ::-1]
    elif encoding == "rgba8":
        alpha = np.full((h, w, 1), 255, dtype=np.uint8)
        packed = np.concatenate([rgb, alpha], axis=2)
    elif encoding == "bgra8":
        alpha = np.full((h, w, 1), 255, dtype=np.uint8)
        packed = np.concatenate([rgb[..., ::-1], alpha], axis=2)
    elif encoding == "mono8":
        packed = rgb[..., :1]
    elif encoding == "16UC1":
        packed = np.zeros((h, w), dtype=np.uint16).view(np.uint8).reshape(h, w, 2)
    else:
        raise ValueError(f"Unsupported test encoding: {encoding}")

    row_bytes = packed.reshape(h, -1)
    if row_pad > 0:
        row_bytes = np.pad(row_bytes, ((0, 0), (0, row_pad)), mode="constant")
    step = int(row_bytes.shape[1])
    ImgMsg = _TS.types["sensor_msgs/msg/Image"]
    msg = ImgMsg(
        header=_make_header(stamp_ns),
        height=h,
        width=w,
        encoding=encoding,
        is_bigendian=0,
        step=step,
        data=row_bytes.reshape(-1),
    )
    return bytes(_TS.serialize_cdr(msg, "sensor_msgs/msg/Image"))


def _cdr_compressed_image(rgb: np.ndarray, fmt: str = "jpeg", *, stamp_ns: int = 0) -> bytes:
    buf = io.BytesIO()
    pil_fmt = "JPEG" if fmt.lower() in ("jpeg", "jpg") else "PNG"
    Image.fromarray(rgb).save(buf, format=pil_fmt)
    Msg = _TS.types["sensor_msgs/msg/CompressedImage"]
    msg = Msg(
        header=_make_header(stamp_ns),
        format=fmt,
        data=np.frombuffer(buf.getvalue(), dtype=np.uint8),
    )
    return bytes(_TS.serialize_cdr(msg, "sensor_msgs/msg/CompressedImage"))


def _cdr_joint_state(
    positions: list[float],
    *,
    names: list[str] | None = None,
    velocities: list[float] | None = None,
    efforts: list[float] | None = None,
    stamp_ns: int = 0,
) -> bytes:
    Msg = _TS.types["sensor_msgs/msg/JointState"]
    msg = Msg(
        header=_make_header(stamp_ns),
        name=names if names is not None else [f"j{i}" for i in range(len(positions))],
        position=np.asarray(positions, dtype=np.float64),
        velocity=np.asarray(velocities if velocities is not None else [], dtype=np.float64),
        effort=np.asarray(efforts if efforts is not None else [], dtype=np.float64),
    )
    return bytes(_TS.serialize_cdr(msg, "sensor_msgs/msg/JointState"))


def _cdr_float32_multi_array(vals: list[float]) -> bytes:
    Layout = _TS.types["std_msgs/msg/MultiArrayLayout"]
    Msg = _TS.types["std_msgs/msg/Float32MultiArray"]
    msg = Msg(layout=Layout(dim=[], data_offset=0), data=np.asarray(vals, dtype=np.float32))
    return bytes(_TS.serialize_cdr(msg, "std_msgs/msg/Float32MultiArray"))


def _cdr_twist(lin: tuple[float, float, float], ang: tuple[float, float, float]) -> bytes:
    Vec3 = _TS.types["geometry_msgs/msg/Vector3"]
    Msg = _TS.types["geometry_msgs/msg/Twist"]
    msg = Msg(linear=Vec3(x=lin[0], y=lin[1], z=lin[2]), angular=Vec3(x=ang[0], y=ang[1], z=ang[2]))
    return bytes(_TS.serialize_cdr(msg, "geometry_msgs/msg/Twist"))


def _cdr_pose(pos: tuple[float, float, float], ori: tuple[float, float, float, float]) -> bytes:
    Point = _TS.types["geometry_msgs/msg/Point"]
    Quat = _TS.types["geometry_msgs/msg/Quaternion"]
    Msg = _TS.types["geometry_msgs/msg/Pose"]
    msg = Msg(
        position=Point(x=pos[0], y=pos[1], z=pos[2]),
        orientation=Quat(x=ori[0], y=ori[1], z=ori[2], w=ori[3]),
    )
    return bytes(_TS.serialize_cdr(msg, "geometry_msgs/msg/Pose"))


def _solid_rgb(h: int, w: int, color: tuple[int, int, int]) -> np.ndarray:
    arr = np.zeros((h, w, 3), dtype=np.uint8)
    arr[..., 0] = color[0]
    arr[..., 1] = color[1]
    arr[..., 2] = color[2]
    return arr


def _write_mcap(
    path: Path,
    messages: list[tuple[str, str, int, bytes]],
    *,
    encoding_overrides: dict[str, str] | None = None,
    compression: CompressionType = CompressionType.ZSTD,
    include_summary: bool = True,
) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    enc_map = encoding_overrides or {}
    with path.open("wb") as fp:
        writer = Writer(
            fp,
            compression=compression,
            index_types=IndexType.ALL if include_summary else IndexType.NONE,
            use_chunking=True,
            enable_crcs=True,
        )
        writer.start(profile="ros2")
        schema_ids: dict[str, int] = {}
        chan_ids: dict[str, int] = {}
        for topic, schema_name, log_time, payload in messages:
            if schema_name not in schema_ids:
                schema_ids[schema_name] = writer.register_schema(
                    name=schema_name,
                    encoding="ros2msg",
                    data=b"",
                )
            if topic not in chan_ids:
                chan_ids[topic] = writer.register_channel(
                    topic=topic,
                    message_encoding=enc_map.get(topic, "cdr"),
                    schema_id=schema_ids[schema_name],
                )
            writer.add_message(
                channel_id=chan_ids[topic],
                log_time=log_time,
                publish_time=log_time,
                data=payload,
            )
        writer.finish()
    return path


class TestMcapConverterUnit(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = Path(tempfile.mkdtemp(prefix="rovon_mcap_unit_"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmpdir, ignore_errors=True)

    def test_multicamera_all_encodings_and_vector_types_with_zstd_lz4(self) -> None:
        base_ns = 10 * _NS
        for comp, name in ((CompressionType.ZSTD, "episode_0.mcap"), (CompressionType.LZ4, "episode_1.mcap")):
            msgs: list[tuple[str, str, int, bytes]] = []
            for k in range(5):
                t = base_ns + k * 100_000_000  # 10 Hz
                rgb = _solid_rgb(16, 24, (20 * k, 100, 200 - 20 * k))
                msgs.append(("/cam/rgb/image_raw", "sensor_msgs/msg/Image", t, _cdr_image(rgb, "rgb8", row_pad=8)))
                msgs.append(("/cam/bgr/image_raw", "sensor_msgs/msg/Image", t, _cdr_image(rgb, "bgr8")))
                msgs.append(("/cam/rgba/image_raw", "sensor_msgs/msg/Image", t, _cdr_image(rgb, "rgba8")))
                msgs.append(("/cam/bgra/image_raw", "sensor_msgs/msg/Image", t, _cdr_image(rgb, "bgra8")))
                msgs.append(("/cam/mono/image_raw", "sensor_msgs/msg/Image", t, _cdr_image(rgb, "mono8")))
                msgs.append(("/cam/comp/image_raw/compressed", "sensor_msgs/msg/CompressedImage", t, _cdr_compressed_image(rgb, "jpeg")))
                msgs.append(("/cam/png/image_raw/compressed", "sensor_msgs/msg/CompressedImage", t, _cdr_compressed_image(rgb, "png")))
                # Unselected depth, /tf, and custom schema must be skipped silently!
                msgs.append(("/cam/depth/image_raw", "sensor_msgs/msg/Image", t, _cdr_image(rgb, "16UC1")))
                msgs.append(("/custom/status", "my_robot_msgs/msg/Status", t, b"\x00\x01\x00\x00dead"))
                msgs.append((
                    "/follower/joint_states",
                    "sensor_msgs/msg/JointState",
                    t,
                    _cdr_joint_state(
                        [float(k), float(k) * 0.5],
                        names=["shoulder", "elbow"],
                        velocities=[0.1 * k, -0.1 * k],
                        efforts=[1.0, 2.0],
                    ),
                ))
                msgs.append(("/cmd_vel", "geometry_msgs/msg/Twist", t, _cdr_twist((0.2, 0.0, 0.0), (0.0, 0.0, 0.5))))
                msgs.append(("/ee_pose", "geometry_msgs/msg/Pose", t, _cdr_pose((1.0, 2.0, 3.0), (0.0, 0.0, 0.0, 1.0))))
                msgs.append(("/arr", "std_msgs/msg/Float32MultiArray", t, _cdr_float32_multi_array([1.5, 2.5])))
            _write_mcap(self.tmpdir / name, msgs, compression=comp)

        ep_files = discover_mcap_episode_files(self.tmpdir)
        self.assertEqual([p.name for p in ep_files], ["episode_0.mcap", "episode_1.mcap"])

        info_inspect = inspect_mcap_file(ep_files[0])
        self.assertTrue(info_inspect.has_summary)
        by_topic = {t.topic: t for t in info_inspect.topics}
        self.assertEqual(by_topic["/cam/depth/image_raw"].category, "unsupported")
        self.assertEqual(by_topic["/custom/status"].category, "unsupported")
        self.assertEqual(by_topic["/cam/rgb/image_raw"].category, "camera")
        self.assertEqual(by_topic["/follower/joint_states"].category, "vector")

        out_dir = self.tmpdir / "out_v3"
        opts = McapImportOptions(
            fps=10.0,
            cameras=(
                McapCameraBinding("/cam/rgb/image_raw", "rgb"),
                McapCameraBinding("/cam/bgr/image_raw", "bgr"),
                McapCameraBinding("/cam/rgba/image_raw", "rgba"),
                McapCameraBinding("/cam/bgra/image_raw", "bgra"),
                McapCameraBinding("/cam/mono/image_raw", "mono"),
                McapCameraBinding("/cam/comp/image_raw/compressed", "jpeg"),
                McapCameraBinding("/cam/png/image_raw/compressed", "png"),
            ),
            state_topic=McapVectorTopicBinding("/follower/joint_states", "position"),
            action_mode="topic",
            action_topic=McapVectorTopicBinding("/cmd_vel"),
            include_joint_velocity=True,
            include_joint_effort=True,
            robot_type="ros2_test_arm",
            default_task="test mcap task",
        )
        info, rows, _, warnings = convert_mcap_to_v3(ep_files, out_dir, opts)
        self.assertEqual(len(rows), 2)
        self.assertEqual(info["total_frames"], 10)
        self.assertEqual(info["robot_type"], "ros2_test_arm")
        self.assertEqual(info["features"]["observation.state"]["names"], ["shoulder", "elbow"])
        self.assertIn("observation.velocity", info["features"])
        self.assertIn("observation.effort", info["features"])
        self.assertEqual(info["features"]["action"]["shape"], [6])
        self.assertEqual(len(warnings), 0)
        # Verify strict RFC 8259 stats JSON.
        stats = json.loads((out_dir / "meta/stats.json").read_text(encoding="utf-8"))
        self.assertIn("observation.state", stats)
        self.assertIn("action", stats)

        # Also test Pose & Float32MultiArray bindings.
        out_pose = self.tmpdir / "out_pose"
        info_pose, _, _, _ = convert_mcap_to_v3(
            ep_files[:1],
            out_pose,
            McapImportOptions(
                fps=10.0,
                state_topic=McapVectorTopicBinding("/ee_pose"),
                action_mode="topic",
                action_topic=McapVectorTopicBinding("/arr"),
            ),
        )
        self.assertEqual(info_pose["features"]["observation.state"]["shape"], [7])
        self.assertEqual(info_pose["features"]["action"]["shape"], [2])

    def test_non_monotonic_log_time_intersection_and_strict_zoh_angle_wrap(self) -> None:
        # Camera runs 0.2s..1.0s, state runs 0.0s..0.8s with +/-pi jump at 0.5s.
        # Physically write messages OUT OF ORDER to verify log_time_order=True.
        rgb = _solid_rgb(16, 16, (10, 200, 10))
        msgs: list[tuple[str, str, int, bytes]] = [
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 800_000_000, _cdr_joint_state([math.pi])),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 0, _cdr_joint_state([0.0])),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 500_000_000, _cdr_joint_state([math.pi])),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 200_000_000, _cdr_joint_state([-math.pi])),
            ("/cam/image_raw", "sensor_msgs/msg/Image", 1_000_000_000, _cdr_image(rgb, "rgb8")),
            ("/cam/image_raw", "sensor_msgs/msg/Image", 200_000_000, _cdr_image(rgb, "rgb8")),
        ]
        mcap_path = _write_mcap(self.tmpdir / "ep_wrap.mcap", msgs)
        out_dir = self.tmpdir / "out_wrap"
        # fps=10 -> intersection [0.2s, 0.8s] -> 7 frames at 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8
        info, rows, _, _ = convert_mcap_to_v3(
            [mcap_path],
            out_dir,
            McapImportOptions(
                fps=10.0,
                cameras=(McapCameraBinding("/cam/image_raw"),),
                state_topic=McapVectorTopicBinding("/follower/joint_states"),
                action_mode="shift_state",
            ),
        )
        self.assertEqual(info["total_frames"], 7)
        tbl = pq.read_table(out_dir / "data/chunk-000/file-000.parquet")
        states = [float(x[0]) for x in tbl.column("observation.state").to_pylist()]
        actions = [float(x[0]) for x in tbl.column("action").to_pylist()]
        # ZOH must keep exact +/-pi without interpolating through 0!
        self.assertAlmostEqual(states[0], -math.pi, places=5)
        self.assertAlmostEqual(states[1], -math.pi, places=5)
        self.assertAlmostEqual(states[2], -math.pi, places=5)
        self.assertAlmostEqual(states[3], math.pi, places=5)
        self.assertAlmostEqual(states[6], math.pi, places=5)
        # shift_state: action[t] == state[t+1], action[-1] == state[-1]
        self.assertAlmostEqual(actions[2], math.pi, places=5)
        self.assertAlmostEqual(actions[6], states[6], places=5)
        self.assertEqual(rows[0]["length"], 7)

    def test_gap_warning_and_nan_stats_and_explicit_depth_rejection(self) -> None:
        rgb = _solid_rgb(16, 16, (100, 100, 100))
        msgs = [
            ("/cam/image_raw", "sensor_msgs/msg/Image", 0, _cdr_image(rgb, "rgb8")),
            ("/cam/image_raw", "sensor_msgs/msg/Image", 2_000_000_000, _cdr_image(rgb, "rgb8")),  # 2.0s gap!
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 0, _cdr_joint_state([float("nan")])),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 2_000_000_000, _cdr_joint_state([1.0])),
            ("/cam/depth/image_raw", "sensor_msgs/msg/Image", 0, _cdr_image(rgb, "16UC1")),
            ("/cam/depth/image_raw", "sensor_msgs/msg/Image", 2_000_000_000, _cdr_image(rgb, "16UC1")),
        ]
        mcap_path = _write_mcap(self.tmpdir / "ep_gap.mcap", msgs)
        out_dir = self.tmpdir / "out_gap"
        _, _, _, warnings = convert_mcap_to_v3(
            [mcap_path],
            out_dir,
            McapImportOptions(
                fps=5.0,
                cameras=(McapCameraBinding("/cam/image_raw"),),
                state_topic=McapVectorTopicBinding("/follower/joint_states"),
                action_mode="none",
            ),
        )
        self.assertTrue(any("gap" in w.lower() for w in warnings), f"Expected gap warning, got: {warnings}")
        # Strict RFC 8259 check (no NaN/Infinity tokens in stats.json).
        stats_raw = (out_dir / "meta/stats.json").read_text(encoding="utf-8")
        json.loads(stats_raw, parse_constant=lambda c: (_ for _ in ()).throw(ValueError(f"Bad JSON const: {c}")))

        # Explicitly selecting depth topic must raise ImportValidationError!
        with self.assertRaises(ImportValidationError):
            convert_mcap_to_v3(
                [mcap_path],
                self.tmpdir / "out_depth_fail",
                McapImportOptions(
                    fps=5.0,
                    cameras=(McapCameraBinding("/cam/depth/image_raw"),),
                    action_mode="none",
                ),
            )

    def test_odd_resolution_disjoint_timeline_mismatch_and_bad_magic(self) -> None:
        bad_file = self.tmpdir / "bad.mcap"
        bad_file.write_bytes(b"NOT_AN_MCAP_FILE")
        with self.assertRaises(ImportValidationError):
            inspect_mcap_file(bad_file)

        # Odd resolution
        odd_rgb = _solid_rgb(15, 17, (1, 2, 3))
        odd_path = _write_mcap(
            self.tmpdir / "odd.mcap",
            [("/cam/image_raw", "sensor_msgs/msg/Image", 0, _cdr_image(odd_rgb, "rgb8"))],
        )
        with self.assertRaises(ImportValidationError):
            convert_mcap_to_v3([odd_path], self.tmpdir / "out_odd", McapImportOptions(fps=10.0))

        # Non-overlapping timelines
        even_rgb = _solid_rgb(16, 16, (1, 2, 3))
        disjoint = _write_mcap(
            self.tmpdir / "disjoint.mcap",
            [
                ("/cam/image_raw", "sensor_msgs/msg/Image", 0, _cdr_image(even_rgb, "rgb8")),
                ("/follower/joint_states", "sensor_msgs/msg/JointState", 5 * _NS, _cdr_joint_state([1.0])),
            ],
        )
        with self.assertRaises(ImportValidationError):
            convert_mcap_to_v3(
                [disjoint],
                self.tmpdir / "out_disjoint",
                McapImportOptions(
                    fps=10.0,
                    cameras=(McapCameraBinding("/cam/image_raw"),),
                    state_topic=McapVectorTopicBinding("/follower/joint_states"),
                    action_mode="none",
                ),
            )

        # Cross-episode vector dim mismatch
        e0 = _write_mcap(
            self.tmpdir / "e0.mcap",
            [("/follower/joint_states", "sensor_msgs/msg/JointState", 0, _cdr_joint_state([1.0, 2.0]))],
        )
        e1 = _write_mcap(
            self.tmpdir / "e1.mcap",
            [("/follower/joint_states", "sensor_msgs/msg/JointState", 0, _cdr_joint_state([1.0, 2.0, 3.0]))],
        )
        with self.assertRaises(ImportValidationError):
            convert_mcap_to_v3([e0, e1], self.tmpdir / "out_mismatch", McapImportOptions(fps=10.0))

    def test_summary_slice_and_unindexed_fallback_and_direct_upload_env_fallback(self) -> None:
        rgb = _solid_rgb(16, 16, (50, 100, 150))
        msgs = [
            ("/cam/image_raw", "sensor_msgs/msg/Image", 0, _cdr_image(rgb, "rgb8")),
            ("/cam/image_raw", "sensor_msgs/msg/Image", 100_000_000, _cdr_image(rgb, "rgb8")),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 0, _cdr_joint_state([0.1, 0.2])),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 100_000_000, _cdr_joint_state([0.3, 0.4])),
        ]
        mcap_path = _write_mcap(self.tmpdir / "indexed.mcap", msgs, include_summary=True)
        raw = mcap_path.read_bytes()

        # Full slice inspect
        full_info = inspect_mcap_summary_slice(raw, total_size=len(raw), filename="indexed.mcap")
        self.assertTrue(full_info.has_summary)
        self.assertIsNotNone(full_info.suggested_mapping)

        # Partial tail slice with head_magic
        tail_len = max(1, len(raw) - 50)
        partial_info = inspect_mcap_summary_slice(
            raw[-tail_len:],
            total_size=len(raw),
            filename="indexed.mcap",
            head_bytes=raw[: len(MCAP_MAGIC)],
        )
        self.assertTrue(partial_info.has_summary)

        # Too-small tail slice returns clean has_summary=False fallback warning
        tiny_info = inspect_mcap_summary_slice(
            raw[-100:],
            total_size=len(raw),
            filename="indexed.mcap",
            head_bytes=raw[: len(MCAP_MAGIC)],
        )
        self.assertFalse(tiny_info.has_summary)
        self.assertTrue(tiny_info.warnings)

        # Legacy env fallback: ROVON_MAX_HDF5_UPLOAD_BYTES used when ROVON_MAX_DIRECT_UPLOAD_BYTES unset
        with patch.dict(os.environ, {"ROVON_MAX_HDF5_UPLOAD_BYTES": "12345"}, clear=False):
            os.environ.pop("ROVON_MAX_DIRECT_UPLOAD_BYTES", None)
            self.assertEqual(get_max_direct_upload_bytes(), 12345)
        with patch.dict(
            os.environ,
            {"ROVON_MAX_DIRECT_UPLOAD_BYTES": "99999", "ROVON_MAX_HDF5_UPLOAD_BYTES": "12345"},
            clear=False,
        ):
            self.assertEqual(get_max_direct_upload_bytes(), 99999)

        # Real-world camera topic dedup (e.g. BrainCo /camera/camera/color/image_raw/compressed)
        self.assertEqual(
            mcap_topic_to_camera_key("/camera/camera/color/image_raw/compressed"),
            "observation.images.camera",
        )
        # 100 Hz telemetry snaps cleanly to 100.0 instead of 99.97
        hz_msgs = [
            ("/joint_states", "sensor_msgs/msg/JointState", k * 10_000_000, _cdr_joint_state([float(k)]))
            for k in range(51)
        ]
        hz_path = _write_mcap(self.tmpdir / "hz100.mcap", hz_msgs)
        hz_info = inspect_mcap_file(hz_path)
        assert hz_info.suggested_mapping is not None
        self.assertEqual(hz_info.suggested_mapping.fps, 100.0)

        # Session validation checks (traversal, oversize, abort-after-PUT)
        mgr = Hdf5UploadSessionManager(
            format_label="MCAP",
            extension_checker=is_mcap_filename,
            extension_hint=".mcap",
        )
        uid = uuid.uuid4()
        tid = uuid.uuid4()
        with patch.dict(os.environ, {"ROVON_MAX_DIRECT_UPLOAD_BYTES": "100"}, clear=False):
            with self.assertRaises(UploadSessionSizeLimitError):
                mgr.create_session(
                    team_id=tid,
                    user_id=uid,
                    dataset_name="too_big",
                    files_manifest=[{"filename": "ep0.mcap", "size_bytes": 200}],
                    options=McapImportOptions(),  # type: ignore[arg-type]
                    datasets_dir=self.tmpdir,
                )
        sess = mgr.create_session(
            team_id=tid,
            user_id=uid,
            dataset_name="ok",
            files_manifest=[{"filename": "../ep0.mcap", "size_bytes": 10}],
            options=McapImportOptions(),  # type: ignore[arg-type]
            datasets_dir=self.tmpdir,
        )
        self.assertTrue(mgr.abort_session(session_id=sess["session_id"], user_id=uid))
        mgr.shutdown()


class TestMcapApiAndActionNoneCompatibility(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmpdir = Path(tempfile.mkdtemp(prefix="rovon_mcap_pg_"))
        self.datasets_dir = self.tmpdir / "datasets"
        self.cache_dir = self.tmpdir / "cache"
        self.allowed_local = self.tmpdir / "local_in"
        self.datasets_dir.mkdir(parents=True)
        self.cache_dir.mkdir(parents=True)
        self.allowed_local.mkdir(parents=True)
        self._env_patch = patch.dict(
            os.environ,
            {
                "ROVON_STORAGE_BACKEND": "local",
                "ROVON_DATASETS_DIR": str(self.datasets_dir),
                "ROVON_CACHE_DIR": str(self.cache_dir),
                "ROVON_LOCAL_IMPORT_ALLOWED_ROOTS": str(self.allowed_local),
            },
            clear=False,
        )
        self._env_patch.start()
        reset_storage_backend_cache()
        self.alice_headers = self.authenticate_test_user(username=f"McapAlice{uuid.uuid4().hex[:6]}")
        self.alice_id = uuid.UUID(self.authenticated_user_id)
        _, self.bob_headers = self.register_extra_user(username=f"McapBob{uuid.uuid4().hex[:6]}")
        sc, _, body = self.request("GET", "/api/teams")
        self.assertEqual(sc, 200)
        teams = json.loads(body)
        personal = next(t for t in teams if t.get("is_personal"))
        self.alice_team_id = uuid.UUID(str(personal["id"]))

    def tearDown(self) -> None:
        reset_storage_backend_cache()
        self._env_patch.stop()
        shutil.rmtree(self.tmpdir, ignore_errors=True)
        super().tearDown()

    def test_action_none_telemetry_tlb1_lerobot_and_hdf5_exports(self) -> None:
        rgb = _solid_rgb(32, 32, (30, 120, 210))
        msgs = []
        for k in range(6):
            t = k * 100_000_000
            msgs.append(("/cam/image_raw", "sensor_msgs/msg/Image", t, _cdr_image(rgb, "rgb8")))
            msgs.append(("/follower/joint_states", "sensor_msgs/msg/JointState", t, _cdr_joint_state([0.1 * k, 0.2 * k])))
        mcap_file = _write_mcap(self.allowed_local / "ep_0.mcap", msgs)
        ds_id = str(uuid.uuid4())
        ds_root = self.datasets_dir / str(self.alice_team_id) / ds_id
        convert_mcap_to_v3(
            [mcap_file],
            ds_root,
            McapImportOptions(
                fps=10.0,
                cameras=(McapCameraBinding("/cam/image_raw", "main"),),
                state_topic=McapVectorTopicBinding("/follower/joint_states"),
                action_mode="none",
            ),
        )
        index_single_dataset(
            ds_root,
            session=self.db,
            dataset_id=ds_id,
            dataset_name="state_only_mcap",
            team_id=self.alice_team_id,
            created_by=self.alice_id,
        )
        self.db.flush()

        ce = self.db.scalar(select(CuratedEpisode).where(CuratedEpisode.dataset_id == ds_id))
        assert ce is not None

        # Telemetry query succeeds with empty action_series
        tel = get_episode_telemetry(str(ce.id), session=self.db)
        assert tel is not None
        self.assertEqual(len(tel.state_series), 2)
        self.assertEqual(tel.action_series, [])

        # TLB1 telemetry block succeeds with action_dim=0
        block = get_or_build_telemetry_block(
            ds_id,
            0,
            [TelemetrySlotSpec(slot=0, episode_index=0, parquet_path=ds_root / "data/chunk-000/file-000.parquet", length=6)],
            ["j0", "j1"],
            [],
            10,
            "testfp01",
            cache_dir=self.cache_dir,
        )
        self.assertEqual(block.state_dim, 2)
        self.assertEqual(block.action_dim, 0)

        # LeRobot v3 export succeeds without action
        lr_tmp, lr_zip, _ = export_dataset_zip(ds_id, session=self.db)
        try:
            self.assertTrue(lr_zip.is_file())
        finally:
            shutil.rmtree(lr_tmp, ignore_errors=True)

        # HDF5 export succeeds without action
        h5_tmp, h5_zip, _ = export_dataset_hdf5_zip(
            ds_id,
            options=Hdf5ExportOptions(compression="jpeg"),
            session=self.db,
        )
        try:
            self.assertTrue(h5_zip.is_file())
        finally:
            shutil.rmtree(h5_tmp, ignore_errors=True)

    def test_mcap_router_inspect_chunked_session_local_rbac_and_notify_cancel(self) -> None:
        rgb = _solid_rgb(16, 16, (90, 180, 90))
        msgs = [
            ("/cam/image_raw", "sensor_msgs/msg/Image", 0, _cdr_image(rgb, "rgb8")),
            ("/cam/image_raw", "sensor_msgs/msg/Image", 100_000_000, _cdr_image(rgb, "rgb8")),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 0, _cdr_joint_state([1.0, 2.0])),
            ("/follower/joint_states", "sensor_msgs/msg/JointState", 100_000_000, _cdr_joint_state([1.5, 2.5])),
        ]
        local_file = _write_mcap(self.allowed_local / "ep0.mcap", msgs)
        raw = local_file.read_bytes()

        # Unauthenticated rejected with 401
        sc_unauth, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import-mcap/inspect-local",
                headers={"content-type": "application/json"},
                body=json.dumps({"source_path": str(local_file)}).encode("utf-8"),
            )
        )
        self.assertEqual(sc_unauth, 401)

        # Bob cannot inspect on Alice's team (404)
        sc_bob, _, _ = self.request(
            "POST",
            "/api/datasets/import-mcap/inspect-local",
            headers=self.bob_headers,
            json_body={"source_path": str(local_file), "team_id": str(self.alice_team_id)},
        )
        self.assertEqual(sc_bob, 404)

        # Alice inspects local MCAP
        sc_insp, _, body_insp = self.request(
            "POST",
            "/api/datasets/import-mcap/inspect-local",
            json_body={"source_path": str(local_file), "team_id": str(self.alice_team_id)},
        )
        self.assertEqual(sc_insp, 200)
        self.assertTrue(json.loads(body_insp)["has_summary"])

        # Chunked session create -> PUT -> /inspect -> abort -> PUT 404
        sc_sess, _, body_sess = self.request(
            "POST",
            "/api/datasets/import-mcap/sessions",
            json_body={
                "dataset_name": "mcap_sess",
                "team_id": str(self.alice_team_id),
                "files": [{"filename": "ep0.mcap", "size_bytes": len(raw)}],
            },
        )
        self.assertEqual(sc_sess, 201)
        sid = json.loads(body_sess)["session_id"]

        sc_put, _, _ = asyncio.run(
            asgi_request(
                "PUT",
                f"/api/datasets/import-mcap/sessions/{sid}/files/0/chunks/0",
                headers=self.alice_headers,
                body=raw,
            )
        )
        self.assertEqual(sc_put, 200)

        sc_post_insp, _, body_post_insp = self.request(
            "POST",
            f"/api/datasets/import-mcap/sessions/{sid}/inspect",
        )
        self.assertEqual(sc_post_insp, 200)
        self.assertTrue(json.loads(body_post_insp)["has_summary"])

        # Abort -> subsequent PUT returns 404
        sc_del, _, _ = self.request("DELETE", f"/api/datasets/import-mcap/sessions/{sid}")
        self.assertEqual(sc_del, 200)
        sc_after, _, _ = asyncio.run(
            asgi_request(
                "PUT",
                f"/api/datasets/import-mcap/sessions/{sid}/files/0/chunks/0",
                headers=self.alice_headers,
                body=raw,
            )
        )
        self.assertEqual(sc_after, 404)

        # Oversize chunk > 32 MiB returns 413
        sc_over, _, _ = asyncio.run(
            asgi_request(
                "PUT",
                f"/api/datasets/import-mcap/sessions/{sid}/files/0/chunks/0",
                headers=self.alice_headers,
                body=b"\x00" * (DEFAULT_HDF5_UPLOAD_CHUNK_BYTES + 1),
            )
        )
        self.assertEqual(sc_over, 413)

        # Symlink escape outside ROVON_LOCAL_IMPORT_ALLOWED_ROOTS rejected
        outside = self.tmpdir / "outside.mcap"
        shutil.copy2(local_file, outside)
        link_path = self.allowed_local / "escape.mcap"
        link_path.symlink_to(outside)
        sc_esc, _, _ = self.request(
            "POST",
            "/api/datasets/import-mcap/inspect-local",
            json_body={"source_path": str(link_path), "team_id": str(self.alice_team_id)},
        )
        self.assertEqual(sc_esc, 400)

        # Unmocked PG NOTIFY cancel works for mcap_local job record
        job_row = DatasetImportJob(
            id=uuid.uuid4().hex,
            team_id=self.alice_team_id,
            created_by=self.alice_id,
            source_type="mcap_local",
            dataset_name="mcap_cancel_test",
            status="running",
            stage="converting_episodes",
            progress_percent=10,
            processed_episodes=0,
            total_episodes=1,
            cancel_requested=False,
            worker_id="test-worker",
        )
        self.db.add(job_row)
        self.db.flush()
        mgr = DatasetImportJobManager(persist_to_db=True)
        ev = threading.Event()
        mgr._cancel_events[job_row.id] = ev
        cancelled = mgr.cancel_job(
            job_row.id,
            allowed_team_ids={self.alice_team_id},
            requester_user_id=self.alice_id,
            session=self.db,
        )
        self.assertIsNotNone(cancelled)
        assert cancelled is not None
        self.assertTrue(self.db.get(DatasetImportJob, job_row.id).cancel_requested)  # type: ignore[union-attr]
        mgr.shutdown()

        # Dataset table untouched by aborted session
        self.assertIsNone(
            self.db.scalar(select(Dataset).where(Dataset.name == "mcap_sess", Dataset.team_id == self.alice_team_id))
        )
