<p align="center">
  <img src="./docs/images/rovon-logo.png" alt="Rovon" width="560" />
</p>

# Rovon

[English](./README.md) | 日本語

**Rovon** は、**Rovon-AI**（`Rovon-AI/rovon`）が開発する異種ロボット・フィジカル AI 向けデータセット統合閲覧・キュレーションプラットフォームです。
ローカルの **LeRobot v3.0+** データセットの高速インデックス化、マルチカメラ動画の 60fps 同期再生、時系列波形グラフ表示、および非破壊でのデータセット編集・エクスポートを提供します。

---

## 主な機能

- **LeRobot v3.0+ 参照分離ローダー**: `lerobot` 本体や `torch` に依存せず、標準の Parquet / MP4 / JSON ファイル仕様のみでメタデータ・時系列データ・結合済みカメラ動画を直接読み取ります。
- **PostgreSQL による 2 層非破壊キュレーション**: 原盤データと編集結果（Trim / Split / Merge / 論理削除）を分離して管理します。データセットの再スキャンを実行しても、既存の編集状態や履歴は失われません。
- **ゼロレイテンシ切り替え & 60fps 同期再生**:
  - 単一ブートストラップリクエスト・PostgreSQL 側の SQL 集計・200 件単位のページング取得・近傍先読み・サイドバー仮想スクロール（$O(1)$ DOM）により、1,000〜10 万エピソード規模でも初期表示と矢印キー長押し操作を軽快に保ちます。
  - 100 エピソード単位の遅延生成・ディスクキャッシュ付き WebP スプライトシート（`10×10`）と `TLB1` バイナリテレメトリブロック、高速キーフレームフォールバック、React 再描画なしの直接 `<canvas>` / `uPlot` 更新（`SpritePreviewStore`, `TelemetryBlockStore`）、および即時 Task メタデータ追従（`InspectorPane`）を組み合わせ、長押し高速移動中のプレビュー・波形・タスク表示と `preload="metadata"` 動画再生を滑らかに両立します。
- **認証画面 & 開発用モード**: PostgreSQL セッション管理（`HttpOnly` Cookie、`scrypt` パスワードハッシュ、半角英数字 5〜20 文字・記号不可ポリシー、**設定 → アカウント** からの 2 段階確認・パスワード再入力付きアカウント完全物理削除、`ROVON_DEV_AUTH_MODE=true` 時のみ有効になるローカル開発専用モード）を搭載しています。
- **チームワークスペース & 柔軟な権限管理（RBAC + 個別権限）**: すべてのデータセットがチームに所属する統一 `Team → Dataset` モデルを採用。登録時の `Personal` チーム自動作成、共有 `Default` チームへの自動移行、ユーザー名指定でのメンバー追加、4 段階ロール（`owner` / `admin` / `editor` / `viewer`）＋ `custom` ロールとメンバー単位の個別権限オーバーライド（`can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`）、データセットのチーム間移動、シンボリックリンク先を消さない安全削除、および REST・動画・スプライト・`TLB1`・SSE・エクスポート全 API の認可保護を備えています。
- **リアルタイム共同プレゼンス & ハイブリッド競合制御**: エピソード一覧・データセット一覧・スタジオヘッダーの参加者ポップオーバー（クリックで該当エピソードへジャンプ）でアクティブメンバーをリアルタイム表示。通常時は入力中ドラフトを保護しつつ保存衝突時（409）の差分比較・選択モーダル（最新採用 / 自分の変更で上書き / 競合履歴スキップ）と `Updated by` 表示を提供し、チーム設定（`Teams → General`）から **エピソード自動ロック**（リース TTL `45秒` / ハートビート `15秒`、一時停止中のみの無操作自動解除 `150秒 + 30秒` 警告、同一ユーザー別タブ自動引き継ぎ、Owner/Admin 強制解除）を有効化できます。
- **マルチページワークスペース ＆ レスポンシブ 3 ペイン解析スタジオ**（PC 3 ペイン表示 ＆ モバイル／タブレット向けドロワー対応）:
  - **ワークスペース ＆ 設定画面**: `Home`（最近開いたデータセット・オンボーディング）、`Datasets`（検索・ソート対応カタログ）、`Teams`（メンバー管理・RBAC 詳細権限・データセット移動）、および `Settings`（公開プロフィール＆アバター、ユーザー名・パスワード変更、Light/Dark/System テーマ切替・日英言語切替・再生既定値・チームスコープのストレージとキャッシュ管理・アカウント削除）を備えたマルチページ構成。
  - **ヘッダー（Curation Studio）**: データセット一覧／チームへのパンくずリンク、閲覧専用バッジ、Undo / Redo（最大 30 世代）、再スキャン、キーボードショートカット一覧、再生・テーマ設定（自動再生・削除済み表示・削除確認）、アカウント・ログアウトメニュー。
  - **左ペイン（エピソード一覧 ＆ インポート）**: LeRobot v3.0+ ZIP アーカイブのアップロード取り込み（セキュリティ検証・自動インデックス化対応）、編集済み ZIP エクスポート、即時検索、複数エピソードの選択統合（Merge）。
  - **中央ペイン（カメラビュー ＆ タイムライン）**: カメラ台数に応じた動的グリッド表示、再生位置に連動した全次元のリアルタイム数値表示（`All` / `Graph` 切替対応）と複数軸のチェックボックス選択による同時プロットに対応した折りたたみ式時系列波形グラフ（`observation.state` / `action` 重畳、クリック／ドラッグシーク対応）、タイムライン上のワンクリック編集アイコン（前方カット・後方カット・分割・リセット）、倍速切替（`0.5x / 1x / 1.5x / 2x`）・コマ送り。
  - **右ペイン（インスペクタ、初期状態は閉じ・ヘッダーから開閉）**: `Overview`（タスク確認・論理削除/復元・カメラおよび次元情報・折りたたみ式 Parquet スキーマ）と `Edit`（数値指定 Trim・タスク指示文編集・分割・結合クリップの並び替え/切り離し）。
- **フレーム厳密な LeRobot v3.0+ ZIP エクスポート**:
  - 有効な編集結果のみを対象に、Parquet 行と MP4 フレームをフレームずれなく連結再構築し、`episode_index`・`frame_index`・`timestamp`・`meta/tasks.parquet` を再採番したクリーンなデータセット ZIP を出力します。
  - キーフレーム seek と提示タイムスタンプ基準のフレーム選択、カメラ単位の並列再エンコードにより、出力フレーム数に比例した時間でエクスポートします。

---

## ディレクトリ構成

```text
Rovon/
├── README.md                 # 英語版ドキュメント
├── README.ja.md              # 日本語版ドキュメント
├── CONTRIBUTING.md           # 開発・コントリビュートガイド
├── LICENSE                   # Apache License 2.0
├── .env.example              # 環境変数テンプレート
├── docs/                     # 設計・アーキテクチャ・API ドキュメント（英語 & docs/ja/ 日本語版）および画像
├── backend/                  # FastAPI バックエンド（API + 静的 SPA 配信）・PostgreSQL ORM・LeRobot I/O
├── frontend/                 # Vite + React 19 + React Router SPA フロントエンド UI（frontend/dist/ へ出力）
├── scripts/                  # スクリプト
└── data/datasets/            # データセット格納ディレクトリ（Git 管理対象外）
```

---

## 動作要件

- **PostgreSQL**（起動済みのサーバーと作成済みのデータベース・接続ユーザー）
- **uv**（Python パッケージ & 環境マネージャ、Python 3.11–3.13 / Backend は `.python-version` で `3.12` を指定）
- **Node.js** 22 以上（22.12 以降推奨） & **npm**

---

## クイックスタート

特記がない限り、コマンドは `Rovon/` ディレクトリ直下で実行してください（パスはスクリプト自身の位置を基準に実行時解決されるため、別ディレクトリから実行しても動作します）。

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
  docker run -d --name rovon-postgres \
    -e POSTGRES_USER=rovon \
    -e POSTGRES_PASSWORD=your_password \
    -e POSTGRES_DB=rovon \
    -p 5432:5432 \
    -v rovon_pgdata:/var/lib/postgresql/data \
    postgres:16
  ```
  ※ Docker で起動した場合はユーザー・DB も同時に作成されるため、次の **1-2** はスキップできます。

#### 1-2. ユーザーとデータベースの作成

OS へ直接インストールした場合は、`psql` に接続して Rovon 用のユーザーとデータベースを作成します（テーブル自体はサーバー起動時に自動作成されます）。

```bash
# Ubuntu / Debian の場合
sudo -u postgres psql

# macOS (Homebrew) / Windows の場合
psql postgres
```

`psql` プロンプト上で以下を実行します（`'your_password'` は任意のパスワードに変更してください）：

```sql
CREATE USER rovon WITH PASSWORD 'your_password';
CREATE DATABASE rovon OWNER rovon;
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
  DATABASE_URL=postgresql+psycopg://rovon:your_password@localhost:5432/rovon
  ```

### 2. Backend 依存パッケージのインストール

```bash
uv sync --project backend
```

### 3. Frontend UI のビルド

```bash
cd frontend
npm install
npm run build
cd ..
```

静的 SPA バンドルが `frontend/dist/` へ生成されます。

### 4. Rovon サーバーの起動

```bash
# FastAPI を起動（ポート 8000 で /api/* とビルド済み Frontend UI の両方を配信）
uv run --project backend rovon-server

# uvicorn を直接指定する場合:
uv run --project backend uvicorn rovon_server.main:app --host 0.0.0.0 --port 8000
```

FastAPI はデフォルトで `0.0.0.0:8000` で待ち受け、静的 UI（`frontend/dist/`）と `/api/*` API の両方を単一オリジン・単一ポートで配信します。同一ネットワーク内の PC から `http://<サーバIP>:8000` をそのまま開け、プロキシ層や CORS 設定なしで動作します（外部公開が必要なポートは `8000` 番のみです）。

#### Frontend UI 開発モード（ホットリロード / HMR）

フロントエンドの UI を編集しながら開発する場合は、Backend（`:8000`）を起動した状態で Vite 開発サーバー（`:3000`、`/api/*` を `ROVON_BACKEND_URL` デフォルト `http://127.0.0.1:8000` へ転送）を起動します：

```bash
cd frontend
npm run dev
```

### 5. アクセス URL

| 画面 / API | ローカル PC | 社内 LAN / 共有サーバー | 備考 |
| :--- | :--- | :--- | :--- |
| **Rovon Web 画面** | `http://localhost:8000` | `http://<サーバIP>:8000` | FastAPI が直接配信するメイン 3 ペイン画面（ポート `8000` のみ開放） |
| **Backend API ドキュメント (Swagger UI)** | `http://localhost:8000/docs` | `http://<サーバIP>:8000/docs` | 全 REST API 仕様を確認可能（`ROVON_ENABLE_DOCS=false` で無効化可） |
| **Backend ヘルスチェック** | `http://localhost:8000/health` | `http://<サーバIP>:8000/health` | `{"status": "ok"}` を返却 |
| **Frontend 開発サーバー (HMR 専用)** | `http://localhost:3000` | `http://<サーバIP>:3000` | `npm run dev` 起動時のみ使用 |

- **運用中のデータセット更新とチーム別ディレクトリ分離**: インポートしたデータセットはチーム単位の UUID パス（`./data/datasets/<team_id>/<dataset_id>`）へ分離保存されるため、個人・チーム・共有ワークスペースで同名データセットを衝突や他チーム存在漏洩なく独立して管理できます。`./data/datasets/` 配下の追加・削除・更新も **サーバー再起動は不要** で、ヘッダー右上の **Rescan** ボタン（または `POST /api/scan?team_id=...`）で即時リフレッシュされます。
- **既存 DB への自動マイグレーションと Default チーム運用**: 既存の PostgreSQL DB を使用している場合でも、サーバー起動時に `teams` / `team_members` テーブル作成、共有 `Default` チーム作成、既存データセットの移行、および既存ユーザーの `Personal` チーム作成が自動実行されます。新規登録ユーザーは原則 `Personal` チームから開始し、`Default` チームには自動参加しません（`ROVON_DEFAULT_TEAM_AUTO_JOIN=true` 指定時のみ `viewer` 権限で自動参加）。`Default` チームのオーナーは環境変数 `ROVON_INITIAL_OWNER_USERNAME` または CLI（`uv run --project backend python -m rovon_server.team_cli set-default-owner <username>`）で明示指定します。
- **Hugging Face データセットの取得（Git LFS）**: Hugging Face Hub から `git clone` した場合は `git lfs pull` を実行するか `hf download` で取得し、`.parquet` / `.mp4` がポインタファイルのままにならないようにしてください。

---

## 環境変数

| 変数名 | 必須 / デフォルト値 | 説明 |
| :--- | :--- | :--- |
| `DATABASE_URL` | **必須** | PostgreSQL 接続 URL（`postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>`） |
| `ROVON_HOST` | `0.0.0.0` | `rovon-server` CLI の待ち受けホスト |
| `ROVON_PORT` | `8000` | `rovon-server` CLI の待ち受けポート |
| `ROVON_FRONTEND_DIST_DIR` | `<repo>/frontend/dist` | FastAPI が配信するビルド済みフロントエンドディレクトリ（相対パスはリポジトリルート基準） |
| `ROVON_ENABLE_DOCS` | `true` | Swagger UI（`/docs`）・ReDoc（`/redoc`）・`/openapi.json` を公開するかどうか（`false` で無効化） |
| `ROVON_DATASETS_DIR` | `<repo>/data/datasets` | データセット格納ディレクトリ（相対パスはリポジトリルート基準） |
| `ROVON_CACHE_DIR` | `<repo>/data/.rovon_cache` | 遅延生成されるカメラ用スプライトシートおよびバイナリテレメトリブロックのキャッシュディレクトリ |
| `ROVON_BACKEND_URL` | `http://127.0.0.1:8000` | Vite 開発サーバーの `/api` プロキシ先 Backend URL（UI 開発 HMR 時のみ使用） |
| `ROVON_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | 許可する CORS オリジン（Vite 開発 HMR や別オリジン構成時のみ使用） |
| `VITE_API_URL` | `""`（同一オリジン `/api/*`） | Frontend ビルドを別オリジンの Backend へ直接接続する場合のみ指定 |
| `ROVON_DEV_AUTH_MODE` | `false` | ローカル開発専用のワンクリックログイン（`POST /api/auth/dev-login`、無効時は `404` を返却）を有効化（共有・本番環境では `false` 推奨） |
| `ROVON_ALLOW_REGISTRATION` | `true` | ログイン画面からの新規アカウント作成を許可するかどうか |
| `ROVON_SESSION_TTL_HOURS` | `168` | 通常ログインセッションの有効期限（時間、`1`〜`720`） |
| `ROVON_DEV_SESSION_TTL_HOURS` | `24` | 開発モードセッションの有効期限（時間、`1`〜`168`） |
| `ROVON_COOKIE_SECURE` | `auto` | セッション Cookie の `Secure` 属性制御（`auto` は HTTPS / `X-Forwarded-Proto: https` で `true`、HTTP では `false`） |
| `ROVON_DEFAULT_TEAM_AUTO_JOIN` | `false` | `true` の場合のみ、新規ユーザーを共有 `Default` チームへ `viewer` ロールで自動参加させる |
| `ROVON_INITIAL_OWNER_USERNAME` | `""` | 共有 `Default` チームのオーナー未設定時に `owner` を付与するユーザー名（大文字・小文字無視）を明示指定 |
| `ROVON_DEFAULT_EPISODE_AUTO_LOCK` | `false` | 新規作成される共有チーム（および初回 `Default` チーム）の `episode_auto_lock` 既定値 |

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
cd backend && uv run ruff check src tests && uv run python -m unittest discover -s tests
cd frontend && npm run lint && npx tsc --noEmit && npm run test && npm run build
cd frontend && npm run test:e2e
bash scripts/run_fullstack_e2e.sh
```

---

## ライセンス

**Rovon** 本体のソースコードは **[Apache License, Version 2.0](./LICENSE)** の下で公開されています（Copyright 2026 Rovon-AI）。

### サードパーティコンポーネント

Rovon のアプリケーション本体は、公開された LeRobot v3.0+ データセット仕様に準拠してフルスクラッチで開発されています。リポジトリ内に直接配置しているサードパーティ製の汎用 UI コンポーネントは以下のとおりです：

- **`frontend/src/components/ui/`**（`accordion.tsx`、`alert-dialog.tsx`、`badge.tsx`、`button.tsx`、`checkbox.tsx`、`dialog.tsx`、`input.tsx`、`popover.tsx`、`progress.tsx`、`switch.tsx`、`tabs.tsx`、`tooltip.tsx`）および **`frontend/src/styles/globals.css`** のベーステーマ CSS 変数:
  - **[shadcn/ui](https://ui.shadcn.com/)**（MIT License）により生成された標準 UI コンポーネント群です。
  - **[@base-ui/react](https://base-ui.com/)**（MIT License）、**[Tailwind CSS](https://tailwindcss.com/)**（MIT License）、**[class-variance-authority](https://cva.style/)**（Apache-2.0 License）、**[lucide-react](https://lucide.dev/)**（ISC License）をベースとしています。
