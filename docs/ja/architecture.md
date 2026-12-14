# 全体アーキテクチャ

**ステータス**: 実装済み

Rovon は、LeRobot v3.0+ データセットの高速インデクシング・60fps 同期マルチカメラ再生・時系列テレメトリ可視化・非破壊キュレーション・ZIP エクスポートを提供するロボティクス／フィジカル AI 向け Web プラットフォームです。

---

## 1. システム全体構成と単一オリジン配信

Rovon は本番・標準運用において **FastAPI 単一プロセス（単一オリジン・単一ポート `8000`）** として動作します。

```text
Browser (SPA)
  │  HTTP / SSE / Range Requests (Same-Origin :8000)
  ▼
FastAPI (`backend/src/rovon_server/main.py`)
  ├── /api/*                ── REST API / Media Stream / SSE (`routers.py`, `*_router.py`)
  ├── /health, /docs, ...   ── ヘルスチェック / OpenAPI (`ROVON_ENABLE_DOCS`)
  └── /{full_path:path}     ── `static_frontend.py` による `frontend/dist/` 静的配信 & SPA フォールバック
        │
        ├── PostgreSQL (`database.py`) ── メタデータ・認証・チーム・キュレーション・プレゼンス
        ├── `data/datasets/<team_id>/<dataset_id>/` ── インポート済み LeRobot v3.0+ データセット
        └── `data/.rovon_cache/{sprites,telemetry}/` ── 遅延生成 WebP スプライト & TLB1 キャッシュ
```

- **静的 SPA 配信 (`backend/src/rovon_server/static_frontend.py`)**:
  - `/api`, `/health`, `/docs`, `/redoc`, `/openapi.json` を予約除外したうえで `frontend/dist/`（`ROVON_FRONTEND_DIST_DIR`）を配信します。
  - `/assets/*`・`/images/*` 等の存在しないアセットは `404` を返し、それ以外のクライアントルートは `index.html` へフォールバックします。
- **Frontend HMR 開発モード (`frontend/vite.config.ts`)**:
  - UI 開発時のみ `npm run dev`（`:3000`）を起動し、`/api/*` を `ROVON_BACKEND_URL`（既定 `http://127.0.0.1:8000`）へプロキシします。

---

## 2. 参照分離（Reference-Separated）設計

- **外部 ML フレームワーク非依存**: `backend/pyproject.toml` に `lerobot` や `torch` を含めず、公開されている LeRobot v3.0+ のディレクトリ構造・Parquet（`pyarrow` / `pandas`）・MP4（`av` / PyAV）・JSON 仕様のみに準拠して読み書きを行います。
- **非破壊 2 層モデル**: 原盤スキャン結果（`episodes` テーブル）とユーザー編集状態（`curated_episodes` / `edit_operations` テーブル）を完全に分離し、再スキャン（`POST /api/scan`）で編集履歴を破壊しません。

---

## 3. Backend レイヤー構造（`backend/src/rovon_server/`）

依存方向は **API 境界層 → ドメイン・ユースケース層 → 永続化・スキーマ層** の単方向に固定されています。

| レイヤー | 主なモジュール | 責務 |
| :--- | :--- | :--- |
| **エントリ・配信** | `main.py`, `cli.py`, `static_frontend.py` | FastAPI アプリ生成・`lifespan` 初期化・CLI (`rovon-server`)・静的 SPA 配信 |
| **API 境界層（ルータ）** | `routers.py`, `auth_router.py`, `team_router.py`, `presence_router.py`, `storage_router.py` | リクエスト検証、認可依存注入（`authorization.py`）、ドメイン例外→HTTP ステータス変換（`401`/`403`/`404`/`409`/`423` 等） |
| **認可・認証・チーム** | `auth.py`, `authorization.py`, `profile.py`, `teams.py`, `team_cli.py` | `rovon_session` Cookie 認証、`scrypt`、CSRF・レートリミット、RBAC 解決、アバター WebP サニタイズ |
| **ドメイン・ユースケース層** | `scanner.py`, `importer.py`, `upload_stream.py`, `services.py`, `editor.py`, `order_key.py`, `presence.py`, `realtime.py`, `storage.py` | スキャン、アーカイブ/ローカル取込、データセット/エピソード参照、非破壊編集・O(1) Undo/Redo、プレゼンス/ロック、SSE ハブ、ストレージ集計 |
| **メディア・キャッシュ・出力** | `video_frame.py`, `video_sprites.py`, `telemetry_blocks.py`, `exporter.py`, `export_jobs.py`, `video_export.py` | 単一フレーム抽出、`10×10` WebP スプライト、`TLB1` バイナリブロック、Parquet/MP4 再構築 ZIP エクスポート |
| **永続化・スキーマ層** | `database.py`, `models.py` | PostgreSQL SQLAlchemy 2.0 ORM モデル・`init_db()` 冪等マイグレーション・Pydantic v2 スキーマ |

---

## 4. Frontend レイヤー構造（`frontend/src/`）

高頻度で変化する再生フレーム・スクラブ状態と、低頻度の UI 状態（選択・モーダル・設定）を分離し、再生ループで React 全体の再レンダリングを起こさない設計です。

| レイヤー | 主なディレクトリ・ファイル | 責務 |
| :--- | :--- | :--- |
| **ルーティング・ページ** | `App.tsx`, `main.tsx`, `pages/{RootRedirectPage,LoginPage,HomePage,DatasetsPage,DatasetStudioPage,TeamsIndexPage,TeamDetailPage,SettingsPage}.tsx` | React Router v7 SPA ルーティング（`lazy` 分割）と各画面レイアウト |
| **UI コンポーネント** | `components/`（`WorkspaceShell.tsx`, `CurationStudio.tsx`, `EpisodeSidebar.tsx`, `CameraGrid.tsx`, `TelemetryGraph.tsx`, `TimelineControls.tsx`, `InspectorPane.tsx`, `CollaboratorsPopover.tsx`, `ConflictResolutionDialog.tsx`, `settings/*`, `teams/*`, `ui/*`） | `@base-ui/react` ベース `shadcn` プリミティブと `lucide-react` による 3 ペイン Studio・設定・チーム画面 |
| **高頻度同期ストア（React 外）** | `lib/playbackStore.ts`, `lib/spritePreviewStore.ts`, `lib/telemetryBlockStore.ts`, `lib/lruCache.ts` | 60fps 再生時刻・WebP スプライト `<canvas>` 描画・`TLB1` テレメトリブロックの購読・キャッシュ管理 |
| **クライアント・状態・ロジック** | `lib/api.ts`, `lib/collaboration.ts`, `lib/useEpisodePresence.ts`, `lib/settings.ts`, `lib/workspacePreferences.ts`, `lib/theme.ts`, `lib/i18n.ts`, `lib/locales/{en,ja,types}.ts` | API 通信、`409`/`423` ハンドリング、プレゼンス/アイドルロック、ストレージ安全な設定永続化、日英 i18n |
| **型定義層** | `types/rovon.ts` | Backend Pydantic スキーマに対応する TypeScript strict 型定義 |

---

## 5. テストピラミッドと CI（`.github/workflows/`）

| 層 | ツール / 実行パス | 役割 |
| :--- | :--- | :--- |
| **Backend Lint & 結合テスト** | `uv run ruff check src tests`, `uv run python -m unittest discover -s tests` (`backend/tests/`) | 実 PostgreSQL + 外側トランザクション＆`SAVEPOINT` による権限境界・異常系・プレゼンス/ロック・I/O 契約検証 |
| **Frontend Lint / 型 / 単体** | `npm run lint`, `npx tsc --noEmit`, `npm run test` (`frontend/src/**/__tests__/`) | Vitest による純粋ロジック・ストア・バリデーション・i18n 検証 |
| **Frontend Mock E2E** | `npm run test:e2e` (`frontend/e2e/`, `vite preview` + `mockRovonApi.ts`) | 主要ユーザー導線のブラウザスモーク検証 |
| **Full-Stack E2E** | `bash scripts/run_fullstack_e2e.sh` (`frontend/e2e-fullstack/`) | 実 PostgreSQL + 単一プロセス FastAPI (`frontend/dist`) + ダミーデータセットでの結合検証 |
| **CI / Security** | `.github/workflows/ci.yml`, `.github/workflows/security.yml` | 4 並列 CI ジョブ（`backend-tests`, `frontend-checks`, `frontend-e2e`, `fullstack-e2e`）および `pip-audit` / `npm audit` |
