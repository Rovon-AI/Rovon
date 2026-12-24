"""Unit and PostgreSQL integration tests for StorageBackend abstraction and storage_bytes."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from rovon_server.authorization import authorize_dataset_access
from rovon_server.database import Dataset, User
from rovon_server.scanner import index_single_dataset
from rovon_server.storage import (
    DatasetStorageSnapshot,
    TeamStorageSnapshot,
    compute_storage_summary,
)
from rovon_server.storage_backend import (
    STORAGE_BACKEND_ENV,
    StorageConfigurationError,
    StorageKeyError,
    get_storage_backend,
    join_storage_key,
    normalize_dataset_root_key,
    normalize_prefix,
    normalize_relative_key,
    validate_deletable_prefix,
)
from rovon_server.storage_local import LocalStorageBackend
from rovon_server.team_datasets import delete_dataset, move_dataset_to_team
from rovon_server.teams import create_team

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase


def _write_minimal_dataset(ds_dir: Path, extra_bytes: bytes = b"") -> None:
    """Create a minimal LeRobot v3.0 dataset directory sufficient for indexer tests."""
    meta_dir = ds_dir / "meta"
    meta_dir.mkdir(parents=True, exist_ok=True)
    info = {
        "codebase_version": "v3.0",
        "robot_type": "so100",
        "fps": 30,
        "total_episodes": 0,
        "total_frames": 0,
        "total_tasks": 0,
        "chunks_size": 1000,
        "data_path": "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
        "video_path": "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
        "features": {},
    }
    (meta_dir / "info.json").write_text(json.dumps(info), encoding="utf-8")
    if extra_bytes:
        (ds_dir / "payload.bin").write_bytes(extra_bytes)


class StorageKeyHelpersTests(unittest.TestCase):
    """Pure unit tests for relative key normalization and deletion safety guards."""

    def test_normalize_prefix_and_relative_key(self) -> None:
        self.assertEqual(normalize_prefix(None), "")
        self.assertEqual(normalize_prefix(""), "")
        self.assertEqual(normalize_prefix("///"), "")
        self.assertEqual(normalize_prefix(" /rovon//prod/ "), "rovon/prod")

        self.assertEqual(normalize_relative_key("/team-a//ds-1/meta/info.json/"), "team-a/ds-1/meta/info.json")
        self.assertEqual(join_storage_key("/rovon/", "team-a/ds-1", "/meta/info.json"), "rovon/team-a/ds-1/meta/info.json")

        for bad in ("", "///", "../secret", "a/../b", "a/./b", "a\\b", "bad\x00key"):
            with self.assertRaises(StorageKeyError, msg=f"Should reject {bad!r}"):
                normalize_relative_key(bad)

        for bad_prefix in ("../escape", "ok/../escape", "a\\b", "bad\x00"):
            with self.assertRaises(StorageKeyError, msg=f"Should reject prefix {bad_prefix!r}"):
                normalize_prefix(bad_prefix)

    def test_normalize_dataset_root_key_handles_relative_and_legacy_absolute(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_key_norm_") as tmp:
            datasets_dir = Path(tmp) / "datasets"
            datasets_dir.mkdir()
            self.assertEqual(
                normalize_dataset_root_key("team-1/ds-1", datasets_dir=datasets_dir),
                "team-1/ds-1",
            )
            self.assertEqual(
                normalize_dataset_root_key("team-1//ds-1/", datasets_dir=datasets_dir),
                "team-1/ds-1",
            )
            abs_inside = str(datasets_dir / "team-1" / "ds-1")
            self.assertEqual(
                normalize_dataset_root_key(abs_inside, datasets_dir=datasets_dir),
                "team-1/ds-1",
            )
            abs_outside = "/old/moved/repo/data/datasets/legacy-ds"
            self.assertEqual(
                normalize_dataset_root_key(abs_outside, datasets_dir=datasets_dir),
                "legacy-ds",
            )

    def test_validate_deletable_prefix_rejects_empty_root_and_prefix_itself(self) -> None:
        self.assertEqual(validate_deletable_prefix("/team-1/ds-1/"), "team-1/ds-1")
        self.assertEqual(
            validate_deletable_prefix("rovon/team-1/ds-1", root_prefix="rovon"),
            "rovon/team-1/ds-1",
        )
        for bad in ("", "   ", "/", "///"):
            with self.assertRaises(StorageKeyError):
                validate_deletable_prefix(bad)
        with self.assertRaises(StorageKeyError):
            validate_deletable_prefix("rovon/prod", root_prefix="/rovon/prod/")

    def test_get_storage_backend_factory_validation(self) -> None:
        with patch.dict(os.environ, {STORAGE_BACKEND_ENV: ""}, clear=False):
            self.assertEqual(get_storage_backend().backend_name, "local")
        with patch.dict(os.environ, {STORAGE_BACKEND_ENV: "local"}, clear=False):
            self.assertEqual(get_storage_backend().backend_name, "local")
        with patch.dict(os.environ, {STORAGE_BACKEND_ENV: "s3"}, clear=False):
            with self.assertRaises(StorageConfigurationError):
                get_storage_backend()
        with patch.dict(os.environ, {STORAGE_BACKEND_ENV: "unknown_backend"}, clear=False):
            with self.assertRaises(StorageConfigurationError):
                get_storage_backend()


class LocalStorageBackendContractTests(unittest.TestCase):
    """Contract tests for LocalStorageBackend including symlink safety and atomic I/O."""

    def test_crud_list_upload_materialize_and_media_target(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_local_be_") as tmp:
            root = Path(tmp)
            datasets_dir = root / "datasets"
            staging_dir = root / "staging" / "src_ds"
            datasets_dir.mkdir()
            staging_dir.mkdir(parents=True)

            backend = LocalStorageBackend(datasets_dir=datasets_dir)
            self.assertTrue(backend.supports_local_scan)
            self.assertTrue(backend.supports_local_link)

            # write_bytes / read_bytes / exists / stat / delete_object
            backend.write_bytes("team-1/ds-a/meta/info.json", b'{"ok":true}')
            self.assertTrue(backend.exists("team-1/ds-a/meta/info.json"))
            self.assertEqual(backend.read_bytes("team-1/ds-a/meta/info.json"), b'{"ok":true}')
            stat = backend.stat("team-1/ds-a/meta/info.json")
            self.assertIsNotNone(stat)
            assert stat is not None
            self.assertEqual(stat.size, len(b'{"ok":true}'))

            # upload_file
            src_file = root / "clip.mp4"
            src_file.write_bytes(b"mp4data")
            uploaded_size = backend.upload_file(src_file, "team-1/ds-a/videos/cam.mp4")
            self.assertEqual(uploaded_size, len(b"mp4data"))

            # upload_directory
            (staging_dir / "meta").mkdir()
            (staging_dir / "meta" / "info.json").write_bytes(b"{}")
            (staging_dir / "data.bin").write_bytes(b"0123456789")
            total_bytes = backend.upload_directory(staging_dir, "team-1/ds-b")
            self.assertEqual(total_bytes, 12)
            self.assertEqual(
                backend.list_keys("team-1/ds-b"),
                ["team-1/ds-b/data.bin", "team-1/ds-b/meta/info.json"],
            )

            # materialize_local_path & resolve_media_target
            with backend.materialize_local_path("team-1/ds-a/videos/cam.mp4", use_cache=False) as local_path:
                self.assertEqual(local_path.read_bytes(), b"mp4data")
            media_target = backend.resolve_media_target("team-1/ds-a/videos/cam.mp4")
            self.assertEqual(media_target.mode, "local")
            self.assertIsNotNone(media_target.local_path)

            # delete_object & delete_prefix guard
            self.assertTrue(backend.delete_object("team-1/ds-a/meta/info.json"))
            self.assertFalse(backend.delete_object("team-1/ds-a/meta/info.json"))
            with self.assertRaises(StorageKeyError):
                backend.delete_prefix("")
            with self.assertRaises(StorageKeyError):
                backend.delete_prefix("/")
            self.assertTrue(backend.delete_prefix("team-1/ds-b"))
            self.assertFalse(backend.exists("team-1/ds-b"))

    def test_delete_prefix_unlinks_symlink_without_deleting_external_target(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_local_link_") as tmp:
            root = Path(tmp)
            datasets_dir = root / "datasets"
            external_dir = root / "external_dataset"
            datasets_dir.mkdir()
            external_dir.mkdir()
            (external_dir / "important.bin").write_bytes(b"keep-me")

            team_dir = datasets_dir / "team-1"
            team_dir.mkdir()
            link_path = team_dir / "linked-ds"
            os.symlink(external_dir, link_path, target_is_directory=True)

            backend = LocalStorageBackend(datasets_dir=datasets_dir)
            self.assertEqual(backend.read_bytes("team-1/linked-ds/important.bin"), b"keep-me")
            self.assertTrue(backend.delete_prefix("team-1/linked-ds"))
            self.assertFalse(link_path.is_symlink())
            self.assertTrue((external_dir / "important.bin").is_file())
            self.assertEqual((external_dir / "important.bin").read_bytes(), b"keep-me")


class StorageBackendIntegrationTests(PostgreSQLTransactionTestCase):
    """PostgreSQL SAVEPOINT tests for storage_bytes tracking, NULL safety, and team move."""

    def _create_user_and_team(self, username: str, team_name: str):
        self.authenticate_test_user(username=username)
        user = self.db.get(User, uuid.UUID(self.authenticated_user_id))
        assert user is not None
        team_resp = create_team(self.db, user, team_name)
        return user, uuid.UUID(team_resp.id)

    def test_storage_bytes_populated_for_managed_null_for_link_and_updated_on_rescan(self) -> None:
        user, team_id = self._create_user_and_team("StorageBeUser1", "Storage Team")

        with tempfile.TemporaryDirectory(prefix="rovon_storage_bytes_") as tmp:
            base = Path(tmp)
            datasets_dir = base / "datasets"
            external_dir = base / "external_src"
            team_dir = datasets_dir / str(team_id)
            team_dir.mkdir(parents=True)

            managed_dir = team_dir / "managed-ds"
            _write_minimal_dataset(managed_dir, extra_bytes=b"x" * 100)
            initial_size = sum(
                p.stat().st_size for p in managed_dir.rglob("*") if p.is_file()
            )

            _write_minimal_dataset(external_dir, extra_bytes=b"y" * 200)
            link_dir = team_dir / "linked-ds"
            os.symlink(external_dir, link_dir, target_is_directory=True)

            index_single_dataset(
                managed_dir,
                datasets_dir=datasets_dir,
                session=self.db,
                preloaded_episode_rows=[],
                team_id=team_id,
                created_by=user.id,
                dataset_id="managed-ds",
                dataset_name="managed-ds",
            )
            index_single_dataset(
                link_dir,
                datasets_dir=datasets_dir,
                session=self.db,
                preloaded_episode_rows=[],
                team_id=team_id,
                created_by=user.id,
                dataset_id="linked-ds",
                dataset_name="linked-ds",
            )

            managed_row = self.db.get(Dataset, "managed-ds")
            linked_row = self.db.get(Dataset, "linked-ds")
            assert managed_row is not None and linked_row is not None
            self.assertEqual(managed_row.storage_bytes, initial_size)
            self.assertIsNone(linked_row.storage_bytes)

            # Updating files and re-indexing refreshes storage_bytes.
            (managed_dir / "payload_extra.bin").write_bytes(b"z" * 50)
            index_single_dataset(
                managed_dir,
                datasets_dir=datasets_dir,
                session=self.db,
                preloaded_episode_rows=[],
                team_id=team_id,
                created_by=user.id,
                dataset_id="managed-ds",
                dataset_name="managed-ds",
            )
            self.db.refresh(managed_row)
            self.assertEqual(managed_row.storage_bytes, initial_size + 50)

    def test_storage_summary_reports_backend_and_keeps_null_distinct_from_zero(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_summary_null_") as tmp:
            root = Path(tmp)
            datasets_dir = root / "datasets"
            cache_dir = root / "cache"
            datasets_dir.mkdir()
            cache_dir.mkdir()
            team_id = uuid.uuid4()

            snapshots = [
                TeamStorageSnapshot(
                    team_id=team_id,
                    team_name="Alpha",
                    is_personal=False,
                    my_role="owner",
                    can_clear_cache=True,
                    datasets=(
                        DatasetStorageSnapshot(
                            dataset_id="ds-known",
                            team_id=team_id,
                            root_path=f"{team_id}/ds-known",
                            camera_keys=(),
                            storage_bytes=1234,
                        ),
                        DatasetStorageSnapshot(
                            dataset_id="ds-unmeasured",
                            team_id=team_id,
                            root_path=f"{team_id}/ds-unmeasured",
                            camera_keys=(),
                            storage_bytes=None,
                        ),
                    ),
                )
            ]

            local_summary = compute_storage_summary(
                snapshots,
                datasets_dir=datasets_dir,
                cache_dir=cache_dir,
            )
            self.assertEqual(local_summary.storage_backend, "local")

            class _FakeS3Backend:
                backend_name = "s3"

            with patch(
                "rovon_server.storage.get_storage_backend",
                return_value=_FakeS3Backend(),
            ):
                s3_summary = compute_storage_summary(
                    snapshots,
                    datasets_dir=datasets_dir,
                    cache_dir=cache_dir,
                )
            self.assertEqual(s3_summary.storage_backend, "s3")
            self.assertEqual(s3_summary.managed_dataset_count, 2)
            self.assertEqual(s3_summary.unmeasured_dataset_count, 1)
            self.assertEqual(s3_summary.managed_dataset_bytes, 1234)
            self.assertEqual(s3_summary.teams[0].unmeasured_dataset_count, 1)

    def test_move_dataset_keeps_root_path_on_non_local_and_delete_uses_dataset_root_path(self) -> None:
        user, team_a_id = self._create_user_and_team("MoveNonLocalUser", "Team A")
        team_b_id = uuid.UUID(create_team(self.db, user, "Team B").id)

        with tempfile.TemporaryDirectory(prefix="rovon_move_be_") as tmp:
            datasets_dir = Path(tmp) / "datasets"
            ds_dir = datasets_dir / str(team_a_id) / "ds-move"
            _write_minimal_dataset(ds_dir, extra_bytes=b"abc")

            index_single_dataset(
                ds_dir,
                datasets_dir=datasets_dir,
                session=self.db,
                preloaded_episode_rows=[],
                team_id=team_a_id,
                created_by=user.id,
                dataset_id="ds-move",
                dataset_name="ds-move",
            )
            original_root = f"{team_a_id}/ds-move"

            deleted_prefixes: list[str] = []

            class _FakeS3Backend:
                backend_name = "s3"

                def normalize_dataset_root_key(self, stored_root_path: str) -> str:
                    return normalize_dataset_root_key(stored_root_path, datasets_dir=datasets_dir)

                def delete_prefix(self, prefix: str) -> bool:
                    deleted_prefixes.append(prefix)
                    return True

            with (
                patch.dict(os.environ, {"ROVON_DATASETS_DIR": str(datasets_dir)}, clear=False),
                patch("rovon_server.team_datasets.get_storage_backend", return_value=_FakeS3Backend()),
            ):
                auth_ctx = authorize_dataset_access(self.db, user, "ds-move", "can_manage_team")
                move_dataset_to_team(self.db, auth_ctx, str(team_b_id))

                moved = self.db.get(Dataset, "ds-move")
                assert moved is not None
                self.assertEqual(moved.team_id, team_b_id)
                # Non-local mode must keep root_path untouched instead of relocating prefix.
                self.assertEqual(moved.root_path, original_root)

                auth_ctx_b = authorize_dataset_access(self.db, user, "ds-move", "can_delete_dataset")
                delete_dataset(self.db, auth_ctx_b, delete_files=True)

            self.assertEqual(deleted_prefixes, [original_root])
            self.assertIsNone(self.db.get(Dataset, "ds-move"))
