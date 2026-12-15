"""PostgreSQL integration tests for streaming ZIP import and local symlink/copy import."""

from __future__ import annotations

import asyncio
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
import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

try:
    from .pg_test_base import PostgreSQLTransactionTestCase, asgi_request
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase, asgi_request

from rovon_server.importer import (
    ZIP_UPLOAD_FILENAME,
    ImportCancelledError,
    create_import_staging_dir,
    prepare_staged_zip_import,
)

TEST_FPS = 10
VIDEO_WIDTH = 64
VIDEO_HEIGHT = 48


def _create_sample_dataset_dir(target_root: Path, total_frames: int = 8) -> None:
    """Create a valid minimal LeRobot v3.0 dataset folder at ``target_root``."""
    (target_root / "meta" / "episodes" / "chunk-000").mkdir(parents=True, exist_ok=True)
    (target_root / "data" / "chunk-000").mkdir(parents=True, exist_ok=True)
    mp4_path = target_root / "videos" / "observation.images.top" / "chunk-000" / "file-000.mp4"
    mp4_path.parent.mkdir(parents=True, exist_ok=True)

    container = av.open(str(mp4_path), mode="w", options={"movflags": "faststart"})
    try:
        stream = container.add_stream("libx264", rate=TEST_FPS)
        stream.width = VIDEO_WIDTH
        stream.height = VIDEO_HEIGHT
        stream.pix_fmt = "yuv420p"
        for idx in range(total_frames):
            rgb = np.full((VIDEO_HEIGHT, VIDEO_WIDTH, 3), idx * 10, dtype=np.uint8)
            frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
            frame.pts = idx
            for pkt in stream.encode(frame):
                container.mux(pkt)
        for pkt in stream.encode():
            container.mux(pkt)
    finally:
        container.close()

    info = {
        "codebase_version": "v3.0",
        "robot_type": "so101",
        "total_episodes": 1,
        "total_frames": total_frames,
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
                "names": ["height", "width", "channels"],
                "info": {"video.height": VIDEO_HEIGHT, "video.width": VIDEO_WIDTH, "video.fps": TEST_FPS},
            },
        },
    }
    (target_root / "meta" / "info.json").write_text(json.dumps(info, indent=2), encoding="utf-8")

    pd.DataFrame(
        {"task_index": [0]},
        index=pd.Index(["pick cube"], name="task"),
    ).to_parquet(target_root / "meta" / "tasks.parquet")

    data_table = pa.table(
        {
            "episode_index": pa.array([0] * total_frames, type=pa.int64()),
            "frame_index": pa.array(list(range(total_frames)), type=pa.int64()),
            "index": pa.array(list(range(total_frames)), type=pa.int64()),
            "task_index": pa.array([0] * total_frames, type=pa.int64()),
            "timestamp": pa.array([i / float(TEST_FPS) for i in range(total_frames)], type=pa.float32()),
            "observation.state": pa.array(
                [[float(i), float(i) + 1.0] for i in range(total_frames)],
                type=pa.list_(pa.float32(), 2),
            ),
            "action": pa.array(
                [[float(i) * 2.0, float(i) * 2.0] for i in range(total_frames)],
                type=pa.list_(pa.float32(), 2),
            ),
        }
    )
    pq.write_table(data_table, target_root / "data" / "chunk-000" / "file-000.parquet")

    ep_table = pa.table(
        {
            "episode_index": pa.array([0], type=pa.int64()),
            "tasks": pa.array([["pick cube"]]),
            "length": pa.array([total_frames], type=pa.int64()),
            "data/chunk_index": pa.array([0], type=pa.int64()),
            "data/file_index": pa.array([0], type=pa.int64()),
            "dataset_from_index": pa.array([0], type=pa.int64()),
            "dataset_to_index": pa.array([total_frames], type=pa.int64()),
            "videos/observation.images.top/chunk_index": pa.array([0], type=pa.int64()),
            "videos/observation.images.top/file_index": pa.array([0], type=pa.int64()),
            "videos/observation.images.top/from_timestamp": pa.array([0.0], type=pa.float64()),
            "videos/observation.images.top/to_timestamp": pa.array(
                [total_frames / float(TEST_FPS)], type=pa.float64()
            ),
        }
    )
    pq.write_table(ep_table, target_root / "meta" / "episodes" / "chunk-000" / "file-000.parquet")


def _build_zip_from_dir(source_dir: Path, zip_path: Path, wrap_top_folder: str | None) -> None:
    """Create a ZIP archive either at archive root or nested under ``wrap_top_folder``."""
    with zipfile.ZipFile(zip_path, "w") as zf:
        for file_path in sorted(source_dir.rglob("*")):
            if file_path.is_file():
                rel = file_path.relative_to(source_dir).as_posix()
                arcname = f"{wrap_top_folder}/{rel}" if wrap_top_folder else rel
                zf.write(file_path, arcname=arcname)


def _encode_multipart_upload(
    zip_bytes: bytes,
    filename: str,
    dataset_name: str | None = None,
) -> tuple[dict[str, str], bytes]:
    """Encode an RFC 7578 multipart/form-data request body without extra HTTP client deps."""
    boundary = f"----RovonBoundary{uuid.uuid4().hex}"
    parts: list[bytes] = [
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            "Content-Type: application/zip\r\n\r\n"
        ).encode()
        + zip_bytes
        + b"\r\n"
    ]
    if dataset_name is not None:
        parts.append(
            (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="dataset_name"\r\n\r\n'
                f"{dataset_name}\r\n"
            ).encode()
        )
    parts.append(f"--{boundary}--\r\n".encode())
    body = b"".join(parts)
    headers = {"content-type": f"multipart/form-data; boundary={boundary}"}
    return headers, body


class TestDatasetImportEndpoints(PostgreSQLTransactionTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="rovon_import_test_")
        self.root = Path(self.tmp_dir.name)
        self.datasets_dir = self.root / "datasets"
        self.datasets_dir.mkdir(parents=True, exist_ok=True)
        self.external_dir = self.root / "external"
        self.external_dir.mkdir(parents=True, exist_ok=True)

        self.env_patch = patch.dict(
            os.environ,
            {"ROVON_DATASETS_DIR": str(self.datasets_dir)},
        )
        self.env_patch.start()
        self.authenticate_test_user()

    def tearDown(self) -> None:
        self.env_patch.stop()
        self.tmp_dir.cleanup()
        super().tearDown()

    def _assert_no_staging_leftovers(self) -> None:
        staging_entries = [p for p in self.datasets_dir.iterdir() if p.name.startswith(".staging_")]
        self.assertEqual(staging_entries, [], f"Unexpected staging leftovers: {staging_entries}")

    def test_streaming_zip_import_normalizes_folders_and_cleans_staging(self) -> None:
        src_ds = self.external_dir / "raw_ds"
        _create_sample_dataset_dir(src_ds)

        nested_zip = self.root / "nested.zip"
        _build_zip_from_dir(src_ds, nested_zip, wrap_top_folder="wrapped_ds")
        headers, body = _encode_multipart_upload(nested_zip.read_bytes(), "ignored_name.zip")
        st_nested, _, res_nested = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={**self.auth_headers, **headers},
                body=body,
            )
        )
        self.assertEqual(st_nested, 200)
        nested_payload = json.loads(res_nested)
        nested_id = nested_payload["dataset_id"]
        nested_team_id = nested_payload["team_id"]
        uuid.UUID(nested_id)
        self.assertEqual(nested_payload["dataset_name"], "wrapped_ds")
        self.assertTrue(
            (self.datasets_dir / nested_team_id / nested_id / "meta" / "info.json").is_file()
        )
        self._assert_no_staging_leftovers()

        # Duplicate name within the SAME team must return 409 Conflict and leave no staging dir behind.
        st_dup, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={**self.auth_headers, **headers},
                body=body,
            )
        )
        self.assertEqual(st_dup, 409)
        self._assert_no_staging_leftovers()

        # Root-level ZIP with custom dataset_name.
        root_zip = self.root / "root_level.zip"
        _build_zip_from_dir(src_ds, root_zip, wrap_top_folder=None)
        headers2, body2 = _encode_multipart_upload(
            root_zip.read_bytes(), "root_level.zip", dataset_name="root_custom_ds"
        )
        st_root, _, res_root = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={**self.auth_headers, **headers2},
                body=body2,
            )
        )
        self.assertEqual(st_root, 200)
        root_payload = json.loads(res_root)
        uuid.UUID(root_payload["dataset_id"])
        self.assertEqual(root_payload["dataset_name"], "root_custom_ds")
        self._assert_no_staging_leftovers()

        # Unsafe zip-slip archive must return 400 and clean up staging directory.
        evil_zip = self.root / "evil.zip"
        with zipfile.ZipFile(evil_zip, "w") as zf:
            zf.writestr("../escape.txt", "bad")
        headers_evil, body_evil = _encode_multipart_upload(evil_zip.read_bytes(), "evil.zip")
        st_evil, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={**self.auth_headers, **headers_evil},
                body=body_evil,
            )
        )
        self.assertEqual(st_evil, 400)
        self._assert_no_staging_leftovers()

    def test_local_import_link_and_copy_modes(self) -> None:
        ext_link_src = self.external_dir / "ext_link_ds"
        _create_sample_dataset_dir(ext_link_src, total_frames=6)

        st_link, _, res_link = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={"source_path": str(ext_link_src), "mode": "link"},
        )
        self.assertEqual(st_link, 200)
        link_payload = json.loads(res_link)
        link_ds_id = link_payload["dataset_id"]
        link_team_id = link_payload["team_id"]
        uuid.UUID(link_ds_id)
        self.assertEqual(link_payload["dataset_name"], "ext_link_ds")
        link_dest = self.datasets_dir / link_team_id / link_ds_id
        self.assertTrue(link_dest.is_symlink())

        # Verify resolved metadata and video streaming work transparently through symlinked datasets.
        st_resolved, _, body_resolved = self.request(
            "GET", f"/api/datasets/{link_ds_id}/episodes/resolved"
        )
        self.assertEqual(st_resolved, 200)
        resolved = json.loads(body_resolved)
        self.assertEqual(len(resolved["episodes"]), 1)

        st_vid, hdrs_vid, _ = self.request(
            "GET",
            f"/api/datasets/{link_ds_id}/videos/observation.images.top/0/0",
            headers={"Range": "bytes=0-63"},
        )
        self.assertEqual(st_vid, 206)
        self.assertEqual(hdrs_vid["content-length"], "64")

        # Copy mode with explicit dataset_name creates an independent physical copy.
        st_copy, _, res_copy = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={
                "source_path": str(ext_link_src),
                "mode": "copy",
                "dataset_name": "copied_ds",
            },
        )
        self.assertEqual(st_copy, 200)
        copy_payload = json.loads(res_copy)
        copy_ds_id = copy_payload["dataset_id"]
        copy_team_id = copy_payload["team_id"]
        uuid.UUID(copy_ds_id)
        self.assertEqual(copy_payload["dataset_name"], "copied_ds")
        copy_dest = self.datasets_dir / copy_team_id / copy_ds_id
        self.assertTrue(copy_dest.is_dir())
        self.assertFalse(copy_dest.is_symlink())
        self._assert_no_staging_leftovers()

        # Guard against importing a subdirectory already inside ROVON_DATASETS_DIR.
        st_loop, _, _ = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={"source_path": str(copy_dest), "mode": "link"},
        )
        self.assertEqual(st_loop, 400)

        # Missing folder returns 400; duplicate name returns 409.
        st_missing, _, _ = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={"source_path": str(self.external_dir / "does_not_exist"), "mode": "link"},
        )
        self.assertEqual(st_missing, 400)

        st_dup, _, _ = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={"source_path": str(ext_link_src), "mode": "link"},
        )
        self.assertEqual(st_dup, 409)
        shutil.rmtree(copy_dest, ignore_errors=True)

    def test_single_dataset_indexing_and_multipart_guards_and_cancellation(self) -> None:
        src_ds = self.external_dir / "single_src"
        _create_sample_dataset_dir(src_ds, total_frames=4)

        # Unindexed sibling directory on disk proves import uses index_single_dataset
        # rather than running a full scan_datasets() across all folders.
        unscanned_dir = self.datasets_dir / "unscanned_sibling"
        shutil.copytree(src_ds, unscanned_dir)

        zip_file = self.root / "single_import.zip"
        _build_zip_from_dir(src_ds, zip_file, wrap_top_folder="only_imported")
        headers, body = _encode_multipart_upload(zip_file.read_bytes(), "only_imported.zip")
        st_ok, _, body_ok = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={**self.auth_headers, **headers},
                body=body,
            )
        )
        self.assertEqual(st_ok, 200)
        imported_id = json.loads(body_ok)["dataset_id"]
        self._assert_no_staging_leftovers()

        st_list, _, body_list = self.request("GET", "/api/datasets")
        self.assertEqual(st_list, 200)
        listed_items = json.loads(body_list)
        listed_ids = {item["id"] for item in listed_items}
        listed_names = {item["name"] for item in listed_items}
        self.assertIn(imported_id, listed_ids)
        self.assertIn("only_imported", listed_names)
        self.assertNotIn("unscanned_sibling", listed_ids)
        self.assertNotIn("unscanned_sibling", listed_names)

        # Missing multipart 'file' part must return 400 and remove staging dir.
        boundary = f"----RovonNoFile{uuid.uuid4().hex}"
        no_file_body = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="dataset_name"\r\n\r\n'
            "no_file_ds\r\n"
            f"--{boundary}--\r\n"
        ).encode()
        st_nofile, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={
                    **self.auth_headers,
                    "content-type": f"multipart/form-data; boundary={boundary}",
                },
                body=no_file_body,
            )
        )
        self.assertEqual(st_nofile, 400)
        self._assert_no_staging_leftovers()

        # Non-multipart Content-Type must return 400 and remove staging dir.
        st_badct, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={**self.auth_headers, "content-type": "application/octet-stream"},
                body=b"PK\x03\x04",
            )
        )
        self.assertEqual(st_badct, 400)
        self._assert_no_staging_leftovers()

        # Cooperative cancellation during Phase 2 raises ImportCancelledError and cleans staging.
        target_dir, staging_dir = create_import_staging_dir(self.datasets_dir)
        staged_zip = staging_dir / ZIP_UPLOAD_FILENAME
        shutil.copy2(zip_file, staged_zip)
        cancel_event = threading.Event()
        cancel_event.set()
        with self.assertRaises(ImportCancelledError):
            prepare_staged_zip_import(
                zip_path=staged_zip,
                staging_dir=staging_dir,
                target_datasets_dir=target_dir,
                original_filename="cancelled.zip",
                cancel_event=cancel_event,
            )
        self._assert_no_staging_leftovers()

    def test_import_rejects_corrupt_zip_and_invalid_local_path_and_cleans_staging(self) -> None:
        # 1) Corrupt ZIP upload must return 400 and leave no staging directories behind.
        headers, body = _encode_multipart_upload(b"not-a-valid-zip-archive", "corrupt.zip")
        st_corrupt, _, _ = asyncio.run(
            asgi_request(
                "POST",
                "/api/datasets/import",
                headers={**self.auth_headers, **headers},
                body=body,
            )
        )
        self.assertEqual(st_corrupt, 400)
        self._assert_no_staging_leftovers()

        # 2) Non-existent local import path must return 400 cleanly.
        missing_path = self.external_dir / "does_not_exist"
        st_missing, _, _ = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={
                "source_path": str(missing_path),
                "mode": "link",
                "dataset_name": "missing_local",
            },
        )
        self.assertEqual(st_missing, 400)
        self._assert_no_staging_leftovers()

        # 3) Duplicate dataset name on local import returns 409 Conflict.
        src_ds = self.external_dir / "dup_src"
        _create_sample_dataset_dir(src_ds, total_frames=4)
        st_first, _, _ = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={
                "source_path": str(src_ds),
                "mode": "copy",
                "dataset_name": "dup_local_ds",
            },
        )
        self.assertEqual(st_first, 200)
        st_dup, _, _ = self.request(
            "POST",
            "/api/datasets/import-local",
            json_body={
                "source_path": str(src_ds),
                "mode": "copy",
                "dataset_name": "dup_local_ds",
            },
        )
        self.assertEqual(st_dup, 409)
        self._assert_no_staging_leftovers()


if __name__ == "__main__":
    unittest.main()
