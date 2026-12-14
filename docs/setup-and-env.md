# Setup, Run Modes & Environment Variables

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
uv run --project backend rovon-server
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
| `ROVON_HOST` | `0.0.0.0` | `cli.py` | Bind host for `rovon-server` CLI |
| `ROVON_PORT` | `8000` | `cli.py` | Bind port for `rovon-server` CLI |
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
| `ROVON_DEFAULT_EPISODE_AUTO_LOCK` | `false` | `presence.py` | Default `episode_auto_lock` value for newly created shared teams and initial `Default` team creation |
