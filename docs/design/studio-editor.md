# 3-Pane Curation Studio Editor

**Status**: Implemented  
**Key Modules**:
- Frontend UI: [`CurationStudio.tsx`](../../frontend/src/components/CurationStudio.tsx), [`HeaderBar.tsx`](../../frontend/src/components/HeaderBar.tsx), [`EpisodeSidebar.tsx`](../../frontend/src/components/EpisodeSidebar.tsx), [`CameraGrid.tsx`](../../frontend/src/components/CameraGrid.tsx), [`TelemetryGraph.tsx`](../../frontend/src/components/TelemetryGraph.tsx), [`TelemetryAxisPicker.tsx`](../../frontend/src/components/TelemetryAxisPicker.tsx), [`TelemetryValueStrip.tsx`](../../frontend/src/components/TelemetryValueStrip.tsx), [`TimelineControls.tsx`](../../frontend/src/components/TimelineControls.tsx), [`InspectorPane.tsx`](../../frontend/src/components/InspectorPane.tsx)
- Frontend Stores: [`playbackStore.ts`](../../frontend/src/lib/playbackStore.ts), [`spritePreviewStore.ts`](../../frontend/src/lib/spritePreviewStore.ts), [`telemetryBlockStore.ts`](../../frontend/src/lib/telemetryBlockStore.ts), [`clipPlayback.ts`](../../frontend/src/lib/clipPlayback.ts), [`virtualList.ts`](../../frontend/src/lib/virtualList.ts), [`lruCache.ts`](../../frontend/src/lib/lruCache.ts)
- Backend Engine: [`editor.py`](../../backend/src/rovon_server/editor.py), [`order_key.py`](../../backend/src/rovon_server/order_key.py), [`services.py`](../../backend/src/rovon_server/services.py)

---

## 1. 3-Pane Layout & Large-Dataset Optimization

Renders as a 3-pane workspace on desktop and slide-over drawers on mobile/tablet. On desktop, the right Inspector pane (`Overview` / `Edit` tabs, with collapsible Parquet schema inside `Overview`) is **closed by default** to maximize camera video and timeline space and can be toggled from the header.

- **Bootstrap & Pagination**:
  - `GET /api/workspace/bootstrap` loads workspace metadata in one request; `GET /api/datasets/{dataset_id}/episodes` fetches paginated slices (`200` episodes per page).
  - `EpisodeSidebar.tsx` uses `virtualList.ts` to keep DOM size constant during keyboard (`↑`/`↓`) navigation across large datasets.
- **Zero-Rerender 60fps Playback Loop**:
  - `playbackStore.ts` tracks playhead frame, playing state, and playback speed (`0.5x / 1x / 1.5x / 2x`) outside React state, driving `CameraGrid.tsx` (multi-clip sync barrier + `<canvas>` sprite fallback) and `TelemetryGraph.tsx` (`uPlot` canvas waveforms + live playhead strip) directly.
  - `SpritePreviewStore` and `TelemetryBlockStore` prefetch and LRU-cache 100-episode blocks.

---

## 2. Layer-2 Curation Operations

All mutations update `curated_episodes` without altering source `episodes`:

| Operation | API Endpoint(s) | Behavior |
| :--- | :--- | :--- |
| **Trim / Reset** | `PATCH /api/episodes/{id}/trim`<br>`POST /api/episodes/{id}/trim/reset` | Adjusts inclusive `[start_frame, end_frame]` bounds or resets to full source range (shortcuts: `I` / `O`) |
| **Task Edit** | `PATCH /api/episodes/{id}/task` | Updates `curated_episodes.task_text` (`InspectorPane` uses ref-based draft comparison to protect active typing) |
| **Split** | `POST /api/episodes/{id}/split` | Splits at the target frame into two `CuratedEpisode` rows; assigns the new row an adjacent Base-62 `sort_key` via `order_key.py` (shortcut: `S`) |
| **Merge / Reorder / Unmerge** | `POST /api/datasets/{id}/episodes/merge`<br>`PATCH /api/episodes/{id}/clips/reorder`<br>`POST /api/episodes/{id}/clips/unmerge` | Combines multiple episodes, reorders merged clips, or extracts a clip back into its own episode |
| **Soft Delete / Restore** | `DELETE /api/episodes/{id}`<br>`POST /api/episodes/{id}/restore` | Toggles `is_deleted` non-destructively (shortcuts: `Delete` / `Backspace`) |

---

## 3. Actor-Scoped O(1) Differential Undo / Redo (`editor.py`)

- Clients send a per-tab `X-Rovon-Actor-Id` header (scoped server-side to `<user_id>:<client_actor_id>`).
- `edit_operations` stores `before_rows` and `after_rows` snapshots per operation, supporting up to `30` generations (`MAX_HISTORY_GENERATIONS = 30`) of O(1) Undo/Redo (`Ctrl+Z` / `Ctrl+Y` or `Cmd+Shift+Z`) per actor.
- Optimistic locking (`curated_episodes.version`) returns HTTP `409 Conflict` without advancing history if another member modified the target episode in the meantime.
