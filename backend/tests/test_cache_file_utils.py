"""Unit tests for atomic cache block writing and stale fingerprint pruning."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from rovon_server.cache_file_utils import write_block_atomically


class CacheFileUtilsTests(unittest.TestCase):
    def test_atomic_write_replaces_target_and_prunes_only_matching_block_index(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            block_dir = Path(tmp) / "cache" / "ns"
            block_dir.mkdir(parents=True)
            stale_same_block = block_dir / "block_00001_oldhash.tlb"
            other_block = block_dir / "block_00002_keep.tlb"
            stale_same_block.write_bytes(b"stale")
            other_block.write_bytes(b"keep")

            target = block_dir / "block_00001_newhash.tlb"
            write_block_atomically(block_dir, 1, target, b"fresh-payload", suffix=".tlb")

            self.assertEqual(target.read_bytes(), b"fresh-payload")
            self.assertFalse(stale_same_block.exists())
            self.assertTrue(other_block.exists())
            self.assertEqual(list(block_dir.glob(".tmp_block_*")), [])

    def test_cleans_up_temp_file_when_replace_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            block_dir = Path(tmp) / "cache" / "ns"
            target = block_dir / "block_00000_hash.webp"

            with (
                patch("rovon_server.cache_file_utils.os.replace", side_effect=OSError("disk full")),
                self.assertRaises(OSError),
            ):
                write_block_atomically(block_dir, 0, target, b"bytes", suffix="webp")

            self.assertFalse(target.exists())
            self.assertEqual(list(block_dir.glob(".tmp_block_*")), [])


if __name__ == "__main__":
    unittest.main()
