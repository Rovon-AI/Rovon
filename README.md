# TickLab

English | [日本語](./README.ja.md)

**TickLab** is an open robotics & physical AI dataset inspection platform developed by **PaisyaluAI** (`PaisyaluAI/ticklab`).
This MVP provides local **LeRobot v3.0+** dataset indexing, HTTP Range-enabled multi-camera MP4 streaming, and a high-density 3-pane browser viewer.

---

## Key Features (MVP)

- **LeRobot v3.0+ Reference-Separated Loader**: Reads `meta/info.json`, `meta/tasks.parquet`, `meta/episodes/*/*.parquet`, `data/*/*.parquet`, and concatenated `videos/<camera_key>/*/*.mp4` directly via `pyarrow`, `pandas`, and `av` (PyAV) — without depending on `lerobot` or `torch`.
- **PostgreSQL + SQLAlchemy ORM Indexer**: Automatically creates tables if missing and scans `./data/datasets/` on server startup, plus supports manual rescanning via `POST /api/scan`.
- **HTTP Range Video Streaming**: Streams concatenated MP4 camera files with `206 Partial Content`, `Accept-Ranges: bytes`, and `Content-Range` headers for instant browser seeking.
- **3-Pane Robotics Inspector UI** (`shadcn/ui` + `lucide-react`):
  - **Header (`HeaderBar`)**: Breadcrumb dataset switcher, Rescan button, Settings popover (`Show deleted episodes`, `Confirm before deleting`), and left/right pane toggles.
  - **Left Pane (`EpisodeSidebar` + `ImportDatasetModal`)**: ZIP dataset import, clean ZIP export, episode search filter, and episode list with deleted-state badges.
  - **Center Pane (`CameraGrid` + `TimelineControls`)**: Dynamic multi-camera grid, segment-clamped `[from_timestamp, to_timestamp]` synchronized playback, `0.5x / 1x / 2x` playback rate, ±1 frame stepping, seek bar, and keyboard shortcuts (`Space`, `←`/`→`, `↑`/`↓`).
  - **Right Pane (`InspectorPane`)**: `Overview` (logical Delete / Undo Restore with confirmation dialog, task, metadata, cameras, collapsible `State & Action` accordions) & `Data` (Parquet schema & top-10 row preview table).
- **Non-Destructive Curation & Clean ZIP Export**:
  - Episodes are soft-deleted (`is_deleted`) in PostgreSQL (preserved across rescans via `ON CONFLICT DO UPDATE`) and can be restored anytime via Undo.
  - Exporting generates a clean, re-indexed LeRobot v3.0+ ZIP containing only active episodes (rebuilding Parquet shards, contiguous indices/timestamps, and trimmed MP4 segments).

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
│   │   ├── database.py     # PostgreSQL connection, SQLAlchemy ORM models & path resolution
│   │   ├── models.py       # Pydantic API models
│   │   ├── scanner.py      # LeRobot v3.0+ metadata scanner & PostgreSQL upserter
│   │   ├── importer.py     # ZIP validation & LeRobot v3.0+ dataset import
│   │   ├── exporter.py     # Clean LeRobot v3.0+ rebuild & ZIP export
│   │   ├── services.py     # Query logic, Parquet preview, Range streaming
│   │   └── routers.py      # REST API & Range video endpoints
│   └── tests/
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
│       │   └── lruCache.ts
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

### 1. Configure PostgreSQL Connection (`DATABASE_URL`)

The backend automatically loads `<repo>/.env` at startup (without overriding variables already exported in your shell). Copy [`.env.example`](./.env.example) to `.env` (gitignored) and set `DATABASE_URL`:

```bash
cp .env.example .env
```

#### `DATABASE_URL` Format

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

#### Rules & Examples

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
- **Minimal PostgreSQL setup** (tables `datasets` and `episodes` are created automatically on server startup via `init_db()`):
  ```sql
  CREATE USER ticklab WITH PASSWORD 'your_password';
  CREATE DATABASE ticklab OWNER ticklab;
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
| `POST` | `/api/scan` | Scan `./data/datasets` and update PostgreSQL (preserves `is_deleted`) |
| `GET` | `/api/datasets` | List indexed datasets with active/deleted counts |
| `POST` | `/api/datasets/import` | Upload, validate, and index a LeRobot v3.0+ ZIP archive |
| `GET` | `/api/datasets/{dataset_id}/export` | Rebuild and download a clean ZIP of non-deleted episodes |
| `GET` | `/api/datasets/{dataset_id}/episodes?q=` | List episodes (optional task/index filter) |
| `GET` | `/api/episodes/{episode_id}` | Episode metadata, video segments, schema & 10-row preview |
| `DELETE` | `/api/episodes/{episode_id}` | Logically mark an episode as deleted |
| `POST` | `/api/episodes/{episode_id}/restore` | Restore a logically deleted episode (Undo) |
| `GET` | `/api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}` | Stream physical camera MP4 shard (bounded 4 MiB HTTP `Range` requests, enables `<video>` reuse across episodes) |
| `GET` | `/api/episodes/{episode_id}/videos/{camera_key}` | Legacy per-episode camera MP4 stream (supports bounded HTTP `Range` requests) |

## Keyboard Shortcuts

- `Space`: Play / Pause
- `←` / `→`: Step backward / forward by 1 frame
- `↑` / `↓`: Switch to previous / next episode

---

## Running Backend Tests

```bash
uv run --project backend python -m unittest discover -s backend/tests
```

The test suite overrides `get_db` with an isolated in-memory database session, so it can run without a live PostgreSQL server.

---

## Third-Party Components & Licenses

TickLab's application codebase (the FastAPI backend, PostgreSQL/SQLAlchemy indexer, LeRobot v3.0+ parser/importer/exporter, HTTP Range video streaming, and the 3-pane frontend workspace) is developed from scratch against the public LeRobot v3.0+ dataset format specification.

The following third-party UI primitive components are vendored in the repository:

- **`frontend/src/components/ui/`** (`alert-dialog.tsx`, `badge.tsx`, `button.tsx`, `dialog.tsx`, `input.tsx`, `popover.tsx`, `switch.tsx`) and base theme CSS variables in **`frontend/src/app/globals.css`**:
  - Generated via **[shadcn/ui](https://ui.shadcn.com/)** (MIT License).
  - Built on **[@base-ui/react](https://base-ui.com/)** (MIT License), **[Tailwind CSS](https://tailwindcss.com/)** (MIT License), **[class-variance-authority](https://cva.style/)** (Apache-2.0 License), and **[lucide-react](https://lucide.dev/)** (ISC License).
