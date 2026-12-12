<p align="center">
  <img src="./docs/images/ticklab-banner.png" alt="TickLab" width="720" />
</p>

# TickLab

English | [日本語](./README.ja.md)

**TickLab** is a unified dataset inspection and curation platform for heterogeneous robotics and physical AI, developed by **PaisyaluAI** (`PaisyaluAI/ticklab`).
It provides fast indexing for local **LeRobot v3.0+** datasets, 60fps synchronized multi-camera video playback, interactive time-series telemetry visualization, and non-destructive dataset curation and export.

---

## Key Features

- **Reference-Separated LeRobot v3.0+ Loader**: Reads metadata, time-series data, and concatenated camera MP4 shards directly using standard Parquet, MP4, and JSON specifications—without depending on `lerobot` or `torch`.
- **Two-Layer Non-Destructive Curation on PostgreSQL**: Separates immutable source episode metadata from curated edit states (Trim / Split / Merge / Soft Delete). Re-scanning datasets preserves all existing edits and history.
- **Zero-Latency Switching & 60fps Synchronized Playback**:
  - Loads workspace datasets and paginated episode slices (`200` per page) in a single bootstrap request with SQL-aggregated dataset counts, virtualized sidebar rendering, and neighbor prefetching—keeping DOM size constant and arrow-key navigation responsive even at 10,000–100,000 episodes.
  - Combines lazy-generated, disk-cached `10×10` WebP sprite sheets and `TLB1` binary telemetry blocks (`100` source episodes per block) with fast-keyframe fallback, zero-rerender `<canvas>` / `uPlot` updates (`SpritePreviewStore`, `TelemetryBlockStore`), and instant task metadata syncing (`InspectorPane`), plus `preload="metadata"` video reuse and multi-clip synchronization barriers for seamless scrubbing and playback.
- **Authentication Gate & Dev Mode**: PostgreSQL-backed session authentication (`HttpOnly` cookies, `scrypt` password hashing, strict 5–20 half-width alphanumeric passwords, permanent physical account deletion with two-step confirmation and password re-authentication under **Settings → Account**, and an opt-in local-only Dev Mode via `TICKLAB_DEV_AUTH_MODE=true`).
- **Team Workspaces & Granular RBAC**: Unified `Team → Dataset` workspace model with automatic `Personal` workspaces per user, a shared `Default` team for existing datasets, team switching, direct member management by username, 4 base roles (`owner` / `admin` / `editor` / `viewer`) plus `custom` and per-member permission overrides (`can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`), dataset moving across teams, symlink-safe dataset deletion, and full backend authorization across REST, media, sprite, `TLB1`, SSE, and export endpoints.
- **Responsive 3-Pane Robotics Inspection UI** (Desktop 3-pane layout & mobile/tablet slide-over drawers):
  - **Header**: Team switcher, team management modal trigger, read-only role badge, dataset switcher, Undo / Redo (up to 30 steps), dataset rescan, keyboard shortcut reference, playback settings (autoplay on select, show deleted episodes, delete confirmation), and account/logout menu.
  - **Left Pane (Episode List & Import)**: LeRobot v3.0+ ZIP archive upload import (with archive security validation and automatic indexing), clean ZIP export, instant search filter, and multi-episode selection for merging.
  - **Center Pane (Camera Grid & Timeline)**: Dynamic multi-camera grid layout, collapsible multi-axis time-series waveform graph overlaying `observation.state` and `action` with live per-dimension playhead readouts (`All` / `Graph` scope toggle, checkbox axis selector, and click/drag seeking), one-click timeline edit icons (Trim In, Trim Out, Split, Reset), playback speed control (`0.5x / 1x / 2x`), and frame stepping.
  - **Right Pane (Inspector)**: `Overview` (task text, soft delete/restore, camera and feature dimensions), `Data` (curated Parquet schema and first 10 rows preview), and `Edit` (exact-frame Trim, task editing, Split, and merged clip reordering/unmerging).
- **Frame-Exact LeRobot v3.0+ ZIP Export**:
  - Reconstructs Parquet rows and MP4 video frames with zero frame drift across active curated clips, re-indexing `episode_index`, `frame_index`, `timestamp`, and `meta/tasks.parquet` into a clean LeRobot v3.0+ ZIP archive.
  - Uses keyframe seeking with presentation-timestamp frame selection and per-camera parallel re-encoding so export time scales linearly with output frame count.

---

## Directory Structure

```text
TickLab/
├── README.md                 # English documentation
├── README.ja.md              # Japanese documentation
├── CONTRIBUTING.md           # Contribution & architecture guide
├── LICENSE                   # Apache License 2.0
├── .env.example              # Environment variable template
├── docs/images/              # Documentation images
├── backend/                  # FastAPI backend, PostgreSQL ORM, and LeRobot I/O
├── frontend/                 # Next.js 16 + React 19 frontend UI
├── scripts/                  # Script
└── data/datasets/            # Local datasets directory (ignored by Git)
```

---

## Prerequisites

- **PostgreSQL** (running server with a created database and user)
- **uv** (Python package & environment manager, Python 3.11–3.13; Backend pins `3.12` via `.python-version`)
- **Node.js** 20+ & **npm**

---

## Quick Start

Unless noted otherwise, run commands from the `TickLab/` repository root (paths are resolved relative to script locations and also work when invoked from other directories).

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
  docker run -d --name ticklab-postgres \
    -e POSTGRES_USER=ticklab \
    -e POSTGRES_PASSWORD=your_password \
    -e POSTGRES_DB=ticklab \
    -p 5432:5432 \
    -v ticklab_pgdata:/var/lib/postgresql/data \
    postgres:16
  ```
  *If using Docker, the user and database are created automatically, so you can skip step **1-2**.*

#### 1-2. Create User and Database

For local installations, connect with `psql` and create the TickLab user and database (tables are created automatically when the backend starts):

```bash
# Ubuntu / Debian
sudo -u postgres psql

# macOS (Homebrew) / Windows
psql postgres
```

Run the following SQL commands in `psql` (replace `'your_password'` with a strong password):

```sql
CREATE USER ticklab WITH PASSWORD 'your_password';
CREATE DATABASE ticklab OWNER ticklab;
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
  DATABASE_URL=postgresql+psycopg://ticklab:your_password@localhost:5432/ticklab
  ```

### 2. Install Backend Dependencies

```bash
uv sync --project backend
```

This creates two LeRobot v3.0-compliant sample datasets (`so101_sample` and `lekiwi_sample`) under `./data/datasets/`.

### 3. Start the Backend Server

```bash
# Recommended: bind to localhost (Next.js forwards /api/* to 127.0.0.1:8000)
uv run --project backend uvicorn ticklab_server.main:app --host 127.0.0.1 --port 8000

# Optional: bind to 0.0.0.0 if you also want direct LAN access to /docs
uv run --project backend uvicorn ticklab_server.main:app --host 0.0.0.0 --port 8000
```

### 4. Start the Frontend Server

```bash
cd frontend
npm install

# Development mode (hot reload)
npm run dev

# Production build (recommended for shared servers)
npm run build && npm run start
```

The frontend listens on `0.0.0.0:3000` by default and proxies `/api/*` requests to the local backend (`TICKLAB_BACKEND_URL`, default `http://127.0.0.1:8000`). Other machines on the same network can access `http://<server-ip>:3000` directly without CORS configuration (only port `3000` needs to be exposed).

### 5. Access URLs

| Interface / API | Local Machine | LAN / Shared Server | Notes |
| :--- | :--- | :--- | :--- |
| **TickLab Web UI** | `http://localhost:3000` | `http://<server-ip>:3000` | Main 3-pane UI (only port `3000` needed) |
| **Backend API Docs (Swagger UI)** | `http://localhost:8000/docs` | `http://<server-ip>:8000/docs` | Full REST API reference (start backend with `--host 0.0.0.0` for LAN access) |
| **Backend Health Check** | `http://localhost:8000/health` | `http://<server-ip>:8000/health` | Returns `{"status": "ok"}` |

- **Live Dataset Updates & Team-Scoped Storage**: Imported datasets are stored in isolated per-team UUID paths (`./data/datasets/<team_id>/<dataset_id>`), so Personal, shared, and Default teams can independently import datasets with the same name without conflicts or cross-team existence leaks. Adding, removing, or updating datasets under `./data/datasets/` **does not require a server restart**—click **Rescan** in the top-right header (or call `POST /api/scan?team_id=...`) to refresh immediately.
- **Schema Auto-Migration & Default Team Governance**: Existing PostgreSQL databases automatically migrate on server startup—creating `teams` and `team_members`, creating the shared `Default` team, assigning existing `datasets` to `Default`, and provisioning a `Personal` workspace for existing users. Newly registered users start on their `Personal` team and do **not** auto-join `Default` unless `TICKLAB_DEFAULT_TEAM_AUTO_JOIN=true` (which grants `viewer` access only). Designate the `Default` team owner explicitly via `TICKLAB_INITIAL_OWNER_USERNAME` or `uv run --project backend python -m ticklab_server.team_cli set-default-owner <username>`.
- **Fetching Hugging Face Datasets (Git LFS)**: If you `git clone` a dataset from Hugging Face Hub, run `git lfs pull` inside the dataset directory (or use `hf download`) so `.parquet` and `.mp4` files are not left as Git LFS pointers.

---

## Environment Variables

| Variable | Required / Default | Description |
| :--- | :--- | :--- |
| `DATABASE_URL` | **Required** | PostgreSQL connection URL (`postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>`) |
| `TICKLAB_DATASETS_DIR` | `<repo>/data/datasets` | Root directory for datasets (relative paths resolve from repository root) |
| `TICKLAB_CACHE_DIR` | `<repo>/data/.ticklab_cache` | Cache directory for lazy-generated camera sprite sheets and binary telemetry blocks |
| `TICKLAB_BACKEND_URL` | `http://127.0.0.1:8000` | Backend URL targeted by the Next.js `/api/*` proxy |
| `TICKLAB_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Allowed CORS origins (used only when connecting directly to the backend) |
| `NEXT_PUBLIC_API_URL` | `""` (same-origin `/api/*` proxy) | Set only when connecting the frontend directly to a separate backend origin |
| `TICKLAB_DEV_AUTH_MODE` | `false` | Enables local development-only one-click login (`POST /api/auth/dev-login`; returns `404` when disabled). Keep `false` in shared/production environments |
| `TICKLAB_ALLOW_REGISTRATION` | `true` | Enables or disables self-service account creation on the login screen |
| `TICKLAB_SESSION_TTL_HOURS` | `168` | Password session lifetime in hours (`1`–`720`) |
| `TICKLAB_DEV_SESSION_TTL_HOURS` | `24` | Dev Mode session lifetime in hours (`1`–`168`) |
| `TICKLAB_COOKIE_SECURE` | `auto` | Sets cookie `Secure` flag (`auto` uses `true` on HTTPS / `X-Forwarded-Proto: https`, `false` on plain HTTP) |
| `TICKLAB_DEFAULT_TEAM_AUTO_JOIN` | `false` | When `true`, automatically adds new users to the shared `Default` team with the read-only `viewer` role |
| `TICKLAB_INITIAL_OWNER_USERNAME` | `""` | Explicitly assigns the specified username (case-insensitive) as `owner` of the shared `Default` team when no owner is set |
| `TICKLAB_ALLOWED_DEV_ORIGINS` | `""` | Additional comma-separated hostnames/IPs allowed by `next dev` (host LAN IPs are auto-detected) |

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
cd backend && uv run python -m unittest discover -s tests
cd frontend && npx tsc --noEmit && npm run test && npm run build
cd frontend && npm run test:e2e
```

---

## License

The **TickLab** source code is licensed under the **[Apache License, Version 2.0](./LICENSE)** (Copyright 2026 PaisyaluAI).

### Third-Party Components

The core TickLab application is developed from scratch according to the public LeRobot v3.0+ dataset specification. Third-party general-purpose UI components included directly in this repository:

- **`frontend/src/components/ui/`** (`accordion.tsx`, `alert-dialog.tsx`, `badge.tsx`, `button.tsx`, `checkbox.tsx`, `dialog.tsx`, `input.tsx`, `popover.tsx`, `progress.tsx`, `switch.tsx`, `tabs.tsx`, `tooltip.tsx`) and base theme CSS variables in **`frontend/src/app/globals.css`**:
  - Standard UI components generated via **[shadcn/ui](https://ui.shadcn.com/)** (MIT License).
  - Built on **[@base-ui/react](https://base-ui.com/)** (MIT License), **[Tailwind CSS](https://tailwindcss.com/)** (MIT License), **[class-variance-authority](https://cva.style/)** (Apache-2.0 License), and **[lucide-react](https://lucide.dev/)** (ISC License).
