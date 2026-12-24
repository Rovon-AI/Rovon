"""Unit tests for LocalObjectCache pinning, LRU eviction, bypass, and ETag invalidation."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from rovon_server.storage_object_cache import (
    LocalObjectCache,
    is_mutable_metadata_key,
    object_cache_filename,
)


class LocalObjectCacheTests(unittest.TestCase):
    """Verify extension preservation, pin safety, temp-file fallbacks, and ETag checks."""

    def test_preserves_extension_and_classifies_mutable_metadata(self) -> None:
        mp4_name = object_cache_filename("team-1/ds-1/videos/cam/file-000.mp4")
        parquet_name = object_cache_filename("team-1/ds-1/data/chunk-000/file-000.parquet")
        weird_name = object_cache_filename("team-1/ds-1/data/file.bad-ext!")

        self.assertTrue(mp4_name.endswith(".mp4"))
        self.assertTrue(parquet_name.endswith(".parquet"))
        self.assertNotIn("!", weird_name)

        self.assertTrue(is_mutable_metadata_key("team-1/ds-1/meta/info.json"))
        self.assertTrue(is_mutable_metadata_key("meta/tasks.parquet"))
        self.assertFalse(is_mutable_metadata_key("team-1/ds-1/videos/cam.mp4"))
        self.assertFalse(is_mutable_metadata_key("team-1/ds-1/data/file-000.parquet"))

    def test_lru_eviction_skips_pinned_entries(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_obj_cache_pin_") as tmp:
            cache = LocalObjectCache(max_bytes=12, cache_dir=Path(tmp))
            downloads: dict[str, int] = {}

            def _dl(key: str, data: bytes):
                def _inner(dest: Path) -> int:
                    downloads[key] = downloads.get(key, 0) + 1
                    dest.write_bytes(data)
                    return len(data)
                return _inner

            # Materialize key A (6 bytes) and hold it pinned.
            with cache.materialize("ds/a.mp4", download_fn=_dl("a", b"a" * 6)) as path_a:
                self.assertTrue(path_a.name.endswith(".mp4"))
                # Make A artificially older so eviction would normally target A first.
                os.utime(path_a, (1000, 1000))

                # Materialize B (6 bytes) -> total 12 bytes (fits).
                with cache.materialize("ds/b.mp4", download_fn=_dl("b", b"b" * 6)) as path_b:
                    os.utime(path_b, (2000, 2000))

                # Materialize C (6 bytes) -> total 18 bytes > 12. A is pinned so B must be evicted!
                with cache.materialize("ds/c.mp4", download_fn=_dl("c", b"c" * 6)) as path_c:
                    self.assertTrue(path_c.is_file())
                    self.assertTrue(path_a.is_file())
                    self.assertFalse(path_b.is_file())

            # clear() leaves nothing unpinned after context exits.
            deleted_bytes, deleted_files = cache.clear()
            self.assertEqual(deleted_files, 2)
            self.assertEqual(deleted_bytes, 12)

    def test_oversized_zero_limit_and_bypass_use_ephemeral_temp_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_obj_cache_tmp_") as tmp:
            root = Path(tmp)
            cache = LocalObjectCache(max_bytes=5, cache_dir=root)

            def _write_big(dest: Path) -> int:
                data = b"0123456789"
                dest.write_bytes(data)
                return len(data)

            # Single file exceeds max_bytes -> temp file deleted after context exit.
            with cache.materialize("ds/big.mp4", download_fn=_write_big) as big_path:
                self.assertTrue(big_path.is_file())
                self.assertTrue(big_path.name.endswith(".mp4"))
            self.assertFalse(big_path.exists())

            # use_cache=False bypasses LRU cache.
            def _write_small(dest: Path) -> int:
                dest.write_bytes(b"ok")
                return 2

            with cache.materialize("ds/small.parquet", download_fn=_write_small, use_cache=False) as bypass_path:
                self.assertTrue(bypass_path.is_file())
                self.assertTrue(bypass_path.name.endswith(".parquet"))
            self.assertFalse(bypass_path.exists())

            # max_bytes == 0 always uses ephemeral temp files.
            zero_cache = LocalObjectCache(max_bytes=0, cache_dir=root)
            with zero_cache.materialize("ds/zero.bin", download_fn=_write_small) as zero_path:
                self.assertTrue(zero_path.is_file())
            self.assertFalse(zero_path.exists())

    def test_mutable_metadata_refreshes_when_etag_changes(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_obj_cache_etag_") as tmp:
            cache = LocalObjectCache(max_bytes=1024, cache_dir=Path(tmp))
            state = {"etag": '"v1"', "body": b'{"v":1}', "downloads": 0}

            def _stat() -> tuple[int | None, str | None]:
                return len(state["body"]), str(state["etag"])

            def _dl(dest: Path) -> int:
                state["downloads"] = int(state["downloads"]) + 1
                data = bytes(state["body"])
                dest.write_bytes(data)
                return len(data)

            with cache.materialize("ds/meta/info.json", download_fn=_dl, stat_fn=_stat) as p1:
                self.assertEqual(p1.read_bytes(), b'{"v":1}')
            self.assertEqual(state["downloads"], 1)

            # Same ETag -> cache hit.
            with cache.materialize("ds/meta/info.json", download_fn=_dl, stat_fn=_stat) as p2:
                self.assertEqual(p2.read_bytes(), b'{"v":1}')
            self.assertEqual(state["downloads"], 1)

            # Changed ETag -> re-download fresh copy.
            state["etag"] = '"v2"'
            state["body"] = b'{"v":2}'
            with cache.materialize("ds/meta/info.json", download_fn=_dl, stat_fn=_stat) as p3:
                self.assertEqual(p3.read_bytes(), b'{"v":2}')
            self.assertEqual(state["downloads"], 2)

    def test_clear_skips_pinned_files(self) -> None:
        with tempfile.TemporaryDirectory(prefix="rovon_obj_cache_clr_") as tmp:
            cache = LocalObjectCache(max_bytes=1024, cache_dir=Path(tmp))

            def _dl(data: bytes):
                def _inner(dest: Path) -> int:
                    dest.write_bytes(data)
                    return len(data)
                return _inner

            with cache.materialize("ds/keep.mp4", download_fn=_dl(b"1234")) as keep_path:
                with cache.materialize("ds/drop.mp4", download_fn=_dl(b"567890")) as drop_path:
                    pass
                deleted_bytes, deleted_files = cache.clear()
                self.assertEqual(deleted_files, 1)
                self.assertEqual(deleted_bytes, 6)
                self.assertTrue(keep_path.is_file())
                self.assertFalse(drop_path.exists())
