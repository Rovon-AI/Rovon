# 3 ペイン Curation Studio エディタ仕様

**ステータス**: 実装済み  
**関連モジュール**:
- Frontend UI: [`CurationStudio.tsx`](../../../frontend/src/components/CurationStudio.tsx), [`HeaderBar.tsx`](../../../frontend/src/components/HeaderBar.tsx), [`EpisodeSidebar.tsx`](../../../frontend/src/components/EpisodeSidebar.tsx), [`CameraGrid.tsx`](../../../frontend/src/components/CameraGrid.tsx), [`TelemetryGraph.tsx`](../../../frontend/src/components/TelemetryGraph.tsx), [`TelemetryAxisPicker.tsx`](../../../frontend/src/components/TelemetryAxisPicker.tsx), [`TelemetryValueStrip.tsx`](../../../frontend/src/components/TelemetryValueStrip.tsx), [`TimelineControls.tsx`](../../../frontend/src/components/TimelineControls.tsx), [`InspectorPane.tsx`](../../../frontend/src/components/InspectorPane.tsx)
- Frontend ストア: [`playbackStore.ts`](../../../frontend/src/lib/playbackStore.ts), [`spritePreviewStore.ts`](../../../frontend/src/lib/spritePreviewStore.ts), [`telemetryBlockStore.ts`](../../../frontend/src/lib/telemetryBlockStore.ts), [`clipPlayback.ts`](../../../frontend/src/lib/clipPlayback.ts), [`virtualList.ts`](../../../frontend/src/lib/virtualList.ts), [`lruCache.ts`](../../../frontend/src/lib/lruCache.ts)
- Backend 編集エンジン: [`editor.py`](../../../backend/src/rovon_server/editor.py), [`order_key.py`](../../../backend/src/rovon_server/order_key.py), [`services.py`](../../../backend/src/rovon_server/services.py)

---

## 1. 3 ペインレイアウトと大規模データセット最適化

デスクトップでは 3 ペイン構成、モバイル／タブレットではスライドオーバードロワーとして動作します。デスクトップではカメラ動画とタイムラインの領域を最大化するため、右ペイン（Inspector: `Overview` / `Edit` の 2 タブ構成、`Overview` 内に折りたたみ式 Parquet スキーマ）は **初期状態で閉じており**、ヘッダーのトグルボタンで開閉できます。

- **ブートストラップ＆ページネーション**:
  - `GET /api/workspace/bootstrap` でワークスペースの初期情報を一括取得し、`GET /api/datasets/{dataset_id}/episodes` で `200` 件単位のページネーション取得を行います。
  - `EpisodeSidebar.tsx` は `virtualList.ts` による仮想スクロールで DOM 要素数を一定に保ち、上下キーでの高速移動に対応します。
- **高頻度状態の分離（Zero-Rerender 再生ループ）**:
  - `playbackStore.ts` が再生フレーム・再生状態・速度（`0.5x / 1x / 1.5x / 2x`）を React 外で管理し、`CameraGrid.tsx`（マルチクリップ同期バリア＋`<canvas>` スプライトフォールバック）および `TelemetryGraph.tsx`（`uPlot` Canvas 波形＋プレイヘッド数値ストリップ）へ直接反映します。
  - `SpritePreviewStore` / `TelemetryBlockStore` が 100 エピソード単位のブロックを先読み・LRU キャッシュします。

---

## 2. キュレーション操作一覧（Layer 2）

すべての操作は `curated_episodes` のみを更新し、原盤 (`episodes`) を変更しません。

| 操作 | API エンドポイント | 挙動 |
| :--- | :--- | :--- |
| **Trim / Reset** | `PATCH /api/episodes/{id}/trim`<br>`POST /api/episodes/{id}/trim/reset` | 閉区間 `[start_frame, end_frame]` の調整および原盤全フレームへのリセット（ショートカット: `I` / `O`） |
| **Task 編集** | `PATCH /api/episodes/{id}/task` | `curated_episodes.task_text` の更新（`InspectorPane` の ref ベース下書き同期により編集中ドラフトを保護） |
| **Split** | `POST /api/episodes/{id}/split` | 指定フレームで 2 つの `CuratedEpisode` に分割。新エピソードには `order_key.py`（Base-62 辞書順キー）で直後の `sort_key` を採番（ショートカット: `S`） |
| **Merge / Reorder / Unmerge** | `POST /api/datasets/{id}/episodes/merge`<br>`PATCH /api/episodes/{id}/clips/reorder`<br>`POST /api/episodes/{id}/clips/unmerge` | 複数エピソードの結合、結合済みクリップの順序入替、個別クリップの分離 |
| **Soft Delete / Restore** | `DELETE /api/episodes/{id}`<br>`POST /api/episodes/{id}/restore` | `is_deleted` フラグの切替と復元（ショートカット: `Delete` / `Backspace`） |

---

## 3. アクター別 O(1) 差分 Undo / Redo（`editor.py`）

- クライアントはタブ単位の識別子（`X-Rovon-Actor-Id` ヘッダ、Backend 側で `<user_id>:<client_actor_id>` にスコープ化）を送信します。
- `edit_operations` テーブルに `before_rows` / `after_rows` の差分スナップショットのみを保存し、アクターごとに最大 `30` 世代（`MAX_HISTORY_GENERATIONS = 30`）の Undo / Redo（`Ctrl+Z` / `Ctrl+Y`・`Cmd+Shift+Z`）を O(1) で実行します。
- 楽観的排他制御（`curated_episodes.version`）により、他メンバーが該当エピソードを先に更新していた場合は HTTP `409 Conflict` を返し、Undo / Redo 自体は履歴を進めずに呼び出し元へ競合情報を返却します。
