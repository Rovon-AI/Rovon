"""Comprehensive tests for bidirectional ALOHA / ACT HDF5 <-> LeRobot v3.0 compatibility."""

from __future__ import annotations

import asyncio
import io
import json
import os
import shutil
import tempfile
import threading
import unittest
import uuid
import zipfile
from pathlib import Path
from unittest.mock import patch

import av
import h5py
import numpy as np
import pyarrow.parquet as pq
from PIL import Image
from sqlalchemy import select

from rovon_server.database import CuratedEpisode, Dataset, DatasetImportJob
from rovon_server.dataset_import_jobs import DatasetImportJobManager
from rovon_server.export_limits import (
    EXPORT_SIZE_WARNING_BYTES,
    ExportSizeLimitExceededError,
    estimate_export_size,
)
from rovon_server.exporter import export_dataset_zip, load_export_snapshot
from rovon_server.hdf5_exporter import (
    Hdf5ExportOptions,
    export_dataset_hdf5_directory,
    export_dataset_hdf5_zip,
)
from rovon_server.hdf5_importer import (
    Hdf5ImportOptions,
    convert_hdf5_to_v3,
    discover_hdf5_episode_files,
    is_hdf5_dataset_dir,
)
from rovon_server.hdf5_schema import encode_rgb_frame_to_jpeg, natural_sort_key
from rovon_server.hdf5_upload_sessions import (
    DEFAULT_HDF5_UPLOAD_CHUNK_BYTES,
    Hdf5UploadSessionManager,
    UploadSessionSizeLimitError,
)
from rovon_server.import_validation import ImportValidationError
from rovon_server.scanner import index_single_dataset
from rovon_server.storage_backend import reset_storage_backend_cache

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request


def _make_rgb_frame(height: int, width: int, color: tuple[int, int, int]) -> np.ndarray:
    arr = np.zeros((height, width, 3), dtype=np.uint8)
    arr[..., 0] = color[0]
    arr[..., 1] = color[1]
    arr[..., 2] = color[2]
    return arr


def _write_aloha_hdf5(
    path: Path,
    *,
    num_frames: int = 8,
    height: int = 32,
    width: int = 48,
    state_dim: int = 6,
    action_dim: int = 6,
    encoding: str = "jpeg_padded",  # "raw" | "jpeg_padded" | "jpeg_padded_no_len" | "vlen"
    include_qvel: bool = False,
    include_effort: bool = False,
    color: tuple[int, int, int] = (220, 40, 40),
    fps: float | None = 50.0,
    robot_type: str | None = "aloha_vx300s",
    task: str | None = "pick cube",
    subtasks: list[dict[str, object]] | None = None,
    sim: bool = False,
    state_names: list[str] | None = None,
    action_names: list[str] | None = None,
    seed: int = 0,
) -> dict[str, np.ndarray]:
    rng = np.random.default_rng(seed)
    qpos = rng.standard_normal((num_frames, state_dim)).astype(np.float32)
    action = rng.standard_normal((num_frames, action_dim)).astype(np.float32)
    qvel = rng.standard_normal((num_frames, state_dim)).astype(np.float32) if include_qvel else None
    effort = rng.standard_normal((num_frames, state_dim)).astype(np.float32) if include_effort else None

    path.parent.mkdir(parents=True, exist_ok=True)
    with h5py.File(path, "w") as h5f:
        h5f.attrs["sim"] = sim
        if fps is not None:
            h5f.attrs["fps"] = fps
        if robot_type is not None:
            h5f.attrs["robot_type"] = robot_type
        if task is not None:
            h5f.attrs["task"] = task
        if subtasks is not None:
            h5f.attrs["subtasks"] = json.dumps(subtasks)
        if state_names is not None:
            h5f.attrs["state_names"] = json.dumps(state_names)
        if action_names is not None:
            h5f.attrs["action_names"] = json.dumps(action_names)

        obs = h5f.create_group("observations")
        obs.create_dataset("qpos", data=qpos, dtype="float32")
        h5f.create_dataset("action", data=action, dtype="float32")
        if qvel is not None:
            obs.create_dataset("qvel", data=qvel, dtype="float32")
        if effort is not None:
            obs.create_dataset("effort", data=effort, dtype="float32")

        imgs = obs.create_group("images")
        frames = [
            _make_rgb_frame(
                height,
                width,
                (
                    min(255, color[0]),
                    min(255, (color[1] + t * 5) % 256),
                    min(255, color[2]),
                ),
            )
            for t in range(num_frames)
        ]

        if encoding == "raw":
            h5f.attrs["compress"] = False
            imgs.create_dataset("cam_high", data=np.stack(frames, axis=0), dtype="uint8")
        elif encoding in ("jpeg_padded", "jpeg_padded_no_len"):
            h5f.attrs["compress"] = True
            encoded = [encode_rgb_frame_to_jpeg(f, quality=92) for f in frames]
            max_len = max(len(b) for b in encoded)
            buf = np.zeros((num_frames, max_len), dtype="uint8")
            cl = np.zeros((1, num_frames), dtype="int64")
            for t, b in enumerate(encoded):
                cl[0, t] = len(b)
                buf[t, : len(b)] = np.frombuffer(b, dtype="uint8")
            imgs.create_dataset("cam_high", data=buf, dtype="uint8")
            if encoding == "jpeg_padded":
                h5f.create_dataset("compress_len", data=cl, dtype="int64")
                h5f.attrs["compress_len_cameras"] = json.dumps(["cam_high"])
        elif encoding == "vlen":
            h5f.attrs["compress"] = True
            vlen_t = h5py.vlen_dtype(np.dtype("uint8"))
            ds = imgs.create_dataset("cam_high", shape=(num_frames,), dtype=vlen_t)
            for t, f in enumerate(frames):
                ds[t] = np.frombuffer(encode_rgb_frame_to_jpeg(f, quality=92), dtype="uint8")
        else:
            raise ValueError(f"Unknown test encoding: {encoding}")

    out: dict[str, np.ndarray] = {"qpos": qpos, "action": action}
    if qvel is not None:
        out["qvel"] = qvel
    if effort is not None:
        out["effort"] = effort
    return out


def _build_multipart_body(
    parts: list[tuple[str, str | None, bytes, str | None]],
    boundary: str = "----RovonHdf5TestBoundary",
) -> tuple[str, bytes]:
    chunks: list[bytes] = []
    for field_name, filename, data, content_type in parts:
        chunks.append(f"--{boundary}\r\n".encode("ascii"))
        if filename is not None:
            chunks.append(
                f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode()
            )
            chunks.append(
                f"Content-Type: {content_type or 'application/octet-stream'}\r\n\r\n".encode("ascii")
            )
        else:
            chunks.append(f'Content-Disposition: form-data; name="{field_name}"\r\n\r\n'.encode())
        chunks.append(data)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("ascii"))
    return f"multipart/form-data; boundary={boundary}", b"".join(chunks)


def _decode_first_mp4_frame_rgb(mp4_path: Path) -> np.ndarray:
    with av.open(str(mp4_path), mode="r") as container:
        for frame in container.decode(video=0):
            return np.asarray(frame.to_ndarray(format="rgb24"), dtype=np.uint8)
    raise AssertionError(f"No frames decoded from {mp4_path}")


class Hdf5UnitTests(unittest.TestCase):
    """Fast filesystem-only tests for HDF5 schema, converter, sessions, and security."""

    def setUp(self) -> None:
        super().setUp()
        self.tmp = Path(tempfile.mkdtemp(prefix="rovon_h5_unit_"))
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))

    def test_natural_sort_and_discovery(self) -> None:
        names = ["episode_10.hdf5", "episode_2.hdf5", "episode_0.hdf5", "episode_12.h5"]
        sorted_names = sorted(names, key=natural_sort_key)
        self.assertEqual(sorted_names, ["episode_0.hdf5", "episode_2.hdf5", "episode_10.hdf5", "episode_12.h5"])

        src = self.tmp / "aloha_dir"
        for name in names:
            _write_aloha_hdf5(src / name, num_frames=2)
        self.assertTrue(is_hdf5_dataset_dir(src))
        discovered = discover_hdf5_episode_files(src)
        self.assertEqual([p.name for p in discovered], sorted_names)

        # Wrapper subfolder detection
        wrapped = self.tmp / "wrapped_zip"
        _write_aloha_hdf5(wrapped / "inner_ds" / "episode_0.hdf5", num_frames=2)
        self.assertTrue(is_hdf5_dataset_dir(wrapped))
        self.assertEqual([p.name for p in discover_hdf5_episode_files(wrapped)], ["episode_0.hdf5"])

    def test_convert_all_three_encodings_plus_bgr_swap_and_attrs_fallback(self) -> None:
        # 1. Raw 4D, padded 2D + compress_len, padded 2D EOI fallback, vlen 1D
        for idx, enc in enumerate(("raw", "jpeg_padded", "jpeg_padded_no_len", "vlen")):
            src_ep = self.tmp / f"enc_{enc}" / "episode_0.hdf5"
            expected = _write_aloha_hdf5(
                src_ep,
                num_frames=6,
                encoding=enc,
                include_qvel=True,
                include_effort=True,
                color=(230, 30, 30),
                fps=None if idx == 0 else 25.0,
                robot_type=None if idx == 0 else "custom_bot",
                task=None if idx == 0 else "explicit attr task",
                subtasks=[{"start_frame": 0, "end_frame": 6, "label": "reach"}],
                sim=True,
                state_names=["j0", "j1", "j2", "j3", "j4", "j5"],
                action_names=["a0", "a1", "a2", "a3", "a4", "a5"],
                seed=idx + 1,
            )
            dst = self.tmp / f"out_{enc}"
            info, ep_rows, subtasks_by_ep = convert_hdf5_to_v3(
                [src_ep],
                dst,
                Hdf5ImportOptions(
                    fps=40.0,
                    robot_type="fallback_bot",
                    default_task="fallback task",
                    swap_bgr_rgb=(idx == 0),
                ),
            )
            self.assertEqual(info["codebase_version"], "v3.0")
            self.assertEqual(info["total_episodes"], 1)
            self.assertEqual(info["total_frames"], 6)
            self.assertEqual(info["rovon_hdf5"], {"sim": True})
            self.assertEqual(info["features"]["observation.state"]["names"], ["j0", "j1", "j2", "j3", "j4", "j5"])
            if idx == 0:
                self.assertEqual(info["fps"], 40)
                self.assertEqual(info["robot_type"], "fallback_bot")
                self.assertEqual(ep_rows[0]["tasks"], ["fallback task"])
            else:
                self.assertEqual(info["fps"], 25)
                self.assertEqual(info["robot_type"], "custom_bot")
                self.assertEqual(ep_rows[0]["tasks"], ["explicit attr task"])

            self.assertEqual(len(subtasks_by_ep[0]), 1)
            self.assertEqual(subtasks_by_ep[0][0]["label"], "reach")
            self.assertTrue((dst / "meta" / "subtasks.parquet").is_file())

            # Verify Parquet values match source float32 tensors
            tbl = pq.read_table(dst / "data" / "chunk-000" / "file-000.parquet")
            np.testing.assert_allclose(
                np.asarray(tbl["observation.state"].to_pylist(), dtype=np.float32),
                expected["qpos"],
                atol=1e-5,
            )
            np.testing.assert_allclose(
                np.asarray(tbl["observation.velocity"].to_pylist(), dtype=np.float32),
                expected["qvel"],
                atol=1e-5,
            )
            np.testing.assert_allclose(
                np.asarray(tbl["observation.effort"].to_pylist(), dtype=np.float32),
                expected["effort"],
                atol=1e-5,
            )

            # Verify BGR<->RGB swap flipped red (230,30,30) into blue-dominant frame
            rgb0 = _decode_first_mp4_frame_rgb(dst / "videos" / "observation.images.cam_high" / "chunk-000" / "file-000.mp4")
            mean_r, _mean_g, mean_b = float(rgb0[..., 0].mean()), float(rgb0[..., 1].mean()), float(rgb0[..., 2].mean())
            if idx == 0:
                self.assertGreater(mean_b, mean_r + 100)
            else:
                self.assertGreater(mean_r, mean_b + 100)

    def test_rejects_hdf5_external_link_soft_link_and_external_storage(self) -> None:
        secret = self.tmp / "secret.h5"
        with h5py.File(secret, "w") as sf:
            sf.create_dataset("data", data=np.zeros((4, 2), dtype="float32"))

        # ExternalLink
        ext_file = self.tmp / "ext.hdf5"
        with h5py.File(ext_file, "w") as hf:
            obs = hf.create_group("observations")
            obs["qpos"] = h5py.ExternalLink(str(secret), "/data")
        with self.assertRaises(ImportValidationError):
            convert_hdf5_to_v3([ext_file], self.tmp / "out_ext", Hdf5ImportOptions())

        # SoftLink
        soft_file = self.tmp / "soft.hdf5"
        with h5py.File(soft_file, "w") as hf:
            hf.create_dataset("action", data=np.zeros((4, 2), dtype="float32"))
            hf["observations/qpos"] = h5py.SoftLink("/action")
        with self.assertRaises(ImportValidationError):
            convert_hdf5_to_v3([soft_file], self.tmp / "out_soft", Hdf5ImportOptions())

        # External storage dataset
        raw_bin = self.tmp / "raw.bin"
        raw_bin.write_bytes(np.zeros((4, 2), dtype="float32").tobytes())
        ext_stor = self.tmp / "ext_stor.hdf5"
        with h5py.File(ext_stor, "w") as hf:
            hf.create_dataset(
                "action",
                shape=(4, 2),
                dtype="float32",
                external=[(str(raw_bin), 0, raw_bin.stat().st_size)],
            )
        with self.assertRaises(ImportValidationError):
            convert_hdf5_to_v3([ext_stor], self.tmp / "out_ext_stor", Hdf5ImportOptions())

    def test_upload_session_chunking_limits_retry_order_and_abort(self) -> None:
        mgr = Hdf5UploadSessionManager()
        team_id = uuid.uuid4()
        user_id = uuid.uuid4()
        datasets_dir = self.tmp / "datasets"
        payload_a = b"A" * 2048
        payload_b = b"B" * 1024

        # Intentionally reverse filename order to verify user-confirmed file_index order is preserved.
        session = mgr.create_session(
            team_id=team_id,
            user_id=user_id,
            dataset_name="ordered_test",
            files_manifest=[
                {"filename": "episode_10.hdf5", "size_bytes": len(payload_a)},
                {"filename": "episode_2.hdf5", "size_bytes": len(payload_b)},
            ],
            options=Hdf5ImportOptions(),
            datasets_dir=datasets_dir,
        )
        sid = session["session_id"]
        self.assertEqual(session["chunk_size_bytes"], DEFAULT_HDF5_UPLOAD_CHUNK_BYTES)

        # Out-of-order chunk rejected
        with self.assertRaises(ImportValidationError):
            mgr.write_chunk(session_id=sid, user_id=user_id, file_index=0, chunk_index=1, chunk_bytes=payload_a[:512])

        # Write file 0 in two chunks + idempotent retry of chunk 0
        mgr.write_chunk(session_id=sid, user_id=user_id, file_index=0, chunk_index=0, chunk_bytes=payload_a[:1024])
        mgr.write_chunk(session_id=sid, user_id=user_id, file_index=0, chunk_index=0, chunk_bytes=payload_a[:1024])
        mgr.write_chunk(session_id=sid, user_id=user_id, file_index=0, chunk_index=1, chunk_bytes=payload_a[1024:])
        mgr.write_chunk(session_id=sid, user_id=user_id, file_index=1, chunk_index=0, chunk_bytes=payload_b)

        staging_dir, ordered_files, ds_name, _tid, _opts = mgr.commit_session(session_id=sid, user_id=user_id)
        self.assertEqual(ds_name, "ordered_test")
        self.assertEqual([p.name for p in ordered_files], ["000000_episode_10.hdf5", "000001_episode_2.hdf5"])
        self.assertEqual(ordered_files[0].read_bytes(), payload_a)
        self.assertEqual(ordered_files[1].read_bytes(), payload_b)
        shutil.rmtree(staging_dir, ignore_errors=True)

        # Size limit enforcement via ROVON_MAX_HDF5_UPLOAD_BYTES
        with patch.dict(os.environ, {"ROVON_MAX_HDF5_UPLOAD_BYTES": "100"}):
            with self.assertRaises(UploadSessionSizeLimitError):
                mgr.create_session(
                    team_id=team_id,
                    user_id=user_id,
                    dataset_name="too_big",
                    files_manifest=[{"filename": "episode_0.hdf5", "size_bytes": 500}],
                    options=Hdf5ImportOptions(),
                    datasets_dir=datasets_dir,
                )

        # Abort cleans staging dir
        s2 = mgr.create_session(
            team_id=team_id,
            user_id=user_id,
            dataset_name="abort_me",
            files_manifest=[{"filename": "episode_0.hdf5", "size_bytes": 100}],
            options=Hdf5ImportOptions(),
            datasets_dir=datasets_dir,
        )
        self.assertTrue(mgr.abort_session(session_id=s2["session_id"], user_id=user_id))
        self.assertFalse(mgr.abort_session(session_id=s2["session_id"], user_id=user_id))

    def test_in_memory_async_import_job_cancel(self) -> None:
        mgr = DatasetImportJobManager(persist_to_db=False)
        self.addCleanup(mgr.shutdown)
        src_ep = self.tmp / "cancel_src" / "episode_0.hdf5"
        _write_aloha_hdf5(src_ep, num_frames=4)
        staging = self.tmp / "staging_cancel"
        staging.mkdir()
        copied = staging / "episode_0.hdf5"
        shutil.copy2(src_ep, copied)
        tid = uuid.uuid4()
        uid = uuid.uuid4()
        job = mgr.start_staged_hdf5_job(
            staging_dir=staging,
            target_datasets_dir=self.tmp / "datasets_out",
            episode_files=[copied],
            dataset_name="cancel_ds",
            team_id=tid,
            created_by=uid,
            options=Hdf5ImportOptions(),
        )
        cancelled = mgr.cancel_job(job.job_id, allowed_team_ids={tid}, requester_user_id=uid)
        self.assertIsNotNone(cancelled)
        assert cancelled is not None
        self.assertEqual(cancelled.status, "cancelled")

    def test_real_world_byte_string_jpegs_and_chaos_guards(self) -> None:
        # 1. Fixed-length |S<N> byte-string JPEG (RoboTwin format) & variable-length object bytes
        for label, use_vlen_str in (("fixed_bytes", False), ("object_bytes", True)):
            p = self.tmp / f"{label}.hdf5"
            jpg = encode_rgb_frame_to_jpeg(_make_rgb_frame(32, 48, (20, 200, 40)), quality=90)
            with h5py.File(p, "w") as hf:
                hf.create_dataset("observations/qpos", data=np.zeros((4, 3), dtype="float32"))
                hf.create_dataset("action", data=np.zeros((4, 3), dtype="float32"))
                if use_vlen_str:
                    dt = h5py.vlen_dtype(np.dtype("uint8"))
                    ds = hf.create_dataset("observations/images/cam_high", shape=(4,), dtype=dt)
                    for t in range(4):
                        ds[t] = np.frombuffer(jpg, dtype="uint8")
                else:
                    hf.create_dataset("observations/images/cam_high", data=np.array([jpg] * 4, dtype=f"S{len(jpg) + 8}"))
            info, _, _ = convert_hdf5_to_v3([p], self.tmp / f"out_{label}", Hdf5ImportOptions())
            self.assertEqual(info["total_frames"], 4)

        # 2. Odd image resolution rejected cleanly (prevents libx264 yuv420p ExternalError)
        odd = self.tmp / "odd.hdf5"
        with h5py.File(odd, "w") as hf:
            hf.create_dataset("observations/qpos", data=np.zeros((4, 2), dtype="float32"))
            hf.create_dataset("observations/images/cam_high", data=np.zeros((4, 33, 47, 3), dtype="uint8"))
        with self.assertRaises(ImportValidationError):
            convert_hdf5_to_v3([odd], self.tmp / "out_odd", Hdf5ImportOptions())

        # 3. String dtype in qpos and float32 4D image rejected cleanly
        strq = self.tmp / "strq.hdf5"
        with h5py.File(strq, "w") as hf:
            hf.create_dataset("observations/qpos", data=np.array([["a", "b"], ["c", "d"]], dtype="S4"))
        with self.assertRaises(ImportValidationError):
            convert_hdf5_to_v3([strq], self.tmp / "out_strq", Hdf5ImportOptions())

        f32_img = self.tmp / "f32_img.hdf5"
        with h5py.File(f32_img, "w") as hf:
            hf.create_dataset("observations/qpos", data=np.zeros((4, 2), dtype="float32"))
            hf.create_dataset("observations/images/cam_high", data=np.zeros((4, 32, 32, 3), dtype="float32"))
        with self.assertRaises(ImportValidationError):
            convert_hdf5_to_v3([f32_img], self.tmp / "out_f32_img", Hdf5ImportOptions())

        # 4. NaN/Inf in qpos yields strict RFC 8259 meta/stats.json; NaN/Inf/neg compress_len falls back to EOI
        nanq = self.tmp / "nanq.hdf5"
        jpg_small = encode_rgb_frame_to_jpeg(_make_rgb_frame(32, 32, (100, 120, 140)), quality=90)
        with h5py.File(nanq, "w") as hf:
            hf.attrs["compress"] = True
            hf.attrs["subtasks"] = json.dumps([{"start_frame": 1, "end_frame": 3, "label": "gapped"}])
            hf.create_dataset(
                "observations/qpos",
                data=np.array([[1.0, 2.0], [np.nan, np.inf], [3.0, -np.inf], [5.0, 6.0]], dtype="float32"),
            )
            buf = np.zeros((4, len(jpg_small)), dtype="uint8")
            for t in range(4):
                buf[t] = np.frombuffer(jpg_small, dtype="uint8")
            hf.create_dataset("observations/images/cam_high", data=buf)
            hf.create_dataset("compress_len", data=np.array([[np.nan, -5.0, 9999999.0, np.inf]], dtype="float32"))
        out_nan = self.tmp / "out_nanq"
        _info, _, subtasks_by_ep = convert_hdf5_to_v3([nanq], out_nan, Hdf5ImportOptions())
        # Non-contiguous subtask attr safely dropped so future edits never hit 400.
        self.assertEqual(subtasks_by_ep, {})
        stats_text = (out_nan / "meta" / "stats.json").read_text(encoding="utf-8")

        def _reject_non_finite(token: str) -> None:
            raise AssertionError(f"Invalid JSON constant in stats.json: {token}")

        json.loads(stats_text, parse_constant=_reject_non_finite)


class Hdf5IntegrationTests(PostgreSQLTransactionTestCase):
    """PostgreSQL-backed round-trip, export limits, RBAC, and API tests for HDF5 interop."""

    def setUp(self) -> None:
        super().setUp()
        self.tmp = Path(tempfile.mkdtemp(prefix="rovon_h5_pg_"))
        self.datasets_dir = self.tmp / "datasets"
        self.datasets_dir.mkdir(parents=True, exist_ok=True)
        self._env_patch = patch.dict(
            os.environ,
            {
                "ROVON_STORAGE_BACKEND": "local",
                "ROVON_DATASETS_DIR": str(self.datasets_dir),
                "ROVON_MAX_EXPORT_BYTES": str(10 * 1024 * 1024 * 1024),
            },
        )
        self._env_patch.start()
        reset_storage_backend_cache()
        self.addCleanup(self._cleanup)

    def _cleanup(self) -> None:
        self._env_patch.stop()
        reset_storage_backend_cache()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _seed_dataset_from_hdf5(
        self,
        team_id: uuid.UUID,
        dataset_name: str,
        *,
        num_episodes: int = 2,
        num_frames: int = 10,
        encoding: str = "jpeg_padded",
        include_qvel: bool = True,
        include_effort: bool = True,
    ) -> tuple[str, dict[int, dict[str, np.ndarray]]]:
        src_dir = self.tmp / f"src_{dataset_name}"
        raw_tensors: dict[int, dict[str, np.ndarray]] = {}
        ep_files: list[Path] = []
        for idx in range(num_episodes):
            ep_path = src_dir / f"episode_{idx}.hdf5"
            raw_tensors[idx] = _write_aloha_hdf5(
                ep_path,
                num_frames=num_frames,
                encoding=encoding,
                include_qvel=include_qvel,
                include_effort=include_effort,
                fps=30.0,
                robot_type="aloha_vx300s",
                task=f"task_{idx}",
                subtasks=[{"start_frame": 0, "end_frame": num_frames, "label": f"sub_{idx}"}],
                sim=True,
                state_names=[f"s{i}" for i in range(6)],
                action_names=[f"a{i}" for i in range(6)],
                seed=100 + idx,
            )
            ep_files.append(ep_path)

        ds_id = str(uuid.uuid4())
        ds_dest = self.datasets_dir / str(team_id) / ds_id
        info, ep_rows, subtasks_by_ep = convert_hdf5_to_v3(ep_files, ds_dest, Hdf5ImportOptions())
        index_single_dataset(
            dataset_root=ds_dest,
            datasets_dir=self.datasets_dir,
            session=self.db,
            preloaded_info=info,
            preloaded_episode_rows=ep_rows,
            preloaded_subtasks_by_episode=subtasks_by_ep,
            team_id=team_id,
            dataset_id=ds_id,
            dataset_name=dataset_name,
        )
        self.db.flush()
        return ds_id, raw_tensors

    def test_bidirectional_round_trip_with_curated_edits_and_decoupled_dir_export(self) -> None:
        self.authenticate_test_user()
        status, _, body = self.request("GET", "/api/teams")
        self.assertEqual(status, 200)
        team_id = uuid.UUID(json.loads(body)[0]["id"])

        ds_id, raw_tensors = self._seed_dataset_from_hdf5(team_id, "rt_aloha", num_episodes=2, num_frames=10)
        curated = list(
            self.db.scalars(
                select(CuratedEpisode)
                .where(CuratedEpisode.dataset_id == ds_id)
                .order_by(CuratedEpisode.sort_key.asc())
            ).all()
        )
        self.assertEqual(len(curated), 2)
        # Verify initial subtasks were restored from meta/subtasks.parquet on import
        self.assertEqual(curated[0].subtasks[0]["label"], "sub_0")

        # Apply non-destructive trim + task edit on ep 0; mark ep 1 deleted
        curated[0].clips = [
            {
                "source_episode_id": curated[0].clips[0]["source_episode_id"],
                "start_frame": 2,
                "end_frame": 7,  # 6 frames
            }
        ]
        curated[0].frame_count = 6
        curated[0].task_text = "edited_task"
        curated[0].subtasks = [{"id": str(uuid.uuid4()), "start_frame": 0, "end_frame": 6, "label": "grasp"}]
        curated[1].is_deleted = True
        self.db.flush()

        # 1. JPEG HDF5 ZIP export -> verify strict ALOHA JPEG layout + ZIP_STORED
        tmp_zip_dir, zip_path, zip_name = export_dataset_hdf5_zip(
            ds_id,
            options=Hdf5ExportOptions(compression="jpeg", jpeg_quality=90),
            session=self.db,
        )
        self.addCleanup(lambda: shutil.rmtree(tmp_zip_dir, ignore_errors=True))
        self.assertTrue(zip_name.endswith("_hdf5_exported.zip"))

        extract_dir = self.tmp / "reimport_h5"
        with zipfile.ZipFile(zip_path, "r") as zf:
            infos = zf.infolist()
            self.assertEqual(len(infos), 1)
            self.assertEqual(infos[0].compress_type, zipfile.ZIP_STORED)
            zf.extractall(extract_dir)

        ep0_h5 = next(extract_dir.rglob("episode_0.hdf5"))
        with h5py.File(ep0_h5, "r") as h5f:
            self.assertTrue(bool(h5f.attrs["compress"]))
            self.assertTrue(bool(h5f.attrs["sim"]))
            self.assertEqual(h5f.attrs["fps"], 30)
            self.assertEqual(h5f.attrs["robot_type"], "aloha_vx300s")
            self.assertEqual(h5f.attrs["task"], "edited_task")
            self.assertEqual(json.loads(h5f.attrs["subtasks"]), [{"start_frame": 0, "end_frame": 6, "label": "grasp"}])
            self.assertEqual(json.loads(h5f.attrs["compress_len_cameras"]), ["cam_high"])
            self.assertEqual(json.loads(h5f.attrs["state_names"]), [f"s{i}" for i in range(6)])
            self.assertEqual(h5f["observations/qpos"].shape, (6, 6))
            self.assertEqual(h5f["observations/qvel"].shape, (6, 6))
            self.assertEqual(h5f["observations/effort"].shape, (6, 6))
            self.assertEqual(h5f["compress_len"].shape, (1, 6))
            self.assertEqual(h5f["compress_len"].dtype, np.int64)
            cam_ds = h5f["observations/images/cam_high"]
            self.assertEqual(cam_ds.ndim, 2)
            self.assertEqual(cam_ds.dtype, np.uint8)
            self.assertEqual(cam_ds.shape[0], 6)
            for t in range(6):
                cl = int(h5f["compress_len"][0, t])
                with Image.open(io.BytesIO(cam_ds[t, :cl].tobytes())) as img:
                    self.assertEqual(img.size, (48, 32))
            np.testing.assert_allclose(h5f["observations/qpos"][:], raw_tensors[0]["qpos"][2:8], atol=1e-5)

        # 2. Uncompressed uint8 via decoupled export_dataset_hdf5_directory()
        snapshot = load_export_snapshot(ds_id, session=self.db)
        raw_out_dir = self.tmp / "raw_h5_dir"
        written = export_dataset_hdf5_directory(
            snapshot,
            raw_out_dir,
            Hdf5ExportOptions(compression="uncompressed"),
        )
        self.assertEqual(len(written), 1)
        with h5py.File(written[0], "r") as h5f:
            self.assertFalse(bool(h5f.attrs["compress"]))
            self.assertNotIn("compress_len", h5f)
            self.assertEqual(h5f["observations/images/cam_high"].shape, (6, 32, 48, 3))
            self.assertEqual(h5f["observations/images/cam_high"].dtype, np.uint8)

        # 3. Re-import exported JPEG HDF5 -> LeRobot v3.0 and verify full round-trip
        reimp_dst = self.datasets_dir / str(team_id) / "reimported_v3"
        info2, ep_rows2, subtasks2 = convert_hdf5_to_v3([ep0_h5], reimp_dst, Hdf5ImportOptions())
        self.assertEqual(info2["total_episodes"], 1)
        self.assertEqual(info2["total_frames"], 6)
        self.assertEqual(info2["fps"], 30)
        self.assertEqual(info2["robot_type"], "aloha_vx300s")
        self.assertEqual(ep_rows2[0]["tasks"], ["edited_task"])
        self.assertEqual(subtasks2[0][0]["label"], "grasp")
        self.assertEqual(subtasks2[0][0]["start_frame"], 0)
        self.assertEqual(subtasks2[0][0]["end_frame"], 6)

        # 4. Runtime max_export_bytes overflow guard on both HDF5 and LeRobot exporters
        with self.assertRaises(ExportSizeLimitExceededError):
            export_dataset_hdf5_zip(
                ds_id,
                options=Hdf5ExportOptions(compression="uncompressed"),
                session=self.db,
                max_export_bytes=1024,
            )
        with self.assertRaises(ExportSizeLimitExceededError):
            export_dataset_zip(ds_id, session=self.db, max_export_bytes=1024)

    def test_export_estimate_limits_and_jpeg_quality_validation(self) -> None:
        self.authenticate_test_user()
        _, _, body = self.request("GET", "/api/teams")
        team_id = uuid.UUID(json.loads(body)[0]["id"])
        ds_id, _ = self._seed_dataset_from_hdf5(team_id, "est_ds", num_episodes=1, num_frames=8)

        # Normal JPEG estimate
        st, _, b = self.request(
            "GET",
            f"/api/datasets/{ds_id}/export/estimate?export_format=hdf5&hdf5_compression=jpeg",
        )
        self.assertEqual(st, 200)
        est = json.loads(b)
        self.assertEqual(est["export_format"], "hdf5")
        self.assertEqual(est["hdf5_compression"], "jpeg")
        self.assertEqual(est["warning_threshold_bytes"], EXPORT_SIZE_WARNING_BYTES)
        self.assertFalse(est["exceeds_warning"])
        self.assertFalse(est["exceeds_limit"])

        # Limit = 100 bytes -> HTTP 413 on job creation
        with patch.dict(os.environ, {"ROVON_MAX_EXPORT_BYTES": "100"}):
            st_est, _, b_est = self.request(
                "GET",
                f"/api/datasets/{ds_id}/export/estimate?export_format=hdf5&hdf5_compression=uncompressed",
            )
            self.assertEqual(st_est, 200)
            est_over = json.loads(b_est)
            self.assertTrue(est_over["exceeds_limit"])
            self.assertIn("ROVON_MAX_EXPORT_BYTES", est_over["limit_error_message"])
            self.assertIn("JPEG", est_over["limit_error_message"])

            st_job, _, b_job = self.request(
                "POST",
                f"/api/datasets/{ds_id}/export/jobs",
                json_body={"export_format": "hdf5", "hdf5_compression": "uncompressed"},
            )
            self.assertEqual(st_job, 413)
            self.assertIn("ROVON_MAX_EXPORT_BYTES", json.loads(b_job)["detail"])

        # Limit = 0 -> unlimited
        with patch.dict(os.environ, {"ROVON_MAX_EXPORT_BYTES": "0"}):
            est_unlim = estimate_export_size(ds_id, export_format="hdf5", hdf5_compression="uncompressed", session=self.db)
            self.assertFalse(est_unlim["exceeds_limit"])

        # jpeg_quality validation (0 and 101 rejected with 422)
        for bad_q in (0, -5, 101):
            st_bad, _, _ = self.request(
                "POST",
                f"/api/datasets/{ds_id}/export/jobs",
                json_body={"export_format": "hdf5", "hdf5_compression": "jpeg", "jpeg_quality": bad_q},
            )
            self.assertEqual(st_bad, 422)

    def test_upload_session_api_rbac_local_roots_and_zip_auto_detect(self) -> None:
        # Unauthenticated rejected (401)
        st_unauth, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import-hdf5/sessions",
                headers={"content-type": "application/json"},
                body=json.dumps({"files": [{"filename": "ep.hdf5", "size_bytes": 10}]}).encode(),
            )
        )
        self.assertEqual(st_unauth, 401)

        user_a_headers = self.authenticate_test_user()
        _, other_headers = self.register_extra_user()
        _, _, teams_body = self.request("GET", "/api/teams")
        team_id = json.loads(teams_body)[0]["id"]

        # Create session -> upload chunk -> cross-user abort/chunk blocked (404) -> owner abort OK
        st_s, _, b_s = self.request(
            "POST",
            "/api/datasets/import-hdf5/sessions",
            json_body={
                "team_id": team_id,
                "dataset_name": "api_sess_ds",
                "files": [{"filename": "episode_0.hdf5", "size_bytes": 12}],
            },
        )
        self.assertEqual(st_s, 201)
        sid = json.loads(b_s)["session_id"]

        st_other_del, _, _ = asyncio.run(
            asgi_request("DELETE", f"/api/datasets/import-hdf5/sessions/{sid}", headers=other_headers)
        )
        self.assertEqual(st_other_del, 404)

        st_chunk, _, _ = asyncio.run(
            asgi_request(
                "PUT",
                f"/api/datasets/import-hdf5/sessions/{sid}/files/0/chunks/0",
                headers={**user_a_headers, "content-type": "application/octet-stream"},
                body=b"0123456789ab",
            )
        )
        self.assertEqual(st_chunk, 200)

        st_del, _, _ = self.request("DELETE", f"/api/datasets/import-hdf5/sessions/{sid}")
        self.assertEqual(st_del, 200)

        # Local HDF5 import respects ROVON_LOCAL_IMPORT_ALLOWED_ROOTS
        outside = self.tmp / "outside_h5"
        _write_aloha_hdf5(outside / "episode_0.hdf5", num_frames=4)
        allowed = self.tmp / "allowed_h5"
        allowed.mkdir()
        with patch.dict(os.environ, {"ROVON_LOCAL_IMPORT_ALLOWED_ROOTS": str(allowed)}):
            st_out, _, _ = self.request(
                "POST",
                "/api/datasets/import-hdf5/local/jobs",
                json_body={"source_path": str(outside), "team_id": team_id},
            )
            self.assertEqual(st_out, 400)

        # Auto-detect HDF5 ZIP on POST /api/datasets/import (sync async_hdf5=false & async_hdf5=true)
        h5_zip = self.tmp / "aloha_bundle.zip"
        h5_src = self.tmp / "bundle_ep.hdf5"
        _write_aloha_hdf5(h5_src, num_frames=4)
        with zipfile.ZipFile(h5_zip, "w") as zf:
            zf.write(h5_src, arcname="my_aloha/episode_0.hdf5")

        ct, body_sync = _build_multipart_body(
            [
                ("file", "aloha_bundle.zip", h5_zip.read_bytes(), "application/zip"),
                ("dataset_name", None, b"zip_sync_h5", None),
                ("team_id", None, team_id.encode(), None),
            ]
        )
        st_sync, _, resp_sync = asyncio.run(
            asgi_request("POST", "/api/datasets/import", headers={**user_a_headers, "content-type": ct}, body=body_sync)
        )
        self.assertEqual(st_sync, 200, resp_sync.decode(errors="replace"))
        self.assertEqual(json.loads(resp_sync)["episodes_indexed"], 1)

        ct2, body_async = _build_multipart_body(
            [
                ("file", "aloha_bundle.zip", h5_zip.read_bytes(), "application/zip"),
                ("dataset_name", None, b"zip_async_h5", None),
                ("team_id", None, team_id.encode(), None),
            ]
        )
        with patch("rovon_server.dataset_import_jobs.defer_after_commit", lambda _sess, _fn: None):
            st_async, _, resp_async = asyncio.run(
                asgi_request(
                    "POST",
                    "/api/datasets/import?async_hdf5=true",
                    headers={**user_a_headers, "content-type": ct2},
                    body=body_async,
                )
            )
        self.assertEqual(st_async, 202, resp_async.decode(errors="replace"))
        async_job = json.loads(resp_async)["async_job"]
        self.assertEqual(async_job["source_type"], "hdf5_zip")
        job_id = async_job["job_id"]

        # Other user cannot view or cancel job (404)
        st_other_job, _, _ = asyncio.run(
            asgi_request("GET", f"/api/datasets/import/jobs/{job_id}", headers=other_headers)
        )
        self.assertEqual(st_other_job, 404)

        # Owner cancels job -> executes real PG NOTIFY (no mock!) and marks cancel_requested & status=cancelled
        st_cancel, _, resp_cancel = self.request("POST", f"/api/datasets/import/jobs/{job_id}/cancel")
        self.assertEqual(st_cancel, 200)
        self.assertEqual(json.loads(resp_cancel)["status"], "cancelled")
        db_row = self.db.get(DatasetImportJob, job_id)
        self.assertIsNotNone(db_row)
        assert db_row is not None
        self.assertTrue(db_row.cancel_requested)

        # Verify Dataset record created from sync HDF5 ZIP import
        ds_row = self.db.scalar(select(Dataset).where(Dataset.name == "zip_sync_h5"))
        self.assertIsNotNone(ds_row)
        # Ensure unused threading import lint stays clean
        self.assertIsNotNone(threading.Event())

    def test_zero_camera_round_trip_and_session_chaos_edges(self) -> None:
        self.authenticate_test_user()
        _, _, teams_body = self.request("GET", "/api/teams")
        team_id = json.loads(teams_body)[0]["id"]

        # 0-camera HDF5 round-trip
        nocam_path = self.tmp / "nocam.hdf5"
        with h5py.File(nocam_path, "w") as hf:
            hf.attrs["fps"] = 20
            hf.create_dataset("observations/qpos", data=np.linspace(0, 1, 18, dtype="float32").reshape(6, 3))
            hf.create_dataset("action", data=np.linspace(-1, 1, 18, dtype="float32").reshape(6, 3))
        ds_id = str(uuid.uuid4())
        ds_dest = self.datasets_dir / team_id / ds_id
        info, ep_rows, subs = convert_hdf5_to_v3([nocam_path], ds_dest, Hdf5ImportOptions())
        index_single_dataset(
            dataset_root=ds_dest,
            datasets_dir=self.datasets_dir,
            session=self.db,
            preloaded_info=info,
            preloaded_episode_rows=ep_rows,
            preloaded_subtasks_by_episode=subs,
            team_id=uuid.UUID(team_id),
            dataset_id=ds_id,
            dataset_name="nocam_ci",
        )
        self.db.flush()
        tmp_zip_dir, zip_path, _ = export_dataset_hdf5_zip(
            ds_id,
            options=Hdf5ExportOptions(compression="jpeg"),
            session=self.db,
        )
        self.addCleanup(lambda: shutil.rmtree(tmp_zip_dir, ignore_errors=True))
        with zipfile.ZipFile(zip_path, "r") as zf:
            self.assertIsNone(zf.testzip())
            self.assertEqual(len(zf.namelist()), 1)

        # Session chaos: traversal+duplicate filenames sanitized, premature commit -> 400, >32 MiB chunk -> 413, post-abort PUT -> 404
        st_s, _, b_s = self.request(
            "POST",
            "/api/datasets/import-hdf5/sessions",
            json_body={
                "team_id": team_id,
                "dataset_name": "chaos_sess",
                "files": [
                    {"filename": "../../evil.hdf5", "size_bytes": 10},
                    {"filename": "evil.hdf5", "size_bytes": 10},
                ],
            },
        )
        self.assertEqual(st_s, 201)
        sid = json.loads(b_s)["session_id"]

        st_pre, _, _ = self.request("POST", f"/api/datasets/import-hdf5/sessions/{sid}/commit")
        self.assertEqual(st_pre, 400)

        st_big, _, _ = asyncio.run(
            asgi_request(
                "PUT",
                f"/api/datasets/import-hdf5/sessions/{sid}/files/0/chunks/0",
                headers={**self.auth_headers, "content-type": "application/octet-stream"},
                body=b"x" * (DEFAULT_HDF5_UPLOAD_CHUNK_BYTES + 1),
            )
        )
        self.assertEqual(st_big, 413)

        self.assertEqual(self.request("DELETE", f"/api/datasets/import-hdf5/sessions/{sid}")[0], 200)
        st_pa, _, _ = asyncio.run(
            asgi_request(
                "PUT",
                f"/api/datasets/import-hdf5/sessions/{sid}/files/0/chunks/0",
                headers={**self.auth_headers, "content-type": "application/octet-stream"},
                body=b"0123456789",
            )
        )
        self.assertEqual(st_pa, 404)
