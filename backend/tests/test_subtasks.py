"""Unit tests for subtask validation, slicing, splitting, and Parquet export."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import pyarrow.parquet as pq

from rovon_server.export_parquet import write_curated_subtasks_parquet
from rovon_server.export_types import ExportEpisode
from rovon_server.subtasks import (
    normalize_subtasks,
    slice_subtasks,
    split_subtasks,
)


class SubtasksUnitTests(unittest.TestCase):
    def test_normalize_empty_allowed(self) -> None:
        self.assertEqual(normalize_subtasks([], 100), [])
        self.assertEqual(normalize_subtasks(None, 0), [])

    def test_normalize_valid_contiguous(self) -> None:
        result = normalize_subtasks(
            [
                {"id": "a", "start_frame": 0, "end_frame": 40, "label": " reach "},
                {"id": "b", "start_frame": 40, "end_frame": 100, "label": "grasp"},
            ],
            100,
        )
        self.assertEqual(
            result,
            [
                {"id": "a", "start_frame": 0, "end_frame": 40, "label": "reach"},
                {"id": "b", "start_frame": 40, "end_frame": 100, "label": "grasp"},
            ],
        )

    def test_normalize_rejects_gap_and_overlap_and_uncovered(self) -> None:
        with self.assertRaises(ValueError):
            normalize_subtasks(
                [
                    {"id": "a", "start_frame": 0, "end_frame": 30, "label": ""},
                    {"id": "b", "start_frame": 40, "end_frame": 100, "label": ""},
                ],
                100,
            )
        with self.assertRaises(ValueError):
            normalize_subtasks(
                [
                    {"id": "a", "start_frame": 0, "end_frame": 50, "label": ""},
                    {"id": "b", "start_frame": 40, "end_frame": 100, "label": ""},
                ],
                100,
            )
        with self.assertRaises(ValueError):
            normalize_subtasks(
                [{"id": "a", "start_frame": 0, "end_frame": 80, "label": ""}],
                100,
            )

    def test_normalize_rejects_duplicate_ids_and_long_labels(self) -> None:
        with self.assertRaises(ValueError):
            normalize_subtasks(
                [
                    {"id": "dup", "start_frame": 0, "end_frame": 50, "label": ""},
                    {"id": "dup", "start_frame": 50, "end_frame": 100, "label": ""},
                ],
                100,
            )
        with self.assertRaises(ValueError):
            normalize_subtasks(
                [{"id": "a", "start_frame": 0, "end_frame": 10, "label": "x" * 257}],
                10,
            )

    def test_slice_subtasks_shifts_to_zero_and_discards_outside(self) -> None:
        source = [
            {"id": "a", "start_frame": 0, "end_frame": 20, "label": "intro"},
            {"id": "b", "start_frame": 20, "end_frame": 60, "label": "pick"},
            {"id": "c", "start_frame": 60, "end_frame": 100, "label": "place"},
        ]
        sliced = slice_subtasks(source, 30, 75)
        self.assertEqual(
            sliced,
            [
                {"id": "b", "start_frame": 0, "end_frame": 30, "label": "pick"},
                {"id": "c", "start_frame": 30, "end_frame": 45, "label": "place"},
            ],
        )

    def test_split_subtasks_assigns_fresh_id_for_cut_segment(self) -> None:
        source = [
            {"id": "seg-1", "start_frame": 0, "end_frame": 60, "label": "reach"},
            {"id": "seg-2", "start_frame": 60, "end_frame": 100, "label": "place"},
        ]
        first, second = split_subtasks(source, 40, 100)
        self.assertEqual(first, [{"id": "seg-1", "start_frame": 0, "end_frame": 40, "label": "reach"}])
        self.assertEqual(len(second), 2)
        self.assertEqual(second[0]["start_frame"], 0)
        self.assertEqual(second[0]["end_frame"], 20)
        self.assertEqual(second[0]["label"], "reach")
        self.assertNotEqual(second[0]["id"], "seg-1")
        self.assertEqual(second[1], {"id": "seg-2", "start_frame": 20, "end_frame": 60, "label": "place"})

    def test_write_curated_subtasks_parquet(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            count_empty = write_curated_subtasks_parquet(
                root,
                [ExportEpisode(task_text="t", clips=[], subtasks=())],
            )
            self.assertEqual(count_empty, 0)
            self.assertFalse((root / "meta" / "subtasks.parquet").exists())

            count = write_curated_subtasks_parquet(
                root,
                [
                    ExportEpisode(
                        task_text="t1",
                        clips=[],
                        subtasks=(
                            {"id": "a", "start_frame": 0, "end_frame": 30, "label": "reach"},
                            {"id": "b", "start_frame": 30, "end_frame": 60, "label": "grasp"},
                        ),
                    ),
                    ExportEpisode(task_text="t2", clips=[], subtasks=()),
                ],
            )
            self.assertEqual(count, 2)
            tbl = pq.read_table(root / "meta" / "subtasks.parquet")
            self.assertEqual(
                tbl.to_pylist(),
                [
                    {
                        "episode_index": 0,
                        "subtask_index": 0,
                        "start_frame": 0,
                        "end_frame": 30,
                        "label": "reach",
                    },
                    {
                        "episode_index": 0,
                        "subtask_index": 1,
                        "start_frame": 30,
                        "end_frame": 60,
                        "label": "grasp",
                    },
                ],
            )


if __name__ == "__main__":
    unittest.main()
