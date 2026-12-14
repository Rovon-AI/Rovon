# 環境構築・実行モード・環境変数

**ステータス**: 実装済み

---

## 1. 前提条件

- **PostgreSQL**: 稼働中のサーバー（DB・ユーザー作成済み。SQLite は非対応）
- **uv**: Python パッケージ管理（`backend/pyproject.toml` は `>=3.11,<3.14`、`backend/.python-version` は `3.12`）
- **Node.js & npm**: Node.js 22+（`22.12+` 推奨）

---

## 2. セットアップ手順

### 2.1 PostgreSQL と `.env` の設定

1. PostgreSQL にユーザーとデータベースを作成します（テーブル作成・マイグレーションはサーバー起動時に `init_db()` が自動実行します）。
2. リポジトリルートで `.env.example` を `.env` にコピーし、`DATABASE_URL` を設定します。
   - **スキーム必須**: SQLAlchemy + `psycopg` (v3) を使用するため、必ず `postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>` を指定してください（`postgresql://` や `postgres://` はエラーになります）。
   - **動的環境ロード**: `backend/src/rovon_server/database.py` の `load_env()` がリポジトリルートの `.env` を読み込みます（シェル環境変数が優先）。

### 2.2 依存インストールとビルド

```bash
# Backend 依存インストール
uv sync --project backend

# Frontend 依存インストール & 本番ビルド（frontend/dist/ を生成）
cd frontend
npm install
npm run build
cd ..
```

---

## 3. 実行モード

### 3.1 単一サーバーモード（標準・本番推奨）

FastAPI が `/api/*` とビルド済み `frontend/dist/` の両方を単一ポート（既定 `0.0.0.0:8000`）で配信します。

```bash
uv run --project backend rovon-server
# または:
uv run --project backend uvicorn rovon_server.main:app --host 0.0.0.0 --port 8000
```

- CLI オプション（`backend/src/rovon_server/cli.py`）: `--host`, `--port`, `--reload`

### 3.2 Frontend HMR 開発モード

UI 開発時は Backend を `:8000` で起動したまま、Vite dev サーバーを `:3000` で起動します。

```bash
cd frontend && npm run dev
```

`frontend/vite.config.ts` が `/api` へのリクエストを `ROVON_BACKEND_URL`（既定 `http://127.0.0.1:8000`）へプロキシします。

### 3.3 管理 CLI (`team_cli.py`)

`Default` チームのオーナーを後から指定・変更する場合に使用します（`backend/src/rovon_server/team_cli.py`）：

```bash
uv run --project backend python -m rovon_server.team_cli set-default-owner <username>
```

---

## 4. 環境変数リファレンス

`.env.example` および Backend / Frontend コードベースで参照される全環境変数です。

### 接続・サーバー・パス

| 変数名 | 必須 / 既定値 | 参照元 | 説明 |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | **必須** | `database.py` | PostgreSQL 接続 URL（`postgresql+psycopg://...`） |
| `ROVON_HOST` | `0.0.0.0` | `cli.py` | `rovon-server` CLI のバインドホスト |
| `ROVON_PORT` | `8000` | `cli.py` | `rovon-server` CLI のバインドポート |
| `ROVON_FRONTEND_DIST_DIR` | `frontend/dist` | `database.py` | FastAPI が配信するビルド済み Frontend ディレクトリ（相対パスはリポジトリルート基準） |
| `ROVON_ENABLE_DOCS` | `true` | `main.py` | `/docs`, `/redoc`, `/openapi.json` の公開有無（`false`/`0`/`no`/`off` で無効化） |
| `ROVON_DATASETS_DIR` | `data/datasets` | `database.py` | データセット格納ルート（相対パスはリポジトリルート基準） |
| `ROVON_CACHE_DIR` | `data/.rovon_cache` | `database.py` | 遅延生成スプライト・`TLB1` キャッシュルート |
| `ROVON_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | `main.py`, `auth.py` | カンマ区切り許可オリジン（CORS および CSRF Origin 検証に使用） |
| `ROVON_BACKEND_URL` | `http://127.0.0.1:8000` | `frontend/vite.config.ts` | Vite dev サーバーの `/api` プロキシ先 |
| `VITE_API_URL` | `""`（同一オリジン） | `frontend/src/lib/api.ts` | 分離オリジン構成時のみ指定する Backend URL |

### 認証・セッション・チーム

| 変数名 | 既定値 | 参照元 | 説明 |
| :--- | :--- | :--- | :--- |
| `ROVON_DEV_AUTH_MODE` | `false` | `auth.py` | ローカル開発用ワンクリックログイン（`POST /api/auth/dev-login`）有効化。無効時は 404 |
| `ROVON_ALLOW_REGISTRATION` | `true` | `auth.py` | ログイン画面からのセルフサービス新規登録の許可 |
| `ROVON_SESSION_TTL_HOURS` | `168` | `auth.py` | パスワードログインセッションの有効期間（時間、`1`–`720`） |
| `ROVON_DEV_SESSION_TTL_HOURS` | `24` | `auth.py` | Dev ログインセッションの有効期間（時間、`1`–`168`） |
| `ROVON_COOKIE_SECURE` | `auto` | `auth.py` | セッション Cookie の `Secure` 属性（`auto` / `true` / `false`） |
| `ROVON_DEFAULT_TEAM_AUTO_JOIN` | `false` | `teams.py`, `database.py` | `true` の場合、新規ユーザーを共有 `Default` チームへ `viewer` として自動参加 |
| `ROVON_INITIAL_OWNER_USERNAME` | `""` | `teams.py`, `database.py` | `Default` チームに Owner が未設定のとき、指定ユーザー名（大小文字非区別）を `owner` に設定 |
| `ROVON_DEFAULT_EPISODE_AUTO_LOCK` | `false` | `presence.py` | 新規共有チームおよび初期 `Default` チーム作成時の `episode_auto_lock` 既定値 |
