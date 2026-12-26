# Setup, Run Modes & Environment Variables

English | [日本語](./ja/setup-and-env.md)

**Status**: Implemented

---

## 1. Prerequisites

- **PostgreSQL**: Running PostgreSQL server with a created database and user (SQLite is not supported).
- **uv**: Python package/environment manager (`backend/pyproject.toml` requires `>=3.11,<3.14`; `backend/.python-version` pins `3.12`).
- **Node.js & npm**: Node.js 22+ (`22.12+` recommended).

---

## 2. Setup Steps

### 2.1 PostgreSQL & `.env`

1. Create a PostgreSQL user and database (tables and migrations are applied automatically on server startup by `init_db()`).
2. Copy `.env.example` to `.env` at the repository root and set `DATABASE_URL`:
   - **Required scheme**: Use `postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>` for SQLAlchemy + `psycopg` (v3). Using `postgresql://` or `postgres://` fails looking for `psycopg2`.
   - **Env loading**: `load_env()` in `backend/src/rovon_server/database.py` loads `<repo>/.env` without overriding variables already exported in your shell.

### 2.2 Install Dependencies & Build Frontend

```bash
# Install backend dependencies
uv sync --project backend

# Install frontend dependencies & build production SPA (outputs to frontend/dist/)
cd frontend
npm install
npm run build
cd ..
```

---

## 3. Run Modes

### 3.1 Single-Server Mode (Standard / Production)

FastAPI serves both `/api/*` and the built `frontend/dist/` bundle on a single port (default `0.0.0.0:8000`):

```bash
uv run --project backend rovon
# Equivalent explicit Uvicorn invocation:
uv run --project backend uvicorn rovon_server.main:app --host 0.0.0.0 --port 8000
```

- CLI options (`backend/src/rovon_server/cli.py`): `--host`, `--port`, `--reload`.

### 3.2 Frontend HMR Development Mode

Keep the Backend running on `:8000` and start the Vite dev server on `:3000`:

```bash
cd frontend && npm run dev
```

`frontend/vite.config.ts` proxies `/api/*` requests to `ROVON_BACKEND_URL` (default `http://127.0.0.1:8000`).

### 3.3 Admin CLI (`team_cli.py`)

Assign or update the owner of the shared `Default` team (`backend/src/rovon_server/team_cli.py`):

```bash
uv run --project backend python -m rovon_server.team_cli set-default-owner <username>
```

---

## 4. Environment Variable Reference

All environment variables referenced in `.env.example`, Backend, and Frontend:

### Connection, Server & Paths

| Variable | Required / Default | Referenced In | Description |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | **Required** | `database.py` | PostgreSQL connection URL (`postgresql+psycopg://...`) |
| `ROVON_HOST` | `0.0.0.0` | `cli.py` | Bind host for `rovon` CLI |
| `ROVON_PORT` | `8000` | `cli.py` | Bind port for `rovon` CLI |
| `ROVON_FRONTEND_DIST_DIR` | `frontend/dist` | `database.py` | Built frontend directory served by FastAPI (relative paths resolve from repo root) |
| `ROVON_ENABLE_DOCS` | `true` | `main.py` | Enable `/docs`, `/redoc`, and `/openapi.json` (`false`/`0`/`no`/`off` disables) |
| `ROVON_DATASETS_DIR` | `data/datasets` | `database.py` | Root directory for datasets (relative paths resolve from repo root) |
| `ROVON_CACHE_DIR` | `data/.rovon_cache` | `database.py` | Cache root for lazy-generated WebP sprite sheets and `TLB1` telemetry blocks |
| `ROVON_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | `main.py`, `auth.py` | Comma-separated allowed origins (used by CORS and CSRF origin checks) |
| `ROVON_BACKEND_URL` | `http://127.0.0.1:8000` | `frontend/vite.config.ts` | Backend target for Vite dev server `/api` proxy |
| `VITE_API_URL` | `""` (same-origin) | `frontend/src/lib/api.ts` | Direct backend URL override for split-origin builds only |

### Authentication, Sessions & Teams

| Variable | Default | Referenced In | Description |
| :--- | :--- | :--- | :--- |
| `ROVON_DEV_AUTH_MODE` | `false` | `auth.py` | Enable local dev-only one-click login (`POST /api/auth/dev-login`; returns `404` when disabled) |
| `ROVON_ALLOW_REGISTRATION` | `true` | `auth.py` | Allow self-service user registration on the login page |
| `ROVON_SESSION_TTL_HOURS` | `168` | `auth.py` | Password session lifetime in hours (`1`–`720`) |
| `ROVON_DEV_SESSION_TTL_HOURS` | `24` | `auth.py` | Dev Mode session lifetime in hours (`1`–`168`) |
| `ROVON_COOKIE_SECURE` | `auto` | `auth.py` | Cookie `Secure` flag (`auto` uses `true` on HTTPS / `X-Forwarded-Proto: https`) |
| `ROVON_DEFAULT_TEAM_AUTO_JOIN` | `false` | `teams.py`, `database.py` | When `true`, new users automatically join the shared `Default` team as `viewer` |
| `ROVON_INITIAL_OWNER_USERNAME` | `""` | `teams.py`, `database.py` | Designates the specified username (case-insensitive) as `Default` team `owner` when none is set |
| `ROVON_ALLOW_INVITE_LINKS` | `true` | `auth_security.py`, `team_invitations.py` | Enables shareable team invite links (`/invites#<token>`). Set `false` to enforce username-only mode server-wide |
| `ROVON_PUBLIC_BASE_URL` | `""` | `team_invitations.py` | Validated `http`/`https` origin (no path/query/fragment/credentials) for invite URLs; request `Host` headers are never trusted |
| `ROVON_INVITE_RETENTION_DAYS` | `30` | `team_invitations.py`, `main.py` | Days (`1`–`365`) to keep expired/revoked/exhausted invite records before startup auto-sweep (audit logs remain intact) |
| `ROVON_SECRET_KEY` | Auto-generated file (`data/.rovon_secret_key`) | `hf_crypto.py`, `invite_crypto.py` | Master key for encrypting per-user HF tokens and reusable team invite link tokens. **Must be set to the same value on every App server** in multi-server deployments |

### Object Storage (Optional S3-Compatible Mode)

Install the optional dependency before enabling `ROVON_STORAGE_BACKEND=s3`:

```bash
uv sync --project backend --extra s3
# or with pip:
pip install "rovon[s3]"
```

| Variable | Default | Referenced In | Description |
| :--- | :--- | :--- | :--- |
| `ROVON_STORAGE_BACKEND` | `local` | `storage_backend.py` | `local` (default filesystem) or `s3` (S3, R2, MinIO, SeaweedFS, custom) |
| `ROVON_S3_PROVIDER` | `s3` | `storage_s3_profiles.py` | Provider preset: `s3`, `r2`, `minio`, `seaweedfs`, or `custom` |
| `ROVON_S3_BUCKET` | *(required for `s3`)* | `storage_s3_profiles.py` | Target bucket name |
| `ROVON_S3_PREFIX` | `""` | `storage_s3_profiles.py` | Optional key prefix (leading/trailing slashes are normalized) |
| `ROVON_S3_ENDPOINT_URL` | *(required for `r2`, `minio`, `seaweedfs`)* | `storage_s3_profiles.py` | Internal S3 API endpoint used by the backend |
| `ROVON_S3_PUBLIC_ENDPOINT_URL` | Same as `ROVON_S3_ENDPOINT_URL` | `storage_s3_profiles.py` | Public endpoint used by a separate client solely to sign browser-facing Presigned URLs (essential for Docker-internal SeaweedFS/MinIO) |
| `ROVON_S3_REGION` | `auto` (`r2`), `us-east-1` (`minio`/`seaweedfs`) | `storage_s3_profiles.py` | Signing region (falls back to `AWS_DEFAULT_REGION`) |
| `ROVON_S3_ACCESS_KEY_ID` | *(IAM / env default)* | `storage_s3_profiles.py` | S3 access key ID (optional when using IAM roles) |
| `ROVON_S3_SECRET_ACCESS_KEY` | *(IAM / env default)* | `storage_s3_profiles.py` | S3 secret access key |
| `ROVON_S3_SESSION_TOKEN` | `""` | `storage_s3_profiles.py` | Optional temporary session token |
| `ROVON_S3_ADDRESSING_STYLE` | `virtual` (`s3`), `path` (others) | `storage_s3_profiles.py` | `virtual`, `path`, or `auto` |
| `ROVON_MEDIA_DELIVERY_MODE` | `presigned` | `storage_s3_profiles.py`, `media_router.py` | `presigned` (`302` redirect to signed URL) or `proxy` (Range `206` streaming through FastAPI) |
| `ROVON_S3_PRESIGN_TTL_SECONDS` | `900` | `storage_s3_profiles.py` | Presigned URL expiry in seconds (`60`–`86400`) |
| `ROVON_OBJECT_CACHE_MAX_BYTES` | `5368709120` (5 GiB) | `storage_s3_profiles.py`, `storage_object_cache.py` | Per-server LRU disk cache limit under `ROVON_CACHE_DIR/objects/` (`0` disables persistent object caching) |

---

## 5. Migrating from Local Storage to S3 / R2 / MinIO / SeaweedFS

Because `local` and `s3` share the exact same relative key layout (`<team_id>/<dataset_id>/...`), no dedicated migration CLI is required:

1. Copy the contents of `data/datasets/` into your bucket/prefix using `aws s3 sync` or `rclone copy`.
2. **Keep and migrate your existing PostgreSQL database** — startup local scanning (`scan_datasets()`) is disabled in `s3` mode, so pointing to a brand-new empty DB will show no datasets even after files are copied.
3. Datasets registered via `import-local` with `mode="link"` live outside `data/datasets/` and **will be skipped** by a folder sync. Move them inside `data/datasets/` before syncing or re-import them using `mode="copy"` after switching.
4. Set `ROVON_STORAGE_BACKEND=s3` and provider variables in `.env` (plus identical `ROVON_SECRET_KEY` on all App servers) and restart.

### Operational Notes

- **CORS for split-origin `presigned` delivery**: When `VITE_API_URL` is set (`crossOrigin="use-credentials"`), bucket CORS **cannot** use `AllowedOrigins: ["*"]`. Explicitly allow your frontend origin with `Access-Control-Allow-Credentials: true`, permit the `Range` request header, and expose `Content-Range`, `Accept-Ranges`, `Content-Length`, and `ETag` (or use `ROVON_MEDIA_DELIVERY_MODE=proxy`).
- **Storage summary accounting**: `datasets.storage_bytes` reflects measured/imported file bytes only and may differ from cloud bucket billing (incomplete multipart uploads, versioning) or local server caches (`ROVON_CACHE_DIR`). Temporary export ZIPs under `<prefix>/_exports/` are tracked separately in `export_jobs.artifact_size`.
- **Lifecycle rule for `_exports/`**: Configure a bucket lifecycle expiration rule (e.g., 1–3 days) on `<prefix>/_exports/` as a safety net alongside Rovon's TTL cleanup.
- **Cache clear scope**: `POST /api/storage/cache/clear` clears only the local preview cache on the **single App server instance** that handles the request.

## 6. Team Invite Links & Blacklist Migration

On startup, `init_db()` automatically:
- Creates the new `team_invitations` and `team_bans` tables via `Base.metadata.create_all()`.
- Adds `teams.allow_invite_links BOOLEAN NOT NULL DEFAULT TRUE` idempotently to existing PostgreSQL databases via `ensure_team_schema_migrations()`.

Security notes:
- Invite URLs use fragment tokens (`/invites#<token>`) and `POST /api/invites/preview` / `POST /api/invites/accept` so tokens never appear in server/proxy access logs or query strings.
- Only team `owner` and `admin` roles may create or decrypt/copy invite links (`custom` roles with `can_manage_members` can still inspect and revoke active links).
- Reusable invite link copy storage reuses `ROVON_SECRET_KEY` (domain-separated HKDF-SHA256 + AES-256-GCM with `(team_id, invite_id)` AAD). **Set the same `ROVON_SECRET_KEY` across all App servers** in multi-instance deployments; rotating the key disables re-copy for existing rows (`409`) without breaking SHA-256 hash-based redemption.
