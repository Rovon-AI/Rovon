<p align="center">
  <img src="./docs/images/rovon-logo.png" alt="Rovon" width="560" />
</p>

# Rovon

English | [日本語](./README.ja.md)

**Rovon** is a unified dataset inspection and curation platform for heterogeneous robotics and physical AI, developed by **Rovon-AI** (`Rovon-AI/rovon`).
It provides fast indexing for local **LeRobot v3.0+** datasets, 60fps synchronized multi-camera video playback, interactive time-series telemetry visualization, and non-destructive dataset curation and export.

---

## Key Features

- **Reference-Separated LeRobot v3.0+ Loader**: Reads metadata, time-series data, and concatenated camera MP4 shards directly using standard Parquet, MP4, and JSON specifications—without depending on `lerobot` or `torch`.
- **Two-Layer Non-Destructive Curation on PostgreSQL**: Separates immutable source episode metadata from curated edit states (Trim / Split / Merge / Soft Delete). Re-scanning datasets preserves all existing edits and history.
- **Zero-Latency Switching & 60fps Synchronized Playback**:
  - Loads workspace datasets and paginated episode slices (`200` per page) in a single bootstrap request with SQL-aggregated dataset counts, virtualized sidebar rendering, and neighbor prefetching—keeping DOM size constant and arrow-key navigation responsive even at 10,000–100,000 episodes.
  - Combines lazy-generated, disk-cached `10×10` WebP sprite sheets and `TLB1` binary telemetry blocks (`100` source episodes per block) with fast-keyframe fallback, zero-rerender `<canvas>` / `uPlot` updates (`SpritePreviewStore`, `TelemetryBlockStore`), and instant task metadata syncing (`InspectorPane`), plus `preload="metadata"` video reuse and multi-clip synchronization barriers for seamless scrubbing and playback.
- **Authentication Gate & Dev Mode**: PostgreSQL-backed session authentication (`HttpOnly` cookies, `scrypt` password hashing, strict 5–20 half-width alphanumeric passwords, permanent physical account deletion with two-step confirmation and password re-authentication under **Settings → Account**, and an opt-in local-only Dev Mode via `ROVON_DEV_AUTH_MODE=true`).
- **Team Workspaces & Granular RBAC**: Unified `Team → Dataset` workspace model with automatic `Personal` workspaces per user, a shared `Default` team for existing datasets, team switching, direct member management by username, 4 base roles (`owner` / `admin` / `editor` / `viewer`) plus `custom` and per-member permission overrides (`can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`), dataset moving across teams, symlink-safe dataset deletion, and full backend authorization across REST, media, sprite, `TLB1`, SSE, and export endpoints.
- **Real-Time Multi-User Presence & Hybrid Conflict Control**: Live collaborator avatars on episode rows, datasets catalog, and Studio header popover (with jump-to-episode), draft protection against remote SSE updates, optional 409 diff-comparison modal (adopt latest / overwrite / skip history conflict), `Updated by` episode attribution, and an optional per-team **Auto Episode Lock** mode (`Teams → General`) featuring first-come lease TTL (`45s`, `15s` heartbeat), paused-only idle release (`150s + 30s` countdown), same-user multi-tab takeover, and Owner/Admin force-unlock.
- **Multi-Page Workspace & Responsive 3-Pane Robotics Inspection Studio** (Desktop 3-pane layout & mobile/tablet slide-over drawers):
  - **Workspace & Settings Pages**: Multi-page navigation across `Home` (recent datasets & interactive onboarding), `Datasets` (searchable/sortable catalog), `Teams` (member management, granular RBAC permissions, dataset transfer), and `Settings` (public profile & avatar, username & password changes, Light/Dark/System theme, Japanese/English language selector, playback defaults, team-scoped Storage & Cache management, account deletion).
  - **Header (Curation Studio)**: Back-to-datasets / team breadcrumbs, read-only role badge, Undo / Redo (up to 30 steps), dataset rescan, keyboard shortcut reference, quick playback/theme settings (autoplay on select, show deleted episodes, delete confirmation), and account/logout menu.
  - **Left Pane (Episode List & Import)**: LeRobot v3.0+ ZIP archive upload import (with archive security validation and automatic indexing), clean ZIP export, instant search filter, and multi-episode selection for merging.
  - **Center Pane (Camera Grid & Timeline)**: Dynamic multi-camera grid layout, collapsible multi-axis time-series waveform graph overlaying `observation.state` and `action` with live per-dimension playhead readouts (`All` / `Graph` scope toggle, checkbox axis selector, and click/drag seeking), one-click timeline edit icons (Trim In, Trim Out, Split, Reset), playback speed control (`0.5x / 1x / 1.5x / 2x`), and frame stepping.
  - **Right Pane (Inspector, closed by default — toggleable from the header)**: `Overview` (task text, soft delete/restore, camera and feature dimensions, collapsible Parquet schema) and `Edit` (exact-frame Trim, task editing, Split, and merged clip reordering/unmerging).
- **Frame-Exact LeRobot v3.0+ ZIP Export**:
  - Reconstructs Parquet rows and MP4 video frames with zero frame drift across active curated clips, re-indexing `episode_index`, `frame_index`, `timestamp`, and `meta/tasks.parquet` into a clean LeRobot v3.0+ ZIP archive.
  - Uses keyframe seeking with presentation-timestamp frame selection and per-camera parallel re-encoding so export time scales linearly with output frame count.

---

## Directory Structure

```text
Rovon/
├── README.md                 # English documentation
├── README.ja.md              # Japanese documentation
├── CONTRIBUTING.md           # Contribution & architecture guide
├── LICENSE                   # Apache License 2.0
├── .env.example              # Environment variable template
├── docs/                     # Architecture, schema, API, and design docs (EN & JA under docs/ja/) + images
├── backend/                  # FastAPI backend (API + static SPA serving), PostgreSQL ORM, and LeRobot I/O
├── frontend/                 # Vite + React 19 + React Router SPA frontend UI (builds to frontend/dist/)
├── scripts/                  # Script
└── data/datasets/            # Local datasets directory (ignored by Git)
```

---

## Prerequisites

- **PostgreSQL** (running server with a created database and user)
- **uv** (Python package & environment manager, Python 3.11–3.13; Backend pins `3.12` via `.python-version`)
- **Node.js** 22+ (`22.12+` recommended) & **npm**

---

## Quick Start

Unless noted otherwise, run commands from the `Rovon/` repository root (paths are resolved relative to script locations and also work when invoked from other directories).

### 1. Set Up PostgreSQL and `DATABASE_URL`

#### 1-1. Install and Start PostgreSQL

If PostgreSQL is not installed yet, install and start it for your OS:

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
  *Note: If `psql` is not found, add `$(brew --prefix postgresql@16)/bin` to your `PATH`.*
- **Windows**:
  Install via the [official PostgreSQL installer](https://www.postgresql.org/download/windows/) or `winget`:
  ```powershell
  winget install PostgreSQL.PostgreSQL.16
  ```
- **Docker (alternative to local installation)**:
  ```bash
  docker run -d --name rovon-postgres \
    -e POSTGRES_USER=rovon \
    -e POSTGRES_PASSWORD=your_password \
    -e POSTGRES_DB=rovon \
    -p 5432:5432 \
    -v rovon_pgdata:/var/lib/postgresql/data \
    postgres:16
  ```
  *If using Docker, the user and database are created automatically, so you can skip step **1-2**.*

#### 1-2. Create User and Database

For local installations, connect with `psql` and create the Rovon user and database (tables are created automatically when the backend starts):

```bash
# Ubuntu / Debian
sudo -u postgres psql

# macOS (Homebrew) / Windows
psql postgres
```

Run the following SQL commands in `psql` (replace `'your_password'` with a strong password):

```sql
CREATE USER rovon WITH PASSWORD 'your_password';
CREATE DATABASE rovon OWNER rovon;
\q
```

#### 1-3. Configure `.env` and `DATABASE_URL`

The backend automatically loads `.env` from the repository root on startup (shell environment variables take precedence). Copy [`.env.example`](./.env.example) to `.env` (ignored by Git) and configure `DATABASE_URL`:

```bash
cp .env.example .env
```

```text
DATABASE_URL=postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>
```

- **Always use the `postgresql+psycopg://` scheme**: SQLAlchemy uses `psycopg` (v3). Using `postgresql://` or `postgres://` will fail looking for `psycopg2`.
- **URL-encode reserved characters in passwords** (`%`, `@`, `:`, `/`, `?`, `#`, `&`, `+`, etc.):
  ```bash
  python3 -c "from urllib.parse import quote_plus; print(quote_plus('p@ss#word'))"
  ```
- **Example `.env`**:
  ```dotenv
  DATABASE_URL=postgresql+psycopg://rovon:your_password@localhost:5432/rovon
  ```

### 2. Install Backend Dependencies

```bash
uv sync --project backend
```

### 3. Build the Frontend UI

```bash
cd frontend
npm install
npm run build
cd ..
```

This builds the static SPA bundle into `frontend/dist/`.

### 4. Start the Rovon Server

```bash
# Start FastAPI (serves both /api/* and the built frontend UI on port 8000)
uv run --project backend rovon-server

# Equivalent explicit Uvicorn command:
uv run --project backend uvicorn rovon_server.main:app --host 0.0.0.0 --port 8000
```

FastAPI listens on `0.0.0.0:8000` by default and serves both the static UI (`frontend/dist/`) and all `/api/*` endpoints from a single origin and port. Other machines on the same network can open `http://<server-ip>:8000` directly without CORS or proxy overhead (only port `8000` needs to be exposed).

#### Frontend UI Development Mode (Hot Reload / HMR)

When actively editing the frontend UI, keep the Backend running on `:8000` and start the Vite dev server on `:3000` (which proxies `/api/*` to `ROVON_BACKEND_URL`, default `http://127.0.0.1:8000`):

```bash
cd frontend
npm run dev
```

### 5. Access URLs

| Interface / API | Local Machine | LAN / Shared Server | Notes |
| :--- | :--- | :--- | :--- |
| **Rovon Web UI** | `http://localhost:8000` | `http://<server-ip>:8000` | Main 3-pane UI served directly by FastAPI (only port `8000` needed) |
| **Backend API Docs (Swagger UI)** | `http://localhost:8000/docs` | `http://<server-ip>:8000/docs` | Full REST API reference (set `ROVON_ENABLE_DOCS=false` to disable) |
| **Backend Health Check** | `http://localhost:8000/health` | `http://<server-ip>:8000/health` | Returns `{"status": "ok"}` |
| **Frontend Dev Server (HMR only)** | `http://localhost:3000` | `http://<server-ip>:3000` | Optional hot-reload dev server via `npm run dev` |

- **Live Dataset Updates & Team-Scoped Storage**: Imported datasets are stored in isolated per-team UUID paths (`./data/datasets/<team_id>/<dataset_id>`), so Personal, shared, and Default teams can independently import datasets with the same name without conflicts or cross-team existence leaks. Adding, removing, or updating datasets under `./data/datasets/` **does not require a server restart**—click **Rescan** in the top-right header (or call `POST /api/scan?team_id=...`) to refresh immediately.
- **Schema Auto-Migration & Default Team Governance**: Existing PostgreSQL databases automatically migrate on server startup—creating `teams` and `team_members`, creating the shared `Default` team, assigning existing `datasets` to `Default`, and provisioning a `Personal` workspace for existing users. Newly registered users start on their `Personal` team and do **not** auto-join `Default` unless `ROVON_DEFAULT_TEAM_AUTO_JOIN=true` (which grants `viewer` access only). Designate the `Default` team owner explicitly via `ROVON_INITIAL_OWNER_USERNAME` or `uv run --project backend python -m rovon_server.team_cli set-default-owner <username>`.
- **Fetching Hugging Face Datasets (Git LFS)**: If you `git clone` a dataset from Hugging Face Hub, run `git lfs pull` inside the dataset directory (or use `hf download`) so `.parquet` and `.mp4` files are not left as Git LFS pointers.

---

## Environment Variables

| Variable | Required / Default | Description |
| :--- | :--- | :--- |
| `DATABASE_URL` | **Required** | PostgreSQL connection URL (`postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>`) |
| `ROVON_HOST` | `0.0.0.0` | Bind host used by `rovon-server` CLI |
| `ROVON_PORT` | `8000` | Bind port used by `rovon-server` CLI |
| `ROVON_FRONTEND_DIST_DIR` | `<repo>/frontend/dist` | Built frontend directory served by FastAPI (relative paths resolve from repository root) |
| `ROVON_ENABLE_DOCS` | `true` | Enable Swagger UI (`/docs`), ReDoc (`/redoc`), and `/openapi.json` (set `false` to disable) |
| `ROVON_DATASETS_DIR` | `<repo>/data/datasets` | Root directory for datasets (relative paths resolve from repository root) |
| `ROVON_CACHE_DIR` | `<repo>/data/.rovon_cache` | Cache directory for lazy-generated camera sprite sheets and binary telemetry blocks |
| `ROVON_BACKEND_URL` | `http://127.0.0.1:8000` | Backend URL targeted by the Vite dev server `/api` proxy (UI development HMR only) |
| `ROVON_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Allowed CORS origins (used for Vite dev HMR or split-origin clients) |
| `VITE_API_URL` | `""` (same-origin `/api/*`) | Set only when connecting a split-origin frontend build directly to a separate backend origin |
| `ROVON_DEV_AUTH_MODE` | `false` | Enables local development-only one-click login (`POST /api/auth/dev-login`; returns `404` when disabled). Keep `false` in shared/production environments |
| `ROVON_ALLOW_REGISTRATION` | `true` | Enables or disables self-service account creation on the login screen |
| `ROVON_SESSION_TTL_HOURS` | `168` | Password session lifetime in hours (`1`–`720`) |
| `ROVON_DEV_SESSION_TTL_HOURS` | `24` | Dev Mode session lifetime in hours (`1`–`168`) |
| `ROVON_COOKIE_SECURE` | `auto` | Sets cookie `Secure` flag (`auto` uses `true` on HTTPS / `X-Forwarded-Proto: https`, `false` on plain HTTP) |
| `ROVON_DEFAULT_TEAM_AUTO_JOIN` | `false` | When `true`, automatically adds new users to the shared `Default` team with the read-only `viewer` role |
| `ROVON_INITIAL_OWNER_USERNAME` | `""` | Explicitly assigns the specified username (case-insensitive) as `owner` of the shared `Default` team when no owner is set |
| `ROVON_DEFAULT_EPISODE_AUTO_LOCK` | `false` | Default `episode_auto_lock` value for newly created shared teams and initial `Default` team creation |

---

## Keyboard Shortcuts

- `Space`: Play / Pause
- `←` / `→`: Step backward / forward 1 frame
- `↑` / `↓`: Switch to previous / next episode
- `I` / `O`: Trim start (In) / end (Out) at current frame
- `S`: Split episode at current frame
- `Delete` / `Backspace`: Soft-delete selected episode
- `Ctrl+Z` / `Cmd+Z`: Undo
- `Ctrl+Y` / `Cmd+Shift+Z`: Redo

---

## Development & Testing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for architecture guidelines and contribution details.

```bash
cd backend && uv run ruff check src tests && uv run python -m unittest discover -s tests
cd frontend && npm run lint && npx tsc --noEmit && npm run test && npm run build
cd frontend && npm run test:e2e
bash scripts/run_fullstack_e2e.sh
```

---

## License

The **Rovon** source code is licensed under the **[Apache License, Version 2.0](./LICENSE)** (Copyright 2026 Rovon-AI).

### Third-Party Components

The core Rovon application is developed from scratch according to the public LeRobot v3.0+ dataset specification. Third-party general-purpose UI components included directly in this repository:

- **`frontend/src/components/ui/`** (`accordion.tsx`, `alert-dialog.tsx`, `badge.tsx`, `button.tsx`, `checkbox.tsx`, `dialog.tsx`, `input.tsx`, `popover.tsx`, `progress.tsx`, `switch.tsx`, `tabs.tsx`, `tooltip.tsx`) and base theme CSS variables in **`frontend/src/styles/globals.css`**:
  - Standard UI components generated via **[shadcn/ui](https://ui.shadcn.com/)** (MIT License).
  - Built on **[@base-ui/react](https://base-ui.com/)** (MIT License), **[Tailwind CSS](https://tailwindcss.com/)** (MIT License), **[class-variance-authority](https://cva.style/)** (Apache-2.0 License), and **[lucide-react](https://lucide.dev/)** (ISC License).
