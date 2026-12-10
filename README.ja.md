<p align="center">
  <img src="./docs/images/ticklab-banner.png" alt="TickLab" width="720" />
</p>

# TickLab

[English](./README.md) | 日本語

**TickLab** は、**PaisyaluAI**（`PaisyaluAI/ticklab`）が開発する異種ロボット・フィジカル AI 向けデータセット統合閲覧・キュレーションプラットフォームです。
ローカルの **LeRobot v3.0+** データセットの高速インデックス化、マルチカメラ動画の 60fps 同期再生、時系列波形グラフ表示、および非破壊でのデータセット編集・エクスポートを提供します。

---

## 主な機能

- **LeRobot v3.0+ 参照分離ローダー**: `lerobot` 本体や `torch` に依存せず、標準の Parquet / MP4 / JSON ファイル仕様のみでメタデータ・時系列データ・結合済みカメラ動画を直接読み取ります。
- **PostgreSQL による 2 層非破壊キュレーション**: 原盤データと編集結果（Trim / Split / Merge / 論理削除）を分離して管理します。データセットの再スキャンを実行しても、既存の編集状態や履歴は失われません。
- **ゼロレイテンシ切り替え & 60fps 同期再生**:
  - 単一ブートストラップリクエスト・PostgreSQL 側の SQL 集計・200 件単位のページング取得・近傍先読み・サイドバー仮想スクロール（$O(1)$ DOM）により、1,000〜10 万エピソード規模でも初期表示と矢印キー長押し操作を軽快に保ちます。
  - 100 エピソード単位の遅延生成・ディスクキャッシュ付き WebP スプライトシート（`10×10`）と `TLB1` バイナリテレメトリブロック、高速キーフレームフォールバック、React 再描画なしの直接 `<canvas>` / `uPlot` 更新（`SpritePreviewStore`, `TelemetryBlockStore`）、および即時 Task メタデータ追従（`InspectorPane`）を組み合わせ、長押し高速移動中のプレビュー・波形・タスク表示と `preload="metadata"` 動画再生を滑らかに両立します。
- **認証画面 & 開発用モード**: PostgreSQL セッション管理（`HttpOnly` Cookie、`scrypt` パスワードハッシュ、半角英数字 5〜20 文字・記号不可ポリシー、`TICKLAB_DEV_AUTH_MODE=true` 時のみ有効になるローカル開発専用モード）を搭載しています。
- **チームワークスペース & 柔軟な権限管理（RBAC + 個別権限）**: すべてのデータセットがチームに所属する統一 `Team → Dataset` モデルを採用。登録時の `Personal` チーム自動作成、共有 `Default` チームへの自動移行、ユーザー名指定でのメンバー追加、4 段階ロール（`owner` / `admin` / `editor` / `viewer`）＋ `custom` ロールとメンバー単位の個別権限オーバーライド（`can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`）、データセットのチーム間移動、シンボリックリンク先を消さない安全削除、および REST・動画・スプライト・`TLB1`・SSE・エクスポート全 API の認可保護を備えています。
- **レスポンシブ 3 ペイン解析 UI**（PC 3 ペイン表示 ＆ モバイル／タブレット向けドロワー対応）:
  - **ヘッダー**: チーム切替、チーム設定モーダル起動、閲覧専用バッジ、データセット切替、Undo / Redo（最大 30 世代）、再スキャン、キーボードショートカット一覧、再生設定（自動再生・削除済み表示・削除確認）、アカウント・ログアウトメニュー。
  - **左ペイン（エピソード一覧 ＆ インポート）**: LeRobot v3.0+ ZIP アーカイブのアップロード取り込み（セキュリティ検証・自動インデックス化対応）、編集済み ZIP エクスポート、即時検索、複数エピソードの選択統合（Merge）。
  - **中央ペイン（カメラビュー ＆ タイムライン）**: カメラ台数に応じた動的グリッド表示、再生位置に連動した全次元のリアルタイム数値表示（`All` / `Graph` 切替対応）と複数軸のチェックボックス選択による同時プロットに対応した折りたたみ式時系列波形グラフ（`observation.state` / `action` 重畳、クリック／ドラッグシーク対応）、タイムライン上のワンクリック編集アイコン（前方カット・後方カット・分割・リセット）、倍速切替（`0.5x / 1x / 2x`）・コマ送り。
  - **右ペイン（インスペクタ）**: `Overview`（タスク確認・論理削除/復元・カメラおよび次元情報）、`Data`（編集反映済み Parquet スキーマと先頭 10 行プレビュー）、`Edit`（数値指定 Trim・タスク指示文編集・分割・結合クリップの並び替え/切り離し）。
- **フレーム厳密な LeRobot v3.0+ ZIP エクスポート**:
  - 有効な編集結果のみを対象に、Parquet 行と MP4 フレームをフレームずれなく連結再構築し、`episode_index`・`frame_index`・`timestamp`・`meta/tasks.parquet` を再採番したクリーンなデータセット ZIP を出力します。
  - キーフレーム seek と提示タイムスタンプ基準のフレーム選択、カメラ単位の並列再エンコードにより、出力フレーム数に比例した時間でエクスポートします。

---

## ディレクトリ構成

```text
TickLab/
├── README.md                 # 英語版ドキュメント
├── README.ja.md              # 日本語版ドキュメント
├── CONTRIBUTING.md           # 開発・コントリビュートガイド
├── LICENSE                   # Apache License 2.0
├── .env.example              # 環境変数テンプレート
├── docs/images/              # ドキュメント用画像
├── backend/                  # FastAPI バックエンド・PostgreSQL ORM・LeRobot I/O
├── frontend/                 # Next.js 16 + React 19 フロントエンド UI
├── scripts/                  # ダミーデータセット生成スクリプト
└── data/datasets/            # データセット格納ディレクトリ（Git 管理対象外）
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

OS へ直接インストールした場合は、`psql` に接続して TickLab 用のユーザーとデータベースを作成します（テーブル自体はサーバー起動時に自動作成されます）。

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

```text
DATABASE_URL=postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>
```

- **スキームは必ず `postgresql+psycopg://` を指定する**: SQLAlchemy で `psycopg`（v3）を使うため、プレフィックスが必須です。`postgresql://` や `postgres://` のままにすると `psycopg2` を探してエラーになります。
- **パスワードに URL 予約文字（`%`, `@`, `:`, `/`, `?`, `#`, `&`, `+` 等）が含まれる場合は URL エンコードする**:
  ```bash
  python3 -c "from urllib.parse import quote_plus; print(quote_plus('p@ss#word'))"
  ```
- **`.env` の記述例**:
  ```dotenv
  DATABASE_URL=postgresql+psycopg://ticklab:your_password@localhost:5432/ticklab
  ```

### 2. Backend 依存パッケージのインストール & ダミーデータ生成

```bash
uv sync --project backend
uv run --project backend python scripts/generate_dummy_dataset.py
```

実行すると `./data/datasets/` 配下に 2 種類の LeRobot v3.0 準拠サンプルデータセット（`so101_sample`, `lekiwi_sample`）が生成されます。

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

Frontend はデフォルトで `0.0.0.0:3000` で待ち受け、`/api/*` のリクエストをローカルの Backend（`TICKLAB_BACKEND_URL`、デフォルト `http://127.0.0.1:8000`）へ転送します。同一ネットワーク内の PC から `http://<サーバIP>:3000` をそのまま開けます（外部公開が必要なポートは `3000` 番のみです）。

### 5. アクセス URL

| 画面 / API | ローカル PC | 社内 LAN / 共有サーバー | 備考 |
| :--- | :--- | :--- | :--- |
| **TickLab Web 画面** | `http://localhost:3000` | `http://<サーバIP>:3000` | メインの 3 ペイン画面（ポート `3000` のみ開放） |
| **Backend API ドキュメント (Swagger UI)** | `http://localhost:8000/docs` | `http://<サーバIP>:8000/docs` | 全 REST API 仕様を確認可能（LAN 直接アクセス時は `--host 0.0.0.0`） |
| **Backend ヘルスチェック** | `http://localhost:8000/health` | `http://<サーバIP>:8000/health` | `{"status": "ok"}` を返却 |

- **運用中のデータセット更新とチーム別ディレクトリ分離**: インポートしたデータセットはチーム単位の UUID パス（`./data/datasets/<team_id>/<dataset_id>`）へ分離保存されるため、個人・チーム・共有ワークスペースで同名データセットを衝突や他チーム存在漏洩なく独立して管理できます。`./data/datasets/` 配下の追加・削除・更新も **サーバー再起動は不要** で、ヘッダー右上の **Rescan** ボタン（または `POST /api/scan?team_id=...`）で即時リフレッシュされます。
- **既存 DB への自動マイグレーションと Default チーム運用**: 既存の PostgreSQL DB を使用している場合でも、サーバー起動時に `teams` / `team_members` テーブル作成、共有 `Default` チーム作成、既存データセットの移行、および既存ユーザーの `Personal` チーム作成が自動実行されます。新規登録ユーザーは原則 `Personal` チームから開始し、`Default` チームには自動参加しません（`TICKLAB_DEFAULT_TEAM_AUTO_JOIN=true` 指定時のみ `viewer` 権限で自動参加）。`Default` チームのオーナーは環境変数 `TICKLAB_INITIAL_OWNER_USERNAME` または CLI（`uv run --project backend python -m ticklab_server.team_cli set-default-owner <username>`）で明示指定します。
- **Hugging Face データセットの取得（Git LFS）**: Hugging Face Hub から `git clone` した場合は `git lfs pull` を実行するか `hf download` で取得し、`.parquet` / `.mp4` がポインタファイルのままにならないようにしてください。

---

## 環境変数

| 変数名 | 必須 / デフォルト値 | 説明 |
| :--- | :--- | :--- |
| `DATABASE_URL` | **必須** | PostgreSQL 接続 URL（`postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>`） |
| `TICKLAB_DATASETS_DIR` | `<repo>/data/datasets` | データセット格納ディレクトリ（相対パスはリポジトリルート基準） |
| `TICKLAB_CACHE_DIR` | `<repo>/data/.ticklab_cache` | 遅延生成されるカメラ用スプライトシートおよびバイナリテレメトリブロックのキャッシュディレクトリ |
| `TICKLAB_BACKEND_URL` | `http://127.0.0.1:8000` | Next.js の `/api/*` プロキシが転送する Backend の URL |
| `TICKLAB_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | 許可する CORS オリジン（Backend へ直接接続する場合のみ使用） |
| `NEXT_PUBLIC_API_URL` | `""`（同一オリジン `/api/*` プロキシ） | Frontend と Backend を別オリジンで直接接続する場合のみ指定 |
| `TICKLAB_DEV_AUTH_MODE` | `false` | ローカル開発専用のワンクリックログイン（`POST /api/auth/dev-login`、無効時は `404` を返却）を有効化（共有・本番環境では `false` 推奨） |
| `TICKLAB_ALLOW_REGISTRATION` | `true` | ログイン画面からの新規アカウント作成を許可するかどうか |
| `TICKLAB_SESSION_TTL_HOURS` | `168` | 通常ログインセッションの有効期限（時間、`1`〜`720`） |
| `TICKLAB_DEV_SESSION_TTL_HOURS` | `24` | 開発モードセッションの有効期限（時間、`1`〜`168`） |
| `TICKLAB_COOKIE_SECURE` | `auto` | セッション Cookie の `Secure` 属性制御（`auto` は HTTPS / `X-Forwarded-Proto: https` で `true`、HTTP では `false`） |
| `TICKLAB_DEFAULT_TEAM_AUTO_JOIN` | `false` | `true` の場合のみ、新規ユーザーを共有 `Default` チームへ `viewer` ロールで自動参加させる |
| `TICKLAB_INITIAL_OWNER_USERNAME` | `""` | 共有 `Default` チームのオーナー未設定時に `owner` を付与するユーザー名（大文字・小文字無視）を明示指定 |
| `TICKLAB_ALLOWED_DEV_ORIGINS` | `""` | `next dev` で追加許可するホスト名／IP のカンマ区切りリスト（ホストの LAN IP は自動検出） |

---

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

## 開発・テスト

テストの実行方法やコントリビュート手順については [CONTRIBUTING.md](./CONTRIBUTING.md) を参照してください。

```bash
cd backend && uv run python -m unittest discover -s tests
cd frontend && npx tsc --noEmit && npm run test && npm run build
cd frontend && npm run test:e2e
```

---

## ライセンス

**TickLab** 本体のソースコードは **[Apache License, Version 2.0](./LICENSE)** の下で公開されています（Copyright 2026 PaisyaluAI）。

### サードパーティコンポーネント

TickLab のアプリケーション本体は、公開された LeRobot v3.0+ データセット仕様に準拠してフルスクラッチで開発されています。リポジトリ内に直接配置しているサードパーティ製の汎用 UI コンポーネントは以下のとおりです：

- **`frontend/src/components/ui/`**（`accordion.tsx`、`alert-dialog.tsx`、`badge.tsx`、`button.tsx`、`checkbox.tsx`、`dialog.tsx`、`input.tsx`、`popover.tsx`、`progress.tsx`、`switch.tsx`、`tabs.tsx`、`tooltip.tsx`）および **`frontend/src/app/globals.css`** のベーステーマ CSS 変数:
  - **[shadcn/ui](https://ui.shadcn.com/)**（MIT License）により生成された標準 UI コンポーネント群です。
  - **[@base-ui/react](https://base-ui.com/)**（MIT License）、**[Tailwind CSS](https://tailwindcss.com/)**（MIT License）、**[class-variance-authority](https://cva.style/)**（Apache-2.0 License）、**[lucide-react](https://lucide.dev/)**（ISC License）をベースとしています。
