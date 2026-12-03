# TickLab

English | [日本語](./README.ja.md)

**TickLab** is an open robotics & physical AI dataset inspection platform developed by **PaisyaluAI** (`PaisyaluAI/ticklab`).
This MVP provides local **LeRobot v3.0+** dataset indexing, HTTP Range-enabled multi-camera MP4 streaming, and a high-density 3-pane browser viewer.

---

## Key Features (MVP)

- **LeRobot v3.0+ Reference-Separated Loader**: Reads `meta/info.json`, `meta/tasks.parquet`, `meta/episodes/*/*.parquet`, `data/*/*.parquet`, and concatenated `videos/<camera_key>/*/*.mp4` directly via `pyarrow`, `pandas`, and `av` (PyAV) — without depending on `lerobot` or `torch`.
- **PostgreSQL + SQLAlchemy ORM Indexer (2-Layer Clip-Array Model)**: Automatically creates tables (`datasets`, read-only source `episodes`, curated `curated_episodes`, and `edit_histories` using native PostgreSQL `JSONB`/`UUID`) and scans `./data/datasets/` on startup while preserving existing Trim/Split/Merge/Delete edits across `POST /api/scan`.
- **HTTP Range Video Streaming & 2-Stage Metadata-First Loading**: Fetches episode metadata before mounting `<video>` elements, supports configurable `Autoplay on select`, and streams concatenated MP4 shards with `206 Partial Content`, `Accept-Ranges: bytes`, and multi-camera sync barriers across merged clips.
- **3-Pane Robotics Inspector UI** (`shadcn/ui` + `lucide-react`):
  - **Header (`HeaderBar`)**: Breadcrumb dataset switcher, Undo/Redo buttons, Rescan button, Keyboard Shortcuts `?` popover, Settings popover (`Autoplay on select`, `Show deleted episodes`, `Confirm before deleting`), and left/right pane toggles.
  - **Left Pane (`EpisodeSidebar` + `ImportDatasetModal`)**: ZIP dataset import, clean ZIP export, episode search filter, merge selection checkboxes (`Merge Selected`), and curated status badges (`Merged`, `Trimmed`, `Deleted`).
  - **Center Pane (`CameraGrid` + `TimelineControls`)**: Dynamic multi-camera grid, seamless multi-clip playback with sync barriers, `0.5x / 1x / 2x` playback rate, ±1 frame stepping, clip boundary tick markers on the seek bar, and keyboard shortcuts.
  - **Right Pane (`InspectorPane`)**: `Overview` (logical Delete / Undo Restore with confirmation dialog, task, metadata, cameras, collapsible `State & Action` accordions), `Data` (curated Parquet schema & top-10 row preview), & `Edit` (collapsible `Accordion` panels for Trim In/Out, Task editing, Split, and Clip reordering/unmerging).
- **Non-Destructive Curation (Trim / Split / Merge / Undo-Redo) & Frame-Exact ZIP Export**:
  - Edits operate on inclusive `[start_frame, end_frame]` clip arrays in PostgreSQL with up to 30 Undo/Redo history snapshots.
  - Exporting rebuilds a clean, re-indexed LeRobot v3.0+ ZIP from active `curated_episodes` (slicing exact Parquet rows and PyAV-decoded MP4 frames, renumbering `episode_index`, `frame_index`, `timestamp`, and `meta/tasks.parquet`).

---

## Directory Structure

```text
TickLab/
├── README.md
├── README.ja.md
├── .env.example
├── backend/
│   ├── pyproject.toml
│   ├── src/ticklab_server/
│   │   ├── __init__.py
│   │   ├── main.py         # FastAPI entrypoint, CORS, startup scan
│   │   ├── database.py     # PostgreSQL connection, SQLAlchemy ORM (Dataset, Episode, CuratedEpisode, EditHistory)
│   │   ├── models.py       # Pydantic API models & curation schemas
│   │   ├── scanner.py      # LeRobot v3.0+ metadata scanner & initial curated sync
│   │   ├── editor.py       # Clip-array slicing, Trim/Split/Merge/Unmerge & Undo/Redo engine
│   │   ├── importer.py     # ZIP validation & LeRobot v3.0+ dataset import
│   │   ├── exporter.py     # Curated LeRobot v3.0+ rebuild & frame-exact ZIP export
│   │   ├── services.py     # Curated query logic, Parquet preview, Range streaming
│   │   └── routers.py      # REST API, curation & Range video endpoints
│   └── tests/
│       ├── pg_test_base.py
│       ├── test_curation_and_export.py
│       └── test_video_streaming.py
├── frontend/
│   ├── next.config.ts      # /api/* reverse proxy to local Backend
│   ├── package.json
│   └── src/
│       ├── app/page.tsx
│       ├── components/
│       │   ├── ui/         # shadcn/ui components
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
    └── datasets/           # Ignored by git
```

---

## Prerequisites

- **PostgreSQL** (running server with an existing database and user)
- **uv** (Python package & environment manager, Python 3.11–3.13; backend pins `3.12`)
- **Node.js** 20+ & **npm**

---

## Quick Start

Run all commands from inside the `TickLab/` directory unless noted otherwise.

### 1. Install PostgreSQL & Configure Connection (`DATABASE_URL`)

#### 1-1. Install & Start PostgreSQL

If PostgreSQL is not installed yet, install and start it for your platform:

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
  If `psql` is not on your `PATH`, add `$(brew --prefix postgresql@16)/bin` to your shell `PATH`.
- **Windows**:
  Install via the [official PostgreSQL installer](https://www.postgresql.org/download/windows/) or `winget`:
  ```powershell
  winget install PostgreSQL.PostgreSQL.16
  ```
- **Docker (alternative if you prefer not to install PostgreSQL directly)**:
  ```bash
  docker run -d --name ticklab-postgres \
    -e POSTGRES_USER=ticklab \
    -e POSTGRES_PASSWORD=your_password \
    -e POSTGRES_DB=ticklab \
    -p 5432:5432 \
    -v ticklab_pgdata:/var/lib/postgresql/data \
    postgres:16
  ```
  If you use Docker, the user and database are created automatically, so you can skip **1-2**.

#### 1-2. Create Database User & Database

When running PostgreSQL directly on your OS, open `psql` and create a user and database for TickLab (the `datasets`, `episodes`, `curated_episodes`, and `edit_histories` tables are created automatically on server startup via `init_db()`):

```bash
# Ubuntu / Debian
sudo -u postgres psql

# macOS (Homebrew) / Windows
psql postgres
```

Run inside the `psql` prompt (replace `'your_password'` with your own password):

```sql
CREATE USER ticklab WITH PASSWORD 'your_password';
CREATE DATABASE ticklab OWNER ticklab;
\q
```

#### 1-3. Create `.env` & Set `DATABASE_URL`

The backend automatically loads `<repo>/.env` at startup (without overriding variables already exported in your shell). Copy [`.env.example`](./.env.example) to `.env` (gitignored) and set `DATABASE_URL`:

```bash
cp .env.example .env
```

##### `DATABASE_URL` Format

```text
DATABASE_URL=postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>
```

| Placeholder | Meaning | Example |
| :--- | :--- | :--- |
| `<user>` | PostgreSQL role / username | `ticklab` |
| `<password>` | Password (URL-encode reserved characters) | `your_password` |
| `<host>` | PostgreSQL host | `localhost` or `127.0.0.1` |
| `<port>` | PostgreSQL port | `5432` |
| `<dbname>` | Target database name | `ticklab` |

##### Rules & Examples

- **Scheme must be `postgresql+psycopg://`**: SQLAlchemy requires `+psycopg` to use `psycopg` (v3). Using `postgresql://` or `postgres://` looks for `psycopg2` and raises an error.
- **URL-encode special characters in passwords**: Characters such as `%`, `@`, `:`, `/`, `?`, `#`, `&`, and `+` break URL parsing unless percent-encoded:
  ```bash
  python3 -c "from urllib.parse import quote_plus; print(quote_plus('p@ss#word'))"
  # Output: p%40ss%23word
  ```
- **Example `.env` entries**:
  ```dotenv
  # Standard local PostgreSQL
  DATABASE_URL=postgresql+psycopg://ticklab:your_password@localhost:5432/ticklab

  # Password containing '@' and '#' (URL-encoded)
  DATABASE_URL=postgresql+psycopg://ticklab:p%40ss%23word@localhost:5432/ticklab
  ```
- **Optional shell override** (takes precedence over `.env`):
  ```bash
  export DATABASE_URL="postgresql+psycopg://ticklab:your_password@localhost:5432/ticklab"
  ```

### 2. Install Backend Dependencies & Generate Dummy Datasets

```bash
uv sync --project backend
uv run --project backend python scripts/generate_dummy_dataset.py
```

This creates two LeRobot v3.0-compliant datasets under `./data/datasets/`:
- `so101_sample`: `robot_type="so101"`, `fps=30`, 2 cameras, 6D state/action, 3 episodes
- `lekiwi_sample`: `robot_type="lekiwi"`, `fps=30`, 3 cameras, 9D state/action, 3 episodes

### 3. Start the Backend Server

```bash
# Recommended: local-only bind (Next.js proxies /api/* to 127.0.0.1:8000)
uv run --project backend uvicorn ticklab_server.main:app --host 127.0.0.1 --port 8000

# Optional: also expose Backend API docs (/docs) directly on the LAN
uv run --project backend uvicorn ticklab_server.main:app --host 0.0.0.0 --port 8000
```

### 4. Start the Frontend Server

```bash
cd frontend
npm install

# Development mode (hot reload)
npm run dev

# Production / LAN server mode (recommended for shared servers)
npm run build && npm run start
```

Frontend binds to `0.0.0.0:3000` by default and proxies `/api/*` to the local Backend (`TICKLAB_BACKEND_URL`, default `http://127.0.0.1:8000`).
Anyone on your local network can open `http://<server-ip>:3000` directly without extra IP or CORS configuration — only port `3000` needs to be exposed.

### 5. Access URLs & Links

| Service | Local PC | LAN / Shared Server (example: `10.40.255.13`) | Notes |
| :--- | :--- | :--- | :--- |
| **TickLab Web UI** | `http://localhost:3000` | `http://<server-ip>:3000` (e.g. `http://10.40.255.13:3000`) | Main 3-pane viewer (port `3000` only) |
| **Backend API Docs (Swagger UI)** | `http://localhost:8000/docs` | `http://<server-ip>:8000/docs` | LAN access requires Backend `--host 0.0.0.0` |
| **Backend Health Check** | `http://localhost:8000/health` | `http://<server-ip>:8000/health` | Returns `{"status": "ok"}` |

- **Firewall**: If another PC cannot reach port `3000`, allow it on the host firewall (e.g. `sudo ufw allow 3000/tcp`).
- **Live Dataset Updates**: When you add, remove, or modify datasets under `./data/datasets/`, **no server restart is needed**. Click the **Rescan** button in the top-right header bar (or call `POST /api/scan`) to re-index PostgreSQL and immediately refresh the dataset list, selected dataset episodes, metadata/Parquet preview, and video streams.
- **Hugging Face Datasets (Git LFS)**: When cloning a dataset repository from Hugging Face Hub with `git clone`, run `git lfs pull` inside the dataset folder (or download via `hf download`) so `.parquet` and `.mp4` files are materialized instead of remaining Git LFS pointer files.

---

## Environment Variables

| Variable | Required / Default | Description |
| :--- | :--- | :--- |
| `DATABASE_URL` | **Required** | PostgreSQL connection URL (`postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>`) |
| `TICKLAB_DATASETS_DIR` | `<repo>/data/datasets` | Root directory containing LeRobot datasets (relative paths resolve from repo root) |
| `TICKLAB_BACKEND_URL` | `http://127.0.0.1:8000` | Local Backend URL targeted by the Next.js `/api/*` reverse proxy |
| `TICKLAB_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Comma-separated allowed CORS origins (only needed if calling Backend directly) |
| `NEXT_PUBLIC_API_URL` | `""` (same-origin `/api/*` proxy) | Optional direct Backend URL override for split deployments |

---

## REST API Endpoints

| Method | Path | Description |
| :--- | :--- | :--- |
| `POST` | `/api/scan` | Scan `./data/datasets` and update PostgreSQL (preserves existing curations) |
| `GET` | `/api/datasets` | List indexed datasets with curated active/deleted counts |
| `POST` | `/api/datasets/import` | Upload, validate, and index a LeRobot v3.0+ ZIP archive |
| `GET` | `/api/datasets/{dataset_id}/export` | Rebuild and download a clean ZIP reflecting curated edits |
| `GET` | `/api/datasets/{dataset_id}/episodes?q=` | List curated episodes (optional task/index filter) |
| `GET` | `/api/datasets/{dataset_id}/history` | Fetch Undo/Redo availability and step metadata |
| `POST` | `/api/datasets/{dataset_id}/episodes/merge` | Concatenate 2+ curated episodes into one |
| `POST` | `/api/datasets/{dataset_id}/undo` | Undo the most recent curation edit |
| `POST` | `/api/datasets/{dataset_id}/redo` | Redo the next curation edit |
| `GET` | `/api/episodes/{episode_id}` | Curated episode metadata, resolved clips, schema & 10-row preview |
| `PATCH` | `/api/episodes/{episode_id}/trim` | Trim curated episode to `[start_frame, end_frame]` |
| `POST` | `/api/episodes/{episode_id}/trim/reset` | Reset all clips in curated episode to full source range |
| `PATCH` | `/api/episodes/{episode_id}/task` | Update curated episode task description |
| `POST` | `/api/episodes/{episode_id}/split` | Split curated episode at `split_at_frame` |
| `PATCH` | `/api/episodes/{episode_id}/clips/reorder` | Reorder clips in a merged episode |
| `POST` | `/api/episodes/{episode_id}/clips/unmerge` | Extract one clip into a standalone curated episode |
| `DELETE` | `/api/episodes/{episode_id}` | Logically mark a curated episode as deleted |
| `POST` | `/api/episodes/{episode_id}/restore` | Restore a logically deleted curated episode |
| `GET` | `/api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}` | Stream physical camera MP4 shard (bounded 4 MiB HTTP `Range` requests, enables `<video>` reuse across episodes) |
| `GET` | `/api/episodes/{episode_id}/videos/{camera_key}` | Legacy per-episode camera MP4 stream (supports bounded HTTP `Range` requests) |

## Keyboard Shortcuts

- `Space`: Play / Pause
- `←` / `→`: Step backward / forward by 1 frame
- `↑` / `↓`: Switch to previous / next episode
- `I` / `O`: Trim In / Out at current frame
- `S`: Split episode at current frame
- `Delete` / `Backspace`: Mark selected episode as deleted
- `Ctrl+Z` / `Cmd+Z`: Undo curation edit
- `Ctrl+Y` / `Cmd+Shift+Z`: Redo curation edit

---

## Running Backend Tests

```bash
uv run --project backend python -m unittest discover -s backend/tests
```

The test suite runs against PostgreSQL (`DATABASE_URL` in `<repo>/.env` or shell environment) and wraps each test case in a rolled-back outer transaction so test data is never persisted.

---

## Third-Party Components & Licenses

TickLab's application codebase (the FastAPI backend, PostgreSQL/SQLAlchemy indexer, LeRobot v3.0+ parser/importer/exporter, HTTP Range video streaming, and the 3-pane frontend workspace) is developed from scratch against the public LeRobot v3.0+ dataset format specification.

The following third-party UI primitive components are vendored in the repository:

- **`frontend/src/components/ui/`** (`accordion.tsx`, `alert-dialog.tsx`, `badge.tsx`, `button.tsx`, `checkbox.tsx`, `dialog.tsx`, `input.tsx`, `popover.tsx`, `switch.tsx`, `tabs.tsx`, `tooltip.tsx`) and base theme CSS variables in **`frontend/src/app/globals.css`**:
  - Generated via **[shadcn/ui](https://ui.shadcn.com/)** (MIT License).
  - Built on **[@base-ui/react](https://base-ui.com/)** (MIT License), **[Tailwind CSS](https://tailwindcss.com/)** (MIT License), **[class-variance-authority](https://cva.style/)** (Apache-2.0 License), and **[lucide-react](https://lucide.dev/)** (ISC License).
