# TickLab

[English](./README.md) | 日本語

**TickLab** は、**PaisyaluAI**（`PaisyaluAI/ticklab`）が開発する異種ロボット・フィジカル AI 向けデータセット統合閲覧プラットフォームです。
この MVP では、ローカルの **LeRobot v3.0+** データセットのインデックス化、HTTP Range 対応のマルチカメラ MP4 ストリーミング、高密度 3 ペインブラウザビューアを提供します。

---

## 主な機能（MVP）

- **LeRobot v3.0+ 参照分離ローダー**: `lerobot` 本体や `torch` に依存せず、`pyarrow`・`pandas`・`av`（PyAV）のみで `meta/info.json`、`meta/tasks.parquet`、`meta/episodes/*/*.parquet`、`data/*/*.parquet`、および複数エピソードが結合された `videos/<camera_key>/*/*.mp4` を直接読み取ります。
- **PostgreSQL + SQLAlchemy ORM インデクサ**: サーバー起動時に不足しているテーブルを自動作成し、スクリプト配置を基準として `./data/datasets/` を自動スキャンします。`POST /api/scan` による手動再スキャンにも対応しています。
- **HTTP Range 動画ストリーミング**: `206 Partial Content`、`Accept-Ranges: bytes`、`Content-Range` ヘッダーに対応し、ブラウザ上での高速シークや 1 フレーム単位のコマ送りを実現します。
- **3 ペイン ロボティクス解析 UI**（`shadcn/ui` + `lucide-react`）:
  - **ヘッダー（`HeaderBar`）**: パンくず型データセット切替、再スキャンボタン、設定 Popover（削除済み表示トグル・削除前確認トグル）、左右パネル開閉ボタン。
  - **左ペイン（`EpisodeSidebar` + `ImportDatasetModal`）**: ZIP インポートモーダル起動、クリーン ZIP エクスポート、エピソード検索フィルタ、削除済みグレーアウト表示対応一覧。
  - **中央ペイン（`CameraGrid` + `TimelineControls`）**: カメラ数に応じた動的グリッド表示、`[from_timestamp, to_timestamp]` 区間クランプによるマルチカメラ完全同期再生、`0.5x / 1x / 2x` 倍速切替、±1 フレーム移動、シークバー、キーボードショートカット（`Space`、`←`/`→`、`↑`/`↓`）。
  - **右ペイン（`InspectorPane`）**: `Overview`（論理削除・復元 Undo・タスク・メタデータ・カメラ一覧・折りたたみ式 `State & Action`）＆ `Data`（Parquet スキーマ・先頭 10 行プレビュー）。
- **非破壊論理削除とクリーン ZIP エクスポート**:
  - 削除操作は PostgreSQL の `is_deleted` フラグ（`BOOLEAN`）で非破壊管理され（`ON CONFLICT DO UPDATE` により再スキャン後も保持）、いつでも Undo で復元できます。
  - エクスポート時には有効エピソード（`is_deleted == False`）のみを抽出し、インデックス再採番・MP4 トリミング・メタデータ再構築を行った LeRobot v3.0+ 準拠の ZIP を生成します。

---

## ディレクトリ構成

```text
TickLab/
├── README.md
├── README.ja.md
├── .env.example
├── backend/
│   ├── pyproject.toml
│   ├── src/ticklab_server/
│   │   ├── __init__.py
│   │   ├── main.py         # FastAPI エントリポイント・CORS・起動時スキャン
│   │   ├── database.py     # PostgreSQL 接続・SQLAlchemy ORM モデル・動的パス解決
│   │   ├── models.py       # Pydantic API スキーマ定義
│   │   ├── scanner.py      # LeRobot v3.0+ メタデータスキャナ & PostgreSQL Upsert
│   │   ├── importer.py     # ZIP 展開・セキュリティ検証・データセット取込
│   │   ├── exporter.py     # 有効エピソード抽出・再採番・ZIP エクスポート
│   │   ├── services.py     # クエリ・Parquet プレビュー・HTTP Range 配信
│   │   └── routers.py      # REST API & 動画ストリーミングルート
│   └── tests/
│       └── test_video_streaming.py
├── frontend/
│   ├── next.config.ts      # ローカル Backend への /api/* リバースプロキシ設定
│   ├── package.json
│   └── src/
│       ├── app/page.tsx
│       ├── components/
│       │   ├── ui/         # shadcn/ui コンポーネント群
│       │   ├── HeaderBar.tsx
│       │   ├── ImportDatasetModal.tsx
│       │   ├── EpisodeSidebar.tsx
│       │   ├── CameraGrid.tsx
│       │   ├── TimelineControls.tsx
│       │   └── InspectorPane.tsx
│       ├── lib/
│       │   ├── api.ts
│       │   └── lruCache.ts
│       └── types/ticklab.ts
├── scripts/
│   └── generate_dummy_dataset.py
└── data/
    └── datasets/           # Git 管理対象外
```

---

## 動作要件

- **PostgreSQL**（起動済みのサーバーと作成済みのデータベース・接続ユーザー）
- **uv**（Python パッケージ & 環境マネージャ、Python 3.11–3.13 / Backend は `.python-version` で `3.12` を指定）
- **Node.js** 20 以上 & **npm**

---

## クイックスタート

特記がない限り、コマンドは `TickLab/` ディレクトリ直下で実行してください（パスはスクリプト自身の位置を基準に実行時解決されるため、別ディレクトリから実行しても動作します）。

### 1. PostgreSQL 接続設定（`DATABASE_URL`）

Backend は起動時にリポジトリルートの `.env` を自動で読み込みます（シェル環境変数が設定されている場合はそちらが優先されます）。[`.env.example`](./.env.example) を `.env` にコピー（`.gitignore` 対象）して `DATABASE_URL` を設定してください：

```bash
cp .env.example .env
```

#### `DATABASE_URL` の書式

```text
DATABASE_URL=postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>
```

| プレースホルダ | 意味 | 例 |
| :--- | :--- | :--- |
| `<user>` | PostgreSQL ユーザー名 | `ticklab` |
| `<password>` | パスワード（記号は URL エンコード） | `your_password` |
| `<host>` | PostgreSQL ホスト名 | `localhost` / `127.0.0.1` |
| `<port>` | PostgreSQL ポート番号 | `5432` |
| `<dbname>` | 接続先データベース名 | `ticklab` |

#### 注意点と記述例

- **スキームは必ず `postgresql+psycopg://` を指定する**: SQLAlchemy で `psycopg`（v3）を使うため、プレフィックスが必須です。`postgresql://` や `postgres://` のままにすると `psycopg2` を探してエラーになります。
- **パスワードに URL 予約文字が含まれる場合は URL エンコードする**: `%`, `@`, `:`, `/`, `?`, `#`, `&`, `+` 等が含まれる場合は事前にエンコードしてください：
  ```bash
  python3 -c "from urllib.parse import quote_plus; print(quote_plus('p@ss#word'))"
  # 出力例: p%40ss%23word
  ```
- **`.env` の記述例**:
  ```dotenv
  # 標準的なローカル PostgreSQL 接続
  DATABASE_URL=postgresql+psycopg://ticklab:your_password@localhost:5432/ticklab

  # パスワードに '@' や '#' を含む場合（URL エンコード済み）
  DATABASE_URL=postgresql+psycopg://ticklab:p%40ss%23word@localhost:5432/ticklab
  ```
- **シェル環境変数で上書きする場合**（`.env` より優先されます）:
  ```bash
  export DATABASE_URL="postgresql+psycopg://ticklab:your_password@localhost:5432/ticklab"
  ```
- **PostgreSQL 側の最小準備**（`datasets` / `episodes` テーブル自体はサーバー起動時の `init_db()` で自動作成されます）:
  ```sql
  CREATE USER ticklab WITH PASSWORD 'your_password';
  CREATE DATABASE ticklab OWNER ticklab;
  ```

### 2. Backend 依存パッケージのインストール & ダミーデータ生成

```bash
uv sync --project backend
uv run --project backend python scripts/generate_dummy_dataset.py
```

実行すると `./data/datasets/` 配下に 2 種類の LeRobot v3.0 準拠データセットが生成されます：
- `so101_sample`: `robot_type="so101"`, `fps=30`, 2 カメラ, 状態/アクション 6 次元, 3 エピソード
- `lekiwi_sample`: `robot_type="lekiwi"`, `fps=30`, 3 カメラ, 状態/アクション 9 次元, 3 エピソード

### 3. Backend サーバー起動

```bash
# 推奨: ローカル待ち受け（Next.js が /api/* を 127.0.0.1:8000 へ自動転送）
uv run --project backend uvicorn ticklab_server.main:app --host 127.0.0.1 --port 8000

# 任意: Backend の API ドキュメント（/docs）も LAN 内から直接開きたい場合
uv run --project backend uvicorn ticklab_server.main:app --host 0.0.0.0 --port 8000
```

### 4. Frontend サーバー起動

```bash
cd frontend
npm install

# 開発モード（ホットリロード）
npm run dev

# 本番ビルド起動（共有サーバー運用向け・推奨）
npm run build && npm run start
```

Frontend はデフォルトで `0.0.0.0:3000` で待ち受け、`/api/*` のリクエストを Next.js のリバースプロキシ経由でローカルの Backend（`TICKLAB_BACKEND_URL`、デフォルト `http://127.0.0.1:8000`）へ転送します。
そのため、IP 指定や CORS 設定なしで同一ネットワーク内の PC から `http://<サーバIP>:3000` をそのまま開けます（外部公開が必要なポートは `3000` 番のみです）。

### 5. アクセス URL（リンク一覧）

| 画面 / API | ローカル PC | 社内 LAN / 共有サーバー（例: `10.40.255.13`） | 備考 |
| :--- | :--- | :--- | :--- |
| **TickLab Web 画面** | `http://localhost:3000` | `http://<サーバIP>:3000`（例: `http://10.40.255.13:3000`） | メインの 3 ペイン画面（ポート `3000` のみ開放） |
| **Backend API ドキュメント (Swagger UI)** | `http://localhost:8000/docs` | `http://<サーバIP>:8000/docs` | LAN 直接アクセス時は Backend を `--host 0.0.0.0` で起動 |
| **Backend ヘルスチェック** | `http://localhost:8000/health` | `http://<サーバIP>:8000/health` | `{"status": "ok"}` を返却 |

- **ファイアウォール設定**: 別 PC から繋がらない場合は `3000` 番ポートを許可してください（例: `sudo ufw allow 3000/tcp`）。
- **運用中のデータセット更新**: `./data/datasets/` 配下のデータセットを追加・削除・更新しても **サーバー再起動は不要** です。ヘッダー右上の **Rescan** ボタン（または `POST /api/scan`）を押すと、PostgreSQL の再インデックスに加えて、データセット一覧・選択中データセットのエピソード一覧・詳細メタデータ / Parquet プレビュー・動画ストリームまで即時リフレッシュされます。
- **Hugging Face データセットの取得（Git LFS）**: Hugging Face Hub から `git clone` でデータセットを取得した場合は、データセットディレクトリ内で `git lfs pull` を実行するか `hf download` でダウンロードし、`.parquet` / `.mp4` が Git LFS ポインタファイルのままにならないようにしてください。

---

## 環境変数

| 変数名 | 必須 / デフォルト値 | 説明 |
| :--- | :--- | :--- |
| `DATABASE_URL` | **必須** | PostgreSQL 接続 URL（`postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>`） |
| `TICKLAB_DATASETS_DIR` | `<repo>/data/datasets` | データセット格納ディレクトリ（相対パスはリポジトリルート基準） |
| `TICKLAB_BACKEND_URL` | `http://127.0.0.1:8000` | Next.js の `/api/*` プロキシが転送する Backend の URL |
| `TICKLAB_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | 許可する CORS オリジン（Backend へ直接接続する場合のみ使用） |
| `NEXT_PUBLIC_API_URL` | `""`（同一オリジン `/api/*` プロキシ） | Frontend と Backend を別オリジンで直接接続する場合のみ指定 |

---

## REST API エンドポイント

| メソッド | パス | 概要 |
| :--- | :--- | :--- |
| `POST` | `/api/scan` | `./data/datasets` をスキャンして PostgreSQL を更新（`is_deleted` は保持） |
| `GET` | `/api/datasets` | 登録済みデータセット一覧を取得（有効/削除済み件数付き） |
| `POST` | `/api/datasets/import` | LeRobot v3.0+ 準拠 ZIP をアップロードして検証・取り込み |
| `GET` | `/api/datasets/{dataset_id}/export` | 有効エピソードのみを再構築した ZIP を生成・ダウンロード |
| `GET` | `/api/datasets/{dataset_id}/episodes?q=` | エピソード一覧を取得（タスク名・エピソード番号の検索フィルタ対応） |
| `GET` | `/api/episodes/{episode_id}` | エピソード詳細・動画区間・Parquet スキーマ・先頭 10 行を取得 |
| `DELETE` | `/api/episodes/{episode_id}` | エピソードを論理削除（非破壊） |
| `POST` | `/api/episodes/{episode_id}/restore` | 論理削除されたエピソードを復元（Undo） |
| `GET` | `/api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}` | 物理カメラ MP4 シャードを配信（最大 4 MiB 上限の HTTP `Range`・`<video>` 再利用対応） |
| `GET` | `/api/episodes/{episode_id}/videos/{camera_key}` | 互換用：エピソード指定のカメラ MP4 配信（最大 4 MiB 上限の HTTP `Range` 対応） |

## キーボードショートカット

- `Space`: 再生 / 一時停止
- `←` / `→`: 1 フレーム戻る / 進む
- `↑` / `↓`: 前後のエピソードに切り替え

---

## バックエンドテストの実行

```bash
uv run --project backend python -m unittest discover -s backend/tests
```

テストスイートは `get_db` 依存を分離されたインメモリ DB セッションへ差し替えて実行されるため、稼働中の PostgreSQL サーバーがなくても実行できます。

---

## サードパーティコンポーネント・ライセンス

TickLab のアプリケーション本体（FastAPI バックエンド、PostgreSQL / SQLAlchemy インデクサ、LeRobot v3.0+ パーサー／インポータ／エクスポータ、HTTP Range 動画ストリーミング、3 ペイン構成のフロントエンド UI）は、公開された LeRobot v3.0+ データセット仕様に準拠してフルスクラッチで開発されています。

リポジトリ内に直接配置しているサードパーティ製の汎用 UI コンポーネントは以下のとおりです：

- **`frontend/src/components/ui/`**（`alert-dialog.tsx`、`badge.tsx`、`button.tsx`、`dialog.tsx`、`input.tsx`、`popover.tsx`、`switch.tsx`）および **`frontend/src/app/globals.css`** のベーステーマ CSS 変数:
  - **[shadcn/ui](https://ui.shadcn.com/)**（MIT License）により生成された標準 UI コンポーネント群です。
  - **[@base-ui/react](https://base-ui.com/)**（MIT License）、**[Tailwind CSS](https://tailwindcss.com/)**（MIT License）、**[class-variance-authority](https://cva.style/)**（Apache-2.0 License）、**[lucide-react](https://lucide.dev/)**（ISC License）をベースとしています。
