# データセット取り込み・スキャン・ストレージ／キャッシュ・エクスポート

**ステータス**: 実装済み  
**関連モジュール**:
- スキャン・取込: [`scanner.py`](../../../backend/src/rovon_server/scanner.py), [`importer.py`](../../../backend/src/rovon_server/importer.py), [`upload_stream.py`](../../../backend/src/rovon_server/upload_stream.py)
- ストレージ・キャッシュ: [`storage.py`](../../../backend/src/rovon_server/storage.py), [`storage_router.py`](../../../backend/src/rovon_server/storage_router.py), [`video_sprites.py`](../../../backend/src/rovon_server/video_sprites.py), [`telemetry_blocks.py`](../../../backend/src/rovon_server/telemetry_blocks.py), [`video_frame.py`](../../../backend/src/rovon_server/video_frame.py)
- エクスポート: [`exporter.py`](../../../backend/src/rovon_server/exporter.py), [`export_jobs.py`](../../../backend/src/rovon_server/export_jobs.py), [`video_export.py`](../../../backend/src/rovon_server/video_export.py)

---

## 1. チーム別ストレージ分離とパス解決

- **データセット配置**: インポートされたデータセットは `ROVON_DATASETS_DIR/<team_id>/<dataset_id>/`（既定 `data/datasets/<team_id>/<dataset_id>/`）に格納されます。`datasets.root_path` には `<team_id>/<dataset_id>` の相対パスを保存し、チーム間でデータセット名が重複しても衝突・存在漏洩を起こしません。
- **シンボリックリンクと境界防御**:
  - `database.py` の `resolve_dataset_root()` は `os.path.normpath` + `is_relative_to(base_dir)` により `ROVON_DATASETS_DIR` 外へのパストラバーサルを拒否します。
  - ローカルリンク取込（`POST /api/datasets/import-local`, `mode="link"`）では、シンボリックリンクエントリ自体および親ディレクトリ（`<team_id>`）が `base_dir` 配下にあることを字句検証したうえでリンク先を解決します。
  - ZIP インポート（`POST /api/datasets/import`）では、`upload_stream.py` と `importer.py` によりアーカイブ内の Zip Slip・不正シンボリックリンク・サイズ超過を境界で拒否し、ステージングディレクトリを `try ... finally` で確実に解放します。

---

## 2. LeRobot v3.0+ スキャン（`scanner.py`）

- サーバー起動時（`lifespan`）および `POST /api/scan` で実行されます。
- `meta/info.json`・`meta/episodes/*.parquet`・`meta/tasks.parquet`・`data/`・`videos/` を直接読み取り、`datasets` と Layer 1 (`episodes`) を更新します。
- 新規エピソードのみ Layer 2 (`curated_episodes`) を初期生成し、既存の `curated_episodes` や `edit_operations` は上書きしません（非破壊再スキャン）。

---

## 3. 遅延生成キャッシュ基盤（`ROVON_CACHE_DIR`）

10,000〜100,000 エピソード規模でも 60fps スクラブと即時切替を維持するため、2 種類のブロックキャッシュを `ROVON_CACHE_DIR`（既定 `data/.rovon_cache`）に遅延生成します。

| キャッシュ種別 | モジュール / エンドポイント | フォーマット・仕様 |
| :--- | :--- | :--- |
| **カメラプレビュースプライト** | `video_sprites.py`<br>`GET /api/datasets/{dataset_id}/sprites/{camera_key}/{block_index}` | 1 ブロック = `100` エピソード（`10×10` タイル、タイルサイズ `240×135`、WebP quality `75`、`SPRITE_FORMAT_VERSION = "v2"`）。同一ブロックの同時生成は `_inflight_block_locks` で直列化。 |
| **テレメトリブロック (`TLB1`)** | `telemetry_blocks.py`<br>`GET /api/datasets/{dataset_id}/telemetry/blocks/{block_index}` | 1 ブロック = `100` Layer-1 ソースエピソード、各スロット `64` サンプルの `observation.state` / `action` を 32 バイトヘッダ (`TLB1`) 付きのバイナリに集約。 |

- **チーム別ストレージ管理 (`storage.py`, `storage_router.py`)**:
  - `GET /api/storage/summary` で所属チームごとのデータセット容量・キャッシュ容量を集計（`Cache-Control: private, no-store`）。
  - `POST /api/storage/cache/clear` で `can_edit` 権限を持つチームのプレビューキャッシュのみを削除できます。

---

## 4. フレーム精度 ZIP エクスポート（`exporter.py`, `export_jobs.py`, `video_export.py`）

- **出力対象**: `curated_episodes` のうち `is_deleted = FALSE` のレコードを `sort_key` 昇順で走査し、各エピソードの `clips`（`[start_frame, end_frame]` 配列）から Parquet 行と MP4 フレームを再構築します。
- **インデックス再採番**: `episode_index`, `frame_index`, `timestamp`, `meta/tasks.parquet`, `meta/episodes/*`, `meta/info.json` をクリーンな LeRobot v3.0+ 形式で再計算します。
- **動画再エンコード**: `video_export.py` がキーフレームシーク＋PTS ベースフレーム選択＋カメラ単位並列処理でフレームドリフトゼロの MP4 シャードを生成します。
- **非同期ジョブ**: `POST /api/datasets/{dataset_id}/export/jobs`（`202 Accepted`）でバックグラウンド生成し、進捗ポーリング後に `/download` から ZIP を取得します（同期 `GET /api/datasets/{dataset_id}/export` も提供）。
