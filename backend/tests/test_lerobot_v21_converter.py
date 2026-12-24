"""Unit tests for LeRobot v2.1 validation, lossless v3.0 conversion, and import pipelines."""

from __future__ import annotations

import json
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path

import av
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

from rovon_server.import_validation import (
    ImportCancelledError,
    ImportValidationError,
    create_import_staging_dir,
    validate_episodes_and_media,
    validate_info_json,
)
from rovon_server.importer import (
    prepare_local_dataset_import,
    prepare_staged_zip_import,
)
from rovon_server.lerobot_v21_converter import convert_v21_to_v3

TEST_FPS = 10
VIDEO_WIDTH = 32
VIDEO_HEIGHT = 24


def _write_dummy_mp4(path: Path, frame_count: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    container = av.open(str(path), mode="w", options={"movflags": "faststart"})
    try:
        stream = container.add_stream("libx264", rate=TEST_FPS)
        stream.width = VIDEO_WIDTH
        stream.height = VIDEO_HEIGHT
        stream.pix_fmt = "yuv420p"
        for idx in range(frame_count):
            rgb = np.full((VIDEO_HEIGHT, VIDEO_WIDTH, 3), idx * 15, dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
            frame.pts = idx
            for pkt in stream.encode(frame):
                container.mux(pkt)
        for pkt in stream.encode():
            container.mux(pkt)
    finally:
        container.close()


def _create_v21_dataset(
    root: Path,
    *,
    codebase_version: str = "v2.1",
    episodes: tuple[tuple[int, int, str], ...] = ((0, 4, "pick cube"), (1, 6, "place cube")),
    with_stats: bool = True,
    image_only: bool = False,
) -> None:
    meta_dir = root / "meta"
    meta_dir.mkdir(parents=True, exist_ok=True)

    features: dict[str, object] = {
        "observation.state": {"dtype": "float32", "shape": [2], "names": ["j0", "j1"]},
        "action": {"dtype": "float32", "shape": [2], "names": ["j0", "j1"]},
    }
    if image_only:
        features["observation.images.top"] = {
            "dtype": "image",
            "shape": [VIDEO_HEIGHT, VIDEO_WIDTH, 3],
        }
    else:
        features["observation.images.top"] = {
            "dtype": "video",
            "shape": [VIDEO_HEIGHT, VIDEO_WIDTH, 3],
            "info": {"video.height": VIDEO_HEIGHT, "video.width": VIDEO_WIDTH, "video.fps": TEST_FPS},
        }

    total_frames = sum(ep_len for _, ep_len, _ in episodes)
    unique_tasks: list[str] = []
    for _, _, task in episodes:
        if task not in unique_tasks:
            unique_tasks.append(task)

    info = {
        "codebase_version": codebase_version,
        "robot_type": "so101",
        "total_episodes": len(episodes),
        "total_frames": total_frames,
        "total_tasks": len(unique_tasks),
        "chunks_size": 1000,
        "fps": TEST_FPS,
        "data_path": "data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet",
        "video_path": (
            None
            if image_only
            else "videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4"
        ),
        "features": features,
    }
    (meta_dir / "info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")

    (meta_dir / "tasks.jsonl").write_text(
        "\n".join(json.dumps({"task_index": i, "task": t}) for i, t in enumerate(unique_tasks)) + "\n",
        encoding="utf-8",
    )
    (meta_dir / "episodes.jsonl").write_text(
        "\n".join(
            json.dumps({"episode_index": ep_idx, "tasks": [task], "length": ep_len})
            for ep_idx, ep_len, task in episodes
        )
        + "\n",
        encoding="utf-8",
    )

    stats_lines: list[str] = []
    global_idx = 0
    for ep_idx, ep_len, task in episodes:
        task_idx = unique_tasks.index(task)
        vals = np.array([[float(global_idx + i), float(global_idx + i) + 1.0] for i in range(ep_len)], dtype=np.float32)
        pq_path = root / "data" / "chunk-000" / f"episode_{ep_idx:06d}.parquet"
        pq_path.parent.mkdir(parents=True, exist_ok=True)
        table = pa.table(
            {
                "episode_index": pa.array([ep_idx] * ep_len, type=pa.int64()),
                "frame_index": pa.array(list(range(ep_len)), type=pa.int64()),
                "index": pa.array(list(range(global_idx, global_idx + ep_len)), type=pa.int64()),
                "task_index": pa.array([task_idx] * ep_len, type=pa.int64()),
                "timestamp": pa.array([i / float(TEST_FPS) for i in range(ep_len)], type=pa.float32()),
                "observation.state": pa.array(vals.tolist(), type=pa.list_(pa.float32(), 2)),
                "action": pa.array(vals.tolist(), type=pa.list_(pa.float32(), 2)),
            }
        )
        pq.write_table(table, pq_path)

        if not image_only:
            mp4_path = (
                root / "videos" / "chunk-000" / "observation.images.top" / f"episode_{ep_idx:06d}.mp4"
            )
            _write_dummy_mp4(mp4_path, ep_len)

        if with_stats:
            stats_lines.append(
                json.dumps(
                    {
                        "episode_index": ep_idx,
                        "stats": {
                            "observation.state": {
                                "min": vals.min(axis=0).tolist(),
                                "max": vals.max(axis=0).tolist(),
                                "mean": vals.mean(axis=0).tolist(),
                                "std": vals.std(axis=0).tolist(),
                                "count": [ep_len],
                            }
                        },
                    }
                )
            )
        global_idx += ep_len

    if with_stats:
        (meta_dir / "episodes_stats.jsonl").write_text("\n".join(stats_lines) + "\n", encoding="utf-8")


def _create_minimal_v3_dataset(root: Path, frame_count: int = 4) -> None:
    (root / "meta" / "episodes" / "chunk-000").mkdir(parents=True, exist_ok=True)
    (root / "data" / "chunk-000").mkdir(parents=True, exist_ok=True)
    _write_dummy_mp4(
        root / "videos" / "observation.images.top" / "chunk-000" / "file-000.mp4",
        frame_count,
    )
    info = {
        "codebase_version": "v3.0",
        "robot_type": "so101",
        "total_episodes": 1,
        "total_frames": frame_count,
        "total_tasks": 1,
        "chunks_size": 1000,
        "fps": TEST_FPS,
        "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
        "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
        "features": {
            "observation.state": {"dtype": "float32", "shape": [2], "names": ["j0", "j1"]},
            "action": {"dtype": "float32", "shape": [2], "names": ["j0", "j1"]},
            "observation.images.top": {
                "dtype": "video",
                "shape": [VIDEO_HEIGHT, VIDEO_WIDTH, 3],
                "info": {"video.height": VIDEO_HEIGHT, "video.width": VIDEO_WIDTH, "video.fps": TEST_FPS},
            },
        },
    }
    (root / "meta" / "info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")
    pq.write_table(
        pa.table(
            {
                "episode_index": pa.array([0] * frame_count, type=pa.int64()),
                "frame_index": pa.array(list(range(frame_count)), type=pa.int64()),
                "index": pa.array(list(range(frame_count)), type=pa.int64()),
                "task_index": pa.array([0] * frame_count, type=pa.int64()),
                "timestamp": pa.array([i / float(TEST_FPS) for i in range(frame_count)], type=pa.float32()),
                "observation.state": pa.array([[0.0, 1.0]] * frame_count, type=pa.list_(pa.float32(), 2)),
                "action": pa.array([[0.0, 1.0]] * frame_count, type=pa.list_(pa.float32(), 2)),
            }
        ),
        root / "data" / "chunk-000" / "file-000.parquet",
    )
    pq.write_table(
        pa.table(
            {
                "episode_index": pa.array([0], type=pa.int64()),
                "tasks": pa.array([["pick cube"]]),
                "length": pa.array([frame_count], type=pa.int64()),
                "data/chunk_index": pa.array([0], type=pa.int64()),
                "data/file_index": pa.array([0], type=pa.int64()),
                "dataset_from_index": pa.array([0], type=pa.int64()),
                "dataset_to_index": pa.array([frame_count], type=pa.int64()),
                "videos/observation.images.top/chunk_index": pa.array([0], type=pa.int64()),
                "videos/observation.images.top/file_index": pa.array([0], type=pa.int64()),
                "videos/observation.images.top/from_timestamp": pa.array([0.0], type=pa.float64()),
                "videos/observation.images.top/to_timestamp": pa.array(
                    [frame_count / float(TEST_FPS)], type=pa.float64()
                ),
            }
        ),
        root / "meta" / "episodes" / "chunk-000" / "file-000.parquet",
    )


class LeRobotV21ConverterTests(unittest.TestCase):
    def test_convert_v21_to_v3_copy_and_stats_pooling(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "src_v21"
            dst = Path(tmp) / "dst_v3"
            _create_v21_dataset(src)

            info = validate_info_json(src)
            updated_info, episode_rows = convert_v21_to_v3(src, dst, info, move_files=False)

            self.assertEqual(updated_info["codebase_version"], "v3.0")
            self.assertEqual(updated_info["total_episodes"], 2)
            self.assertEqual(updated_info["total_frames"], 10)
            self.assertEqual(updated_info["total_tasks"], 2)
            self.assertEqual(len(episode_rows), 2)
            self.assertEqual(episode_rows[0]["dataset_from_index"], 0)
            self.assertEqual(episode_rows[0]["dataset_to_index"], 4)
            self.assertEqual(episode_rows[1]["dataset_from_index"], 4)
            self.assertEqual(episode_rows[1]["dataset_to_index"], 10)

            # Converted directory must pass strict v3.0 validation unchanged.
            validated_info = validate_info_json(dst)
            self.assertEqual(validated_info["codebase_version"], "v3.0")
            validated_rows = validate_episodes_and_media(dst, validated_info)
            self.assertEqual(len(validated_rows), 2)
            self.assertTrue((dst / "meta" / "tasks.parquet").is_file())
            self.assertTrue((dst / "meta" / "stats.json").is_file())

            # Source files remain untouched in copy mode.
            self.assertTrue((src / "data" / "chunk-000" / "episode_000000.parquet").is_file())

            stats = json.loads((dst / "meta" / "stats.json").read_text(encoding="utf-8"))
            all_vals = np.array([[float(i), float(i) + 1.0] for i in range(10)], dtype=np.float64)
            self.assertEqual(stats["observation.state"]["count"], [10])
            np.testing.assert_allclose(stats["observation.state"]["min"], all_vals.min(axis=0))
            np.testing.assert_allclose(stats["observation.state"]["max"], all_vals.max(axis=0))
            np.testing.assert_allclose(stats["observation.state"]["mean"], all_vals.mean(axis=0))
            np.testing.assert_allclose(stats["observation.state"]["std"], all_vals.std(axis=0))

    def test_convert_v21_move_files_and_cancel(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "src_v21"
            dst = Path(tmp) / "dst_v3"
            _create_v21_dataset(src, with_stats=False)
            info = validate_info_json(src)

            cancel = threading.Event()
            cancel.set()
            with self.assertRaises(ImportCancelledError):
                convert_v21_to_v3(src, dst, info, move_files=True, cancel_event=cancel)

            convert_v21_to_v3(src, dst, info, move_files=True)
            self.assertFalse((src / "data" / "chunk-000" / "episode_000000.parquet").exists())
            self.assertTrue((dst / "data" / "chunk-000" / "file-000.parquet").is_file())
            self.assertFalse((dst / "meta" / "stats.json").exists())

    def test_rejects_v20_and_image_only_v21(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            v20_dir = Path(tmp) / "v20"
            _create_v21_dataset(v20_dir, codebase_version="v2.0")
            with self.assertRaises(ImportValidationError) as ctx:
                validate_info_json(v20_dir)
            self.assertIn("v2.0", str(ctx.exception))

            img_dir = Path(tmp) / "img_only"
            _create_v21_dataset(img_dir, image_only=True)
            with self.assertRaises(ImportValidationError) as ctx_img:
                validate_info_json(img_dir)
            self.assertIn("image-only", str(ctx_img.exception).lower())

    def test_rejects_malformed_jsonl_duplicates_and_path_traversal(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "bad_v21"
            dst = Path(tmp) / "dst"
            _create_v21_dataset(src)
            info = validate_info_json(src)

            # Duplicate episode_index
            (src / "meta" / "episodes.jsonl").write_text(
                json.dumps({"episode_index": 0, "length": 4})
                + "\n"
                + json.dumps({"episode_index": 0, "length": 4})
                + "\n",
                encoding="utf-8",
            )
            with self.assertRaises(ImportValidationError):
                convert_v21_to_v3(src, dst, info, move_files=False)

            # Path traversal in data_path
            (src / "meta" / "episodes.jsonl").write_text(
                json.dumps({"episode_index": 0, "length": 4}) + "\n",
                encoding="utf-8",
            )
            bad_info = dict(info)
            bad_info["data_path"] = "../escape_{episode_index}.parquet"
            with self.assertRaises(ImportValidationError):
                convert_v21_to_v3(src, dst, bad_info, move_files=False)

            # Missing episodes.jsonl
            (src / "meta" / "episodes.jsonl").unlink()
            with self.assertRaises(ImportValidationError):
                convert_v21_to_v3(src, dst, info, move_files=False)

    def test_zip_and_local_import_behavior_for_v21_and_v3(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            datasets_dir = root / "datasets"
            src_v21 = root / "src_v21"
            src_v3 = root / "src_v3"
            zip_path = root / "v21.zip"

            _create_v21_dataset(src_v21)
            _create_minimal_v3_dataset(src_v3)
            with zipfile.ZipFile(zip_path, "w") as zf:
                for f in sorted(src_v21.rglob("*")):
                    if f.is_file():
                        zf.write(f, arcname=f"v21_ds/{f.relative_to(src_v21).as_posix()}")

            # ZIP import auto-converts v2.1 -> v3.0
            target_dir, staging_dir = create_import_staging_dir(datasets_dir)
            staged_zip = prepare_staged_zip_import(
                zip_path=zip_path,
                staging_dir=staging_dir,
                target_datasets_dir=target_dir,
                original_filename="v21.zip",
                dataset_name="v21_from_zip",
                unlink_source_zip=False,
            )
            self.assertEqual(staged_zip.info["codebase_version"], "v3.0")
            self.assertTrue((staged_zip.destination / "meta" / "episodes" / "chunk-000" / "file-000.parquet").is_file())

            # Local link mode is rejected for v2.1
            with self.assertRaises(ImportValidationError) as ctx:
                prepare_local_dataset_import(
                    source_path=str(src_v21),
                    mode="link",
                    dataset_name="v21_link_denied",
                    datasets_dir=datasets_dir,
                )
            self.assertIn("link", str(ctx.exception).lower())

            # Local copy mode auto-converts v2.1 -> v3.0
            staged_local_v21 = prepare_local_dataset_import(
                source_path=str(src_v21),
                mode="copy",
                dataset_name="v21_local_copy",
                datasets_dir=datasets_dir,
            )
            self.assertFalse(staged_local_v21.destination.is_symlink())
            self.assertEqual(staged_local_v21.info["codebase_version"], "v3.0")
            self.assertTrue((staged_local_v21.destination / "meta" / "tasks.parquet").is_file())

            # Local link mode remains supported for v3.0
            staged_local_v3 = prepare_local_dataset_import(
                source_path=str(src_v3),
                mode="link",
                dataset_name="v3_local_link",
                datasets_dir=datasets_dir,
            )
            self.assertTrue(staged_local_v3.destination.is_symlink())
            self.assertEqual(staged_local_v3.info["codebase_version"], "v3.0")

    def test_multi_chunk_non_contiguous_episodes_and_missing_tasks_jsonl(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "multi_v21"
            dst = Path(tmp) / "multi_v3"
            episodes = ((0, 3, "grab"), (2, 4, "lift"), (5, 2, "drop"))
            _create_v21_dataset(src, episodes=episodes, with_stats=False)

            # Force chunks_size=2 and move episode files into episode_chunk folders.
            info_path = src / "meta" / "info.json"
            info = json.loads(info_path.read_text(encoding="utf-8"))
            info["chunks_size"] = 2
            info_path.write_text(json.dumps(info, indent=2), encoding="utf-8")
            for ep_idx, _ep_len, _task in episodes:
                ep_chunk = ep_idx // 2
                if ep_chunk == 0:
                    continue
                src_pq = src / "data" / "chunk-000" / f"episode_{ep_idx:06d}.parquet"
                dst_pq = src / "data" / f"chunk-{ep_chunk:03d}" / f"episode_{ep_idx:06d}.parquet"
                dst_pq.parent.mkdir(parents=True, exist_ok=True)
                src_pq.replace(dst_pq)
                src_mp4 = (
                    src / "videos" / "chunk-000" / "observation.images.top" / f"episode_{ep_idx:06d}.mp4"
                )
                dst_mp4 = (
                    src
                    / "videos"
                    / f"chunk-{ep_chunk:03d}"
                    / "observation.images.top"
                    / f"episode_{ep_idx:06d}.mp4"
                )
                dst_mp4.parent.mkdir(parents=True, exist_ok=True)
                src_mp4.replace(dst_mp4)

            # Remove optional meta/tasks.jsonl to verify tasks are built from episodes.jsonl.
            (src / "meta" / "tasks.jsonl").unlink()

            updated_info, rows = convert_v21_to_v3(src, dst, validate_info_json(src), move_files=False)
            self.assertEqual(updated_info["total_chunks"], 2)
            self.assertEqual(updated_info["total_episodes"], 3)
            self.assertEqual(updated_info["total_frames"], 9)
            self.assertEqual(updated_info["total_tasks"], 3)
            self.assertEqual([r["episode_index"] for r in rows], [0, 2, 5])
            self.assertEqual((rows[0]["data/chunk_index"], rows[0]["data/file_index"]), (0, 0))
            self.assertEqual((rows[1]["data/chunk_index"], rows[1]["data/file_index"]), (0, 1))
            self.assertEqual((rows[2]["data/chunk_index"], rows[2]["data/file_index"]), (1, 0))
            self.assertEqual((rows[2]["dataset_from_index"], rows[2]["dataset_to_index"]), (7, 9))
            self.assertTrue((dst / "data" / "chunk-001" / "file-000.parquet").is_file())
            self.assertTrue((dst / "meta" / "tasks.parquet").is_file())

    def test_task_index_fallback_and_mixed_video_image_features(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "task_idx_v21"
            dst = Path(tmp) / "task_idx_v3"
            _create_v21_dataset(src, episodes=((0, 4, "mapped task"),), with_stats=False)

            # Replace tasks array with task_index only.
            (src / "meta" / "episodes.jsonl").write_text(
                json.dumps({"episode_index": 0, "length": 4, "task_index": 0}) + "\n",
                encoding="utf-8",
            )
            # Add an image feature alongside video to verify mixed features are accepted.
            info_path = src / "meta" / "info.json"
            info = json.loads(info_path.read_text(encoding="utf-8"))
            info["features"]["observation.images.depth"] = {
                "dtype": "image",
                "shape": [VIDEO_HEIGHT, VIDEO_WIDTH, 1],
            }
            info_path.write_text(json.dumps(info, indent=2), encoding="utf-8")

            updated_info, rows = convert_v21_to_v3(src, dst, validate_info_json(src), move_files=False)
            self.assertEqual(rows[0]["tasks"], ["mapped task"])
            self.assertEqual(updated_info["total_tasks"], 1)

    def test_rejects_bad_template_parquet_length_mismatch_and_missing_column(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "corrupt_v21"
            dst = Path(tmp) / "corrupt_v3"
            _create_v21_dataset(src, episodes=((0, 4, "pick cube"),), with_stats=False)
            info = validate_info_json(src)

            # Unknown placeholder in data_path template
            bad_tpl = dict(info)
            bad_tpl["data_path"] = "data/{unknown_key}.parquet"
            with self.assertRaises(ImportValidationError) as ctx_tpl:
                convert_v21_to_v3(src, dst, bad_tpl, move_files=False)
            self.assertIn("template", str(ctx_tpl.exception).lower())

            # Length mismatch between episodes.jsonl and Parquet row count
            (src / "meta" / "episodes.jsonl").write_text(
                json.dumps({"episode_index": 0, "length": 99, "tasks": ["pick cube"]}) + "\n",
                encoding="utf-8",
            )
            with self.assertRaises(ImportValidationError) as ctx_len:
                convert_v21_to_v3(src, dst, info, move_files=False)
            self.assertIn("mismatch", str(ctx_len.exception).lower())

            # Missing episode_index column in Parquet
            (src / "meta" / "episodes.jsonl").write_text(
                json.dumps({"episode_index": 0, "length": 4, "tasks": ["pick cube"]}) + "\n",
                encoding="utf-8",
            )
            pq.write_table(
                pa.table({"frame_index": pa.array([0, 1, 2, 3], type=pa.int64())}),
                src / "data" / "chunk-000" / "episode_000000.parquet",
            )
            with self.assertRaises(ImportValidationError) as ctx_col:
                convert_v21_to_v3(src, dst, info, move_files=False)
            self.assertIn("episode_index", str(ctx_col.exception))

    def test_hf_import_job_converts_v21_and_preserves_original_revision(self) -> None:
        import uuid
        from contextlib import contextmanager
        from unittest.mock import MagicMock, patch

        from rovon_server.hf_import_jobs import HfImportJobManager

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            datasets_dir = root / "datasets"
            src_v21 = root / "hf_v21_src"
            _create_v21_dataset(src_v21, with_stats=True)

            stages: list[str] = []
            captured_staged = {}

            def _fake_download(repo_id: str, target_dir: Path, **_kwargs: object) -> Path:
                import shutil

                shutil.copytree(src_v21, target_dir, dirs_exist_ok=True)
                return target_dir

            def _fake_index(staged, **_kwargs: object):
                captured_staged["info"] = staged.info
                captured_staged["hf_revision"] = staged.hf_revision
                captured_staged["hf_repo_id"] = staged.hf_repo_id
                return MagicMock(
                    dataset_id=staged.dataset_id,
                    dataset_name=staged.dataset_name,
                    team_id=str(uuid.uuid4()),
                    episodes_indexed=2,
                    total_frames=10,
                    robot_type="so101",
                    message="ok",
                )

            @contextmanager
            def _fake_session():
                mock_db = MagicMock()
                mock_db.scalar.return_value = None
                yield mock_db

            manager = HfImportJobManager(persist_to_db=False)
            orig_update = manager._update

            def _spy_update(job_id: str, **kwargs: object) -> None:
                stage = kwargs.get("stage")
                if isinstance(stage, str):
                    stages.append(stage)
                orig_update(job_id, **kwargs)  # type: ignore[arg-type]

            manager._update = _spy_update  # type: ignore[method-assign]
            try:
                with (
                    patch("rovon_server.hf_import_jobs.get_session", _fake_session),
                    patch("rovon_server.hf_import_jobs.preflight_check_hf_dataset", return_value={"codebase_version": "v2.1"}),
                    patch("rovon_server.hf_import_jobs.download_hf_dataset_snapshot", side_effect=_fake_download),
                    patch("rovon_server.hf_import_jobs.create_import_staging_dir", side_effect=lambda: create_import_staging_dir(datasets_dir)),
                    patch("rovon_server.hf_import_jobs.index_staged_dataset_import", side_effect=_fake_index),
                ):
                    team_id = uuid.uuid4()
                    user_id = uuid.uuid4()
                    rec = manager.start_job(
                        repo_id="org/v21_dataset",
                        revision=None,
                        dataset_name="v21_from_hf",
                        team_id=team_id,
                        created_by=user_id,
                        token=None,
                    )
                    manager._run_job(
                        rec.job_id,
                        repo_id="org/v21_dataset",
                        revision=None,
                        dataset_name="v21_from_hf",
                        team_id=team_id,
                        created_by=user_id,
                        token=None,
                        cancel_event=threading.Event(),
                    )
            finally:
                manager.shutdown()

            self.assertIn("converting", stages)
            self.assertEqual(captured_staged["info"]["codebase_version"], "v3.0")
            self.assertEqual(captured_staged["hf_revision"], "v2.1")
            self.assertEqual(captured_staged["hf_repo_id"], "org/v21_dataset")


if __name__ == "__main__":
    unittest.main()
