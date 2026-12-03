# TickLab

[English](./README.md) | 日本語

**TickLab** は、**PaisyaluAI**（`PaisyaluAI/ticklab`）が開発する異種ロボット・フィジカル AI 向けデータセット統合閲覧プラットフォームです。
この MVP では、ローカルの **LeRobot v3.0+** データセットのインデックス化、HTTP Range 対応のマルチカメラ MP4 ストリーミング、高密度 3 ペインブラウザビューアを提供します。

---

## 主な機能（MVP）

- **LeRobot v3.0+ 参照分離ローダー**: `lerobot` 本体や `torch` に依存せず、`pyarrow`・`pandas`・`av`（PyAV）のみで `meta/info.json`、`meta/tasks.parquet`、`meta/episodes/*/*.parquet`、`data/*/*.parquet`、および複数エピソードが結合された `videos/<camera_key>/*/*.mp4` を直接読み取ります。
- **PostgreSQL + SQLAlchemy ORM インデクサ（2層クリップ配列モデル）**: PostgreSQL ネイティブ `JSONB` / `UUID` を用いて原盤 `episodes` とキュレーション済み `curated_episodes`・`edit_histories` を分離管理します。`POST /api/scan` 再実行時も既存の Trim / Split / Merge / Delete 状態は破壊されません。
- **HTTP Range 動画ストリーミング & 2段階先行ロード**: エピソード選択時は先に軽量な Metadata API を取得してから `<video>` をマウントし、設定可能な **Autoplay on select**、および Merge 済みマルチクリップの同期バリア付きシームレス連続再生に対応しています。
- **3 ペイン ロボティクス解析 UI**（`shadcn/ui` + `lucide-react`）:
  - **ヘッダー（`HeaderBar`）**: パンくず型データセット切替、Undo / Redo ボタン、再スキャンボタン、ショートカット `?` Popover、設定 Popover（`Autoplay on select`・削除済み表示・削除前確認）、左右パネル開閉ボタン。
  - **左ペイン（`EpisodeSidebar` + `ImportDatasetModal`）**: ZIP インポートモーダル起動、クリーン ZIP エクスポート、エピソード検索フィルタ、Merge 複数選択チェックボックス＆統合バー、`Merged` / `Trimmed` / `Deleted` バッジ表示。
  - **中央ペイン（`CameraGrid` + `TimelineControls`）**: カメラ数に応じた動的グリッド表示、クリップ境界マーカー付きシークバー、同期バリア付きマルチクリップ連続再生、`0.5x / 1x / 2x` 倍速切替、±1 フレーム移動、キーボードショートカット。
  - **右ペイン（`InspectorPane`）**: `Overview`（論理削除・復元・タスク・メタデータ・カメラ一覧・折りたたみ式 `State & Action`）、`Data`（編集反映済み Parquet スキーマ・先頭 10 行プレビュー）、`Edit`（折りたたみ `Accordion` 式の Trim・Task 編集・Split・Clips 並替/切り離し）。
- **非破壊キュレーション編集（Trim / Split / Merge / Undo・Redo）とフレーム厳密 ZIP エクスポート**:
  - すべての編集は閉区間 `[start_frame, end_frame]` のクリップ配列に対して行われ、最大 30 世代の Undo / Redo に対応します。
  - エクスポート時は有効な `curated_episodes` のクリップ構成に従って Parquet 行と PyAV デコード済み MP4 フレームを連結再構築し、`episode_index`・`frame_index`・`timestamp`・`meta/tasks.parquet` を再採番した LeRobot v3.0+ 準拠 ZIP を生成します。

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
│   │   ├── database.py     # PostgreSQL 接続・SQLAlchemy ORM（Dataset, Episode, CuratedEpisode, EditHistory）
│   │   ├── models.py       # Pydantic API スキーマ定義・編集用モデル
│   │   ├── scanner.py      # LeRobot v3.0+ メタデータスキャナ & 初回キュレーション生成
│   │   ├── editor.py       # クリップ配列スライス・Trim/Split/Merge/Unmerge・Undo/Redo
│   │   ├── importer.py     # ZIP 展開・セキュリティ検証・データセット取込
│   │   ├── exporter.py     # 編集反映済み LeRobot v3.0+ 再構築 & ZIP エクスポート
│   │   ├── services.py     # キュレーション済みクエリ・Parquet プレビュー・HTTP Range 配信
│   │   └── routers.py      # REST API・編集・動画ストリーミングルート
│   └── tests/
│       ├── pg_test_base.py
│       ├── test_curation_and_export.py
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
│       │   ├── clipPlayback.ts
│       │   ├── lruCache.ts
│       │   └── settings.ts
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

### 1. PostgreSQL の導入と接続設定（`DATABASE_URL`）

#### 1-1. PostgreSQL のインストールと起動

まだ PostgreSQL がインストールされていない場合は、お使いの環境に合わせて導入・起動してください。

- **Ubuntu / Debian**:
  ```bash
  sudo apt update && sudo apt install -y postgresql postgresql-contrib
  sudo systemctl enable --now postgresql
  ```
- **macOS (Homebrew)**:
  ```bash
  brew install postgresql@16
  brew services start postgresql@16
  ```
  ※ `psql` コマンドが見つからない場合は `PATH` に `$(brew --prefix postgresql@16)/bin` を追加してください。
- **Windows**:
  [PostgreSQL 公式インストーラ](https://www.postgresql.org/download/windows/) から導入するか、`winget` でインストールします：
  ```powershell
  winget install PostgreSQL.PostgreSQL.16
  ```
- **Docker（ローカル環境へ直接インストールしたくない場合）**:
  ```bash
  docker run -d --name ticklab-postgres \
    -e POSTGRES_USER=ticklab \
    -e POSTGRES_PASSWORD=your_password \
    -e POSTGRES_DB=ticklab \
    -p 5432:5432 \
    -v ticklab_pgdata:/var/lib/postgresql/data \
    postgres:16
  ```
  ※ Docker で起動した場合はユーザー・DB も同時に作成されるため、次の **1-2** はスキップできます。

#### 1-2. ユーザーとデータベースの作成

OS へ直接インストールした場合は、`psql` に接続して TickLab 用のユーザーとデータベースを作成します（`datasets` / `episodes` / `curated_episodes` / `edit_histories` テーブル自体はサーバー起動時の `init_db()` で自動作成されます）。

```bash
# Ubuntu / Debian の場合
sudo -u postgres psql

# macOS (Homebrew) / Windows の場合
psql postgres
```

`psql` プロンプト上で以下を実行します（`'your_password'` は任意のパスワードに変更してください）：

```sql
CREATE USER ticklab WITH PASSWORD 'your_password';
CREATE DATABASE ticklab OWNER ticklab;
\q
```

#### 1-3. `.env` の作成と `DATABASE_URL` 設定

Backend は起動時にリポジトリルートの `.env` を自動で読み込みます（シェル環境変数が設定されている場合はそちらが優先されます）。[`.env.example`](./.env.example) を `.env` にコピー（`.gitignore` 対象）して `DATABASE_URL` を設定してください：

```bash
cp .env.example .env
```

##### `DATABASE_URL` の書式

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

##### 注意点と記述例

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
| `POST` | `/api/scan` | `./data/datasets` をスキャンして PostgreSQL を更新（既存編集は保持） |
| `GET` | `/api/datasets` | 登録済みデータセット一覧を取得（有効/削除済み件数付き） |
| `POST` | `/api/datasets/import` | LeRobot v3.0+ 準拠 ZIP をアップロードして検証・取り込み |
| `GET` | `/api/datasets/{dataset_id}/export` | 編集内容を反映したクリーン ZIP を生成・ダウンロード |
| `GET` | `/api/datasets/{dataset_id}/episodes?q=` | キュレーション済みエピソード一覧を取得（タスク・番号検索対応） |
| `GET` | `/api/datasets/{dataset_id}/history` | Undo / Redo 可否および履歴ステップ情報を取得 |
| `POST` | `/api/datasets/{dataset_id}/episodes/merge` | 2 件以上のエピソードを指定順で 1 本に結合（Merge） |
| `POST` | `/api/datasets/{dataset_id}/undo` | 直前のキュレーション編集を Undo |
| `POST` | `/api/datasets/{dataset_id}/redo` | 取り消したキュレーション編集を Redo |
| `GET` | `/api/episodes/{episode_id}` | エピソード詳細・解決済みクリップ配列・Parquet プレビュー・履歴を取得 |
| `PATCH` | `/api/episodes/{episode_id}/trim` | 閉区間 `[start_frame, end_frame]` でトリミング |
| `POST` | `/api/episodes/{episode_id}/trim/reset` | エピソード内のクリップを原盤の全フレーム区間へリセット |
| `PATCH` | `/api/episodes/{episode_id}/task` | タスク指示文を更新 |
| `POST` | `/api/episodes/{episode_id}/split` | 指定フレーム位置でエピソードを 2 分割（Split） |
| `PATCH` | `/api/episodes/{episode_id}/clips/reorder` | Merge 済みエピソード内のクリップ順を入れ替え |
| `POST` | `/api/episodes/{episode_id}/clips/unmerge` | Merge 済みエピソードから指定クリップを分離（Unmerge） |
| `DELETE` | `/api/episodes/{episode_id}` | エピソードを論理削除（非破壊） |
| `POST` | `/api/episodes/{episode_id}/restore` | 論理削除されたエピソードを復元 |
| `GET` | `/api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}` | 物理カメラ MP4 シャードを配信（最大 4 MiB 上限の HTTP `Range`・`<video>` 再利用対応） |
| `GET` | `/api/episodes/{episode_id}/videos/{camera_key}` | 互換用：エピソード指定のカメラ MP4 配信（最大 4 MiB 上限の HTTP `Range` 対応） |

## キーボードショートカット

- `Space`: 再生 / 一時停止
- `←` / `→`: 1 フレーム戻る / 進む
- `↑` / `↓`: 前後のエピソードに切り替え
- `I` / `O`: 現在フレームを開始点（In）/ 終端点（Out）として Trim
- `S`: 現在フレーム位置でエピソードを分割（Split）
- `Delete` / `Backspace`: 選択中エピソードを論理削除
- `Ctrl+Z` / `Cmd+Z`: Undo
- `Ctrl+Y` / `Cmd+Shift+Z`: Redo

---

## バックエンドテストの実行

```bash
uv run --project backend python -m unittest discover -s backend/tests
```

テストスイートは PostgreSQL（`.env` またはシェル環境変数の `DATABASE_URL`）に接続し、各テストケースを外側トランザクションのロールバックで分離して実行します。

---

## サードパーティコンポーネント・ライセンス

TickLab のアプリケーション本体（FastAPI バックエンド、PostgreSQL / SQLAlchemy インデクサ、LeRobot v3.0+ パーサー／インポータ／エクスポータ、HTTP Range 動画ストリーミング、3 ペイン構成のフロントエンド UI）は、公開された LeRobot v3.0+ データセット仕様に準拠してフルスクラッチで開発されています。

リポジトリ内に直接配置しているサードパーティ製の汎用 UI コンポーネントは以下のとおりです：

- **`frontend/src/components/ui/`**（`accordion.tsx`、`alert-dialog.tsx`、`badge.tsx`、`button.tsx`、`checkbox.tsx`、`dialog.tsx`、`input.tsx`、`popover.tsx`、`switch.tsx`、`tabs.tsx`、`tooltip.tsx`）および **`frontend/src/app/globals.css`** のベーステーマ CSS 変数:
  - **[shadcn/ui](https://ui.shadcn.com/)**（MIT License）により生成された標準 UI コンポーネント群です。
  - **[@base-ui/react](https://base-ui.com/)**（MIT License）、**[Tailwind CSS](https://tailwindcss.com/)**（MIT License）、**[class-variance-authority](https://cva.style/)**（Apache-2.0 License）、**[lucide-react](https://lucide.dev/)**（ISC License）をベースとしています。
