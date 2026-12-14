# Dataset Ingestion, Scanning, Storage/Cache & Export

**Status**: Implemented  
**Key Modules**:
- Ingestion & Scanning: [`scanner.py`](../../backend/src/rovon_server/scanner.py), [`importer.py`](../../backend/src/rovon_server/importer.py), [`upload_stream.py`](../../backend/src/rovon_server/upload_stream.py)
- Storage & Caches: [`storage.py`](../../backend/src/rovon_server/storage.py), [`storage_router.py`](../../backend/src/rovon_server/storage_router.py), [`video_sprites.py`](../../backend/src/rovon_server/video_sprites.py), [`telemetry_blocks.py`](../../backend/src/rovon_server/telemetry_blocks.py), [`video_frame.py`](../../backend/src/rovon_server/video_frame.py)
- Export: [`exporter.py`](../../backend/src/rovon_server/exporter.py), [`export_jobs.py`](../../backend/src/rovon_server/export_jobs.py), [`video_export.py`](../../backend/src/rovon_server/video_export.py)

---

## 1. Per-Team Storage Isolation & Path Boundary Validation

- **Dataset Layout**: Imported datasets are stored under `ROVON_DATASETS_DIR/<team_id>/<dataset_id>/` (default `data/datasets/<team_id>/<dataset_id>/`). `datasets.root_path` stores the relative `<team_id>/<dataset_id>` path so different teams can use identical dataset names without collisions or cross-team leaks.
- **Symlink & Traversal Guards**:
  - `resolve_dataset_root()` in `database.py` verifies paths lexically via `os.path.normpath` and `is_relative_to(base_dir)` to block directory traversal outside `ROVON_DATASETS_DIR`.
  - Local link imports (`POST /api/datasets/import-local`, `mode="link"`) verify that both the symlink entry and its parent `<team_id>` directory reside inside `base_dir` before resolving the target.
  - ZIP imports (`POST /api/datasets/import`) stream through `upload_stream.py` and `importer.py`, rejecting Zip Slip entries, unsafe symlinks, and oversized uploads while cleaning up staging directories in `try ... finally` blocks.

---

## 2. LeRobot v3.0+ Scanning (`scanner.py`)

- Runs on server startup (`lifespan`) and via `POST /api/scan`.
- Reads `meta/info.json`, `meta/episodes/*.parquet`, `meta/tasks.parquet`, `data/`, and `videos/` directly to upsert `datasets` and Layer-1 `episodes`.
- Initializes Layer-2 `curated_episodes` only for newly discovered episodes; existing edits and `edit_operations` are preserved.

---

## 3. Lazy-Generated Preview Cache (`ROVON_CACHE_DIR`)

To sustain 60fps scrubbing and instant switching at 10,000–100,000 episodes, two block-based caches are lazily generated under `ROVON_CACHE_DIR` (default `data/.rovon_cache`):

| Cache Type | Module / Endpoint | Format & Specification |
| :--- | :--- | :--- |
| **Camera Sprite Sheets** | `video_sprites.py`<br>`GET /api/datasets/{dataset_id}/sprites/{camera_key}/{block_index}` | 1 block = `100` episodes (`10×10` grid, `240×135` tile size, WebP quality `75`, `SPRITE_FORMAT_VERSION = "v2"`). Concurrent builds for the same block are serialized via `_inflight_block_locks`. |
| **Telemetry Blocks (`TLB1`)** | `telemetry_blocks.py`<br>`GET /api/datasets/{dataset_id}/telemetry/blocks/{block_index}` | 1 block = `100` Layer-1 source episodes, `64` samples per slot for `observation.state` / `action`, packed with a 32-byte `TLB1` header. |

- **Storage Management (`storage.py`, `storage_router.py`)**:
  - `GET /api/storage/summary` computes per-team dataset and cache disk usage (`Cache-Control: private, no-store`).
  - `POST /api/storage/cache/clear` deletes preview caches for teams where the caller holds `can_edit`.

---

## 4. Frame-Exact ZIP Export (`exporter.py`, `export_jobs.py`, `video_export.py`)

- **Scope**: Iterates active (`is_deleted = FALSE`) `curated_episodes` ordered by `sort_key` and reconstructs Parquet rows and MP4 frames from each episode's `[start_frame, end_frame]` clips.
- **Re-Indexing**: Recomputes `episode_index`, `frame_index`, `timestamp`, `meta/tasks.parquet`, `meta/episodes/*`, and `meta/info.json` into a clean LeRobot v3.0+ archive.
- **Video Re-Encoding**: `video_export.py` combines keyframe seeking, PTS-exact frame selection, and per-camera parallel encoding to eliminate frame drift.
- **Async Jobs**: `POST /api/datasets/{dataset_id}/export/jobs` (`202 Accepted`) builds exports in the background with status polling and `/download` retrieval (synchronous `GET /api/datasets/{dataset_id}/export` is also available).
