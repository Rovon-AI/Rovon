# TickLab

**TickLab** is an open robotics & physical AI dataset inspection platform developed by **PaisyaluAI** (`PaisyaluAI/ticklab`).
This MVP provides local **LeRobot v3.0+** dataset indexing, HTTP Range-enabled multi-camera MP4 streaming, and a high-density 3-pane browser viewer.

---

## Key Features (MVP)

- **LeRobot v3.0+ Reference-Separated Loader**: Reads `meta/info.json`, `meta/tasks.parquet`, `meta/episodes/*/*.parquet`, `data/*/*.parquet`, and concatenated `videos/<camera_key>/*/*.mp4` directly via `pyarrow`, `pandas`, and `av` (PyAV) — without depending on `lerobot` or `torch`.
- **SQLite Indexer (`data/ticklab.db`)**: Automatically initializes and scans `./data/datasets/` on server startup, plus supports manual rescanning via `POST /api/scan`.
- **HTTP Range Video Streaming**: Streams concatenated MP4 camera files with `206 Partial Content`, `Accept-Ranges: bytes`, and `Content-Range` headers for instant browser seeking.
- **3-Pane Robotics Inspector UI**:
  - **Left Pane (`EpisodeSidebar`)**: Dataset switcher, rescan trigger, episode number/task search filter, and episode list.
  - **Center Pane (`CameraGrid` + `TimelineControls`)**: Dynamic multi-camera grid, segment-clamped `[from_timestamp, to_timestamp]` synchronized playback, `0.5x / 1.0x / 2.0x` playback rate, ±1 frame stepping, seek bar, and keyboard shortcuts (`Space`, `←`/`→`, `↑`/`↓`).
  - **Right Pane (`InspectorPane`)**: Robot metadata, FPS, task instruction, camera resolutions, `observation.state` & `action` axis names, Parquet Arrow schema, and top-10 row preview table.

---

## Directory Structure

```text
TickLab/
├── README.md
├── backend/
│   ├── pyproject.toml
│   └── src/ticklab_server/
│       ├── __init__.py
│       ├── main.py         # FastAPI entrypoint, CORS, startup scan
│       ├── database.py     # SQLite connection & schema setup
│       ├── models.py       # Pydantic API models
│       ├── scanner.py      # LeRobot v3.0+ metadata scanner & indexer
│       ├── services.py     # Query logic, Parquet preview, Range streaming
│       └── routers.py      # REST API & Range video endpoints
├── frontend/
│   ├── package.json
│   └── src/
│       ├── app/page.tsx
│       ├── components/
│       │   ├── EpisodeSidebar.tsx
│       │   ├── CameraGrid.tsx
│       │   ├── TimelineControls.tsx
│       │   └── InspectorPane.tsx
│       ├── lib/api.ts
│       └── types/ticklab.ts
├── scripts/
│   └── generate_dummy_dataset.py
└── data/
    └── datasets/           # Ignored by git
```

---

## Prerequisites

- **uv** (Python package & environment manager, Python 3.11–3.13; backend pins `3.12`)
- **Node.js** 20+ & **npm**

---

## Quick Start

Run all commands from inside the `TickLab/` directory unless noted otherwise.

### 1. Install Backend Dependencies & Generate Dummy Datasets

```bash
uv sync --project backend
uv run --project backend python scripts/generate_dummy_dataset.py
```

This creates two LeRobot v3.0-compliant datasets under `./data/datasets/`:
- `so101_sample`: `robot_type="so101"`, `fps=30`, 2 cameras, 6D state/action, 3 episodes
- `lekiwi_sample`: `robot_type="lekiwi"`, `fps=30`, 3 cameras, 9D state/action, 3 episodes

### 2. Start the Backend Server

```bash
uv run --project backend uvicorn ticklab_server.main:app --reload --host 0.0.0.0 --port 8000
```

- API docs: `http://localhost:8000/docs`
- Health check: `GET http://localhost:8000/health`

### 3. Start the Frontend Server

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:3000` in your browser.
To point the frontend to a non-default backend URL, set `NEXT_PUBLIC_API_URL` (defaults to `http://localhost:8000`).

---

## REST API Endpoints

| Method | Path | Description |
| :--- | :--- | :--- |
| `POST` | `/api/scan` | Scan `./data/datasets` and update SQLite |
| `GET` | `/api/datasets` | List indexed datasets |
| `GET` | `/api/datasets/{dataset_id}/episodes?q=` | List episodes (optional task/index filter) |
| `GET` | `/api/episodes/{episode_id}` | Episode metadata, video segments, schema & 10-row preview |
| `GET` | `/api/episodes/{episode_id}/videos/{camera_key}` | Stream camera MP4 (supports HTTP `Range` requests) |

## Keyboard Shortcuts

- `Space`: Play / Pause
- `←` / `→`: Step backward / forward by 1 frame
- `↑` / `↓`: Switch to previous / next episode
