"""Opt-in live integration tests against real public Hugging Face HDF5 & LeRobot datasets.

Run with ``ROVON_LIVE_HF_HDF5_TESTS=1`` (optional ``HF_TOKEN`` for higher rate limits).
Skipped automatically in normal PR CI to prevent network flakiness; executed weekly in
``.github/workflows/weekly-hdf5-s3-interop.yml``.
"""

from __future__ import annotations

import os
import shutil
import tempfile
import unittest
import uuid
import zipfile
from pathlib import Path

import h5py
from huggingface_hub import hf_hub_download, snapshot_download

from rovon_server.hdf5_exporter import Hdf5ExportOptions, export_dataset_hdf5_zip
from rovon_server.hdf5_importer import Hdf5ImportOptions, convert_hdf5_to_v3
from rovon_server.importer import import_local_dataset
from rovon_server.scanner import index_single_dataset
from rovon_server.storage_backend import reset_storage_backend_cache

try:
    from .pg_test_base import PostgreSQLTransactionTestCase
except ImportError:
    from pg_test_base import PostgreSQLTransactionTestCase

LIVE_HF_ENABLED = os.getenv("ROVON_LIVE_HF_HDF5_TESTS") == "1"


@unittest.skipUnless(LIVE_HF_ENABLED, "Set ROVON_LIVE_HF_HDF5_TESTS=1 to run live Hugging Face HDF5 tests.")
class LiveHuggingFaceHdf5InteropTests(PostgreSQLTransactionTestCase):
    """Bidirectional tests using real public HF datasets (RoboTwin HDF5 |S<N> & lerobot/pusht)."""

    def setUp(self) -> None:
        super().setUp()
        self.tmp = Path(tempfile.mkdtemp(prefix="rovon_live_hf_h5_"))
        self.datasets_dir = self.tmp / "datasets"
        self.datasets_dir.mkdir(parents=True, exist_ok=True)
        os.environ["ROVON_STORAGE_BACKEND"] = "local"
        os.environ["ROVON_DATASETS_DIR"] = str(self.datasets_dir)
        os.environ["ROVON_LOCAL_IMPORT_ALLOWED_ROOTS"] = str(self.tmp)
        reset_storage_backend_cache()
        self.addCleanup(lambda: shutil.rmtree(self.tmp, ignore_errors=True))
        self.addCleanup(reset_storage_backend_cache)

    def test_robotwin_byte_string_hdf5_round_trip(self) -> None:
        self.authenticate_test_user()
        dl_dir = self.tmp / "hf_robotwin"
        ep_path = Path(
            hf_hub_download(
                repo_id="juyil/robotwin_aloha_clean_hdf5",
                filename="click_bell-demo_clean-50/episode_28/episode_28.hdf5",
                repo_type="dataset",
                local_dir=str(dl_dir),
            )
        )
        ds_id = str(uuid.uuid4())
        ds_dest = self.datasets_dir / ds_id
        info, ep_rows, subs = convert_hdf5_to_v3([ep_path], ds_dest, Hdf5ImportOptions(fps=30.0))
        self.assertEqual(info["total_episodes"], 1)
        self.assertGreater(info["total_frames"], 0)
        index_single_dataset(
            dataset_root=ds_dest,
            datasets_dir=self.datasets_dir,
            session=self.db,
            preloaded_info=info,
            preloaded_episode_rows=ep_rows,
            preloaded_subtasks_by_episode=subs,
            dataset_id=ds_id,
            dataset_name="live_robotwin",
        )
        self.db.flush()

        tmp_zip_dir, zip_path, _ = export_dataset_hdf5_zip(
            ds_id,
            options=Hdf5ExportOptions(compression="jpeg", jpeg_quality=90),
            session=self.db,
        )
        self.addCleanup(lambda: shutil.rmtree(tmp_zip_dir, ignore_errors=True))
        extract_dir = self.tmp / "rt_extract"
        with zipfile.ZipFile(zip_path, "r") as zf:
            self.assertIsNone(zf.testzip())
            zf.extractall(extract_dir)
        ep0_out = next(extract_dir.rglob("episode_0.hdf5"))
        with h5py.File(ep0_out, "r") as hf:
            self.assertTrue(bool(hf.attrs["compress"]))
            self.assertIn("compress_len", hf)

    def test_lerobot_pusht_to_hdf5_and_reimport(self) -> None:
        self.authenticate_test_user()
        pusht_dir = self.tmp / "hf_pusht"
        snapshot_download(repo_id="lerobot/pusht", repo_type="dataset", local_dir=str(pusht_dir))
        imp = import_local_dataset(
            source_path=str(pusht_dir),
            mode="copy",
            dataset_name="live_pusht",
            datasets_dir=self.datasets_dir,
            session=self.db,
        )
        self.assertGreater(imp.episodes_indexed, 0)
        # Export a small single-episode slice via DB deletion flag inside rolled-back tx
        from sqlalchemy import select

        from rovon_server.database import CuratedEpisode

        rows = list(
            self.db.scalars(
                select(CuratedEpisode)
                .where(CuratedEpisode.dataset_id == imp.dataset_id)
                .order_by(CuratedEpisode.sort_key.asc())
            ).all()
        )
        for row in rows[2:]:
            row.is_deleted = True
        self.db.flush()

        tmp_zip_dir, zip_path, _ = export_dataset_hdf5_zip(
            imp.dataset_id,
            options=Hdf5ExportOptions(compression="jpeg", jpeg_quality=90),
            session=self.db,
        )
        self.addCleanup(lambda: shutil.rmtree(tmp_zip_dir, ignore_errors=True))
        ext = self.tmp / "pusht_h5_ext"
        with zipfile.ZipFile(zip_path, "r") as zf:
            self.assertIsNone(zf.testzip())
            zf.extractall(ext)
        h5_files = sorted(ext.rglob("episode_*.hdf5"))
        self.assertEqual(len(h5_files), 2)
        info_rt, _, _ = convert_hdf5_to_v3(h5_files, self.tmp / "pusht_rt_v3", Hdf5ImportOptions(fps=10.0))
        self.assertEqual(info_rt["total_episodes"], 2)
