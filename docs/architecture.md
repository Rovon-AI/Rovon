# System Architecture

**Status**: Implemented

Rovon is a web platform for robotics and physical AI teams providing fast indexing of **LeRobot v3.0+** datasets, 60fps synchronized multi-camera video playback, time-series telemetry visualization, non-destructive curation, and frame-exact ZIP export.

---

## 1. Overall Topology & Single-Origin Serving

In standard and production deployments, Rovon runs as a **single FastAPI process serving both `/api/*` and the built SPA (`frontend/dist/`) on one origin and port (`8000`)**.

```text
Browser (SPA)
  │  HTTP / SSE / Range Requests (Same-Origin :8000)
  ▼
FastAPI (`backend/src/rovon_server/main.py`)
  ├── /api/*                ── REST API / Media Streams / SSE (`routers.py`, `*_router.py`)
  ├── /health, /docs, ...   ── Health check / OpenAPI (`ROVON_ENABLE_DOCS`)
  └── /{full_path:path}     ── `static_frontend.py` serving `frontend/dist/` & SPA fallback
        │
        ├── PostgreSQL (`database.py`) ── Metadata, auth, teams, curation, presence
        ├── `data/datasets/<team_id>/<dataset_id>/` ── Imported LeRobot v3.0+ datasets
        └── `data/.rovon_cache/{sprites,telemetry}/` ── Lazy-generated WebP sprites & TLB1 caches
```

- **Static SPA Serving (`backend/src/rovon_server/static_frontend.py`)**:
  - Serves `frontend/dist/` (`ROVON_FRONTEND_DIST_DIR`) while reserving `/api`, `/health`, `/docs`, `/redoc`, and `/openapi.json`.
  - Missing static asset paths (such as `/assets/*` or `/images/*`) return `404`; all other client routes fall back to `index.html`.
- **Frontend HMR Dev Mode (`frontend/vite.config.ts`)**:
  - During UI development, `npm run dev` (`:3000`) proxies `/api/*` requests to `ROVON_BACKEND_URL` (default `http://127.0.0.1:8000`).

---

## 2. Reference-Separated Design

- **No `lerobot` or `torch` Runtime Dependencies**: `backend/pyproject.toml` reads and writes datasets directly using standard Parquet (`pyarrow` / `pandas`), MP4 (`av` / PyAV), and JSON specifications.
- **Two-Layer Non-Destructive Curation**: Immutable source metadata (`episodes`) is kept separate from user edits (`curated_episodes`, `edit_operations`), so re-scanning (`POST /api/scan`) never overwrites curation history.

---

## 3. Backend Layering (`backend/src/rovon_server/`)

Dependencies flow strictly downward: **API Router Boundary → Domain / Use-Case Services → Persistence & Schema Layer**.

| Layer | Key Modules | Responsibilities |
| :--- | :--- | :--- |
| **Entrypoint & Serving** | `main.py`, `cli.py`, `static_frontend.py` | FastAPI app factory, `lifespan` startup/shutdown, `rovon-server` CLI, static SPA serving |
| **API Routers** | `routers.py`, `auth_router.py`, `team_router.py`, `presence_router.py`, `storage_router.py` | Request validation, RBAC dependency injection (`authorization.py`), mapping domain errors to HTTP status codes (`401`/`403`/`404`/`409`/`423`) |
| **Auth, RBAC & Profile** | `auth.py`, `authorization.py`, `profile.py`, `teams.py`, `team_cli.py` | `rovon_session` cookie auth, `scrypt` hashing, CSRF & rate limiting, team RBAC resolution, WebP avatar sanitization |
| **Domain Services** | `scanner.py`, `importer.py`, `upload_stream.py`, `services.py`, `editor.py`, `order_key.py`, `presence.py`, `realtime.py`, `storage.py` | Dataset scanning, archive/local import, dataset/episode queries, non-destructive edits & O(1) Undo/Redo, presence/locks, SSE hub, storage metrics |
| **Media, Cache & Export** | `video_frame.py`, `video_sprites.py`, `telemetry_blocks.py`, `exporter.py`, `export_jobs.py`, `video_export.py` | Single-frame extraction, `10×10` WebP sprite sheets, `TLB1` telemetry blocks, frame-exact Parquet/MP4 ZIP export |
| **Persistence & Schemas** | `database.py`, `models.py` | PostgreSQL SQLAlchemy 2.0 ORM models, idempotent `init_db()` migrations, Pydantic v2 schemas |

---

## 4. Frontend Layering (`frontend/src/`)

High-frequency playback/scrubbing state is decoupled from React component state so 60fps playback loops do not trigger full-tree re-renders.

| Layer | Key Paths | Responsibilities |
| :--- | :--- | :--- |
| **Routing & Pages** | `App.tsx`, `main.tsx`, `pages/{RootRedirectPage,LoginPage,HomePage,DatasetsPage,DatasetStudioPage,TeamsIndexPage,TeamDetailPage,SettingsPage}.tsx` | React Router v7 lazy-loaded SPA routes and page layouts |
| **UI Components** | `components/` (`WorkspaceShell.tsx`, `CurationStudio.tsx`, `EpisodeSidebar.tsx`, `CameraGrid.tsx`, `TelemetryGraph.tsx`, `TimelineControls.tsx`, `InspectorPane.tsx`, `CollaboratorsPopover.tsx`, `ConflictResolutionDialog.tsx`, `settings/*`, `teams/*`, `ui/*`) | `@base-ui/react`-based `shadcn` primitives and `lucide-react` icons for the 3-pane Studio, Settings, and Team views |
| **High-Frequency Stores (Outside React)** | `lib/playbackStore.ts`, `lib/spritePreviewStore.ts`, `lib/telemetryBlockStore.ts`, `lib/lruCache.ts` | 60fps playhead synchronization, `<canvas>` sprite rendering, and `TLB1` telemetry block LRU caching |
| **Client, State & Logic** | `lib/api.ts`, `lib/collaboration.ts`, `lib/useEpisodePresence.ts`, `lib/settings.ts`, `lib/workspacePreferences.ts`, `lib/theme.ts`, `lib/i18n.ts`, `lib/locales/{en,ja,types}.ts` | API client, `409`/`423` handling, presence/idle-lock timers, storage-safe preferences, EN/JA i18n |
| **Type Definitions** | `types/rovon.ts` | TypeScript strict interfaces mirroring Backend Pydantic schemas |

---

## 5. Testing Pyramid & CI (`.github/workflows/`)

| Layer | Commands / Paths | Scope |
| :--- | :--- | :--- |
| **Backend Lint & Integration** | `uv run ruff check src tests`, `uv run python -m unittest discover -s tests` (`backend/tests/`) | Live PostgreSQL + outer transaction / per-request `SAVEPOINT` rollback covering auth boundaries, errors, presence/locks, and I/O contracts |
| **Frontend Lint, Types & Unit** | `npm run lint`, `npx tsc --noEmit`, `npm run test` (`frontend/src/**/__tests__/`) | Vitest pure-logic, store, validation, and i18n unit tests |
| **Frontend Mock E2E** | `npm run test:e2e` (`frontend/e2e/`, `vite preview` + `mockRovonApi.ts`) | Playwright Chromium smoke flows |
| **Full-Stack E2E** | `bash scripts/run_fullstack_e2e.sh` (`frontend/e2e-fullstack/`) | Live PostgreSQL + single-process FastAPI (`frontend/dist`) + generated dummy dataset |
| **CI & Security** | `.github/workflows/ci.yml`, `.github/workflows/security.yml` | 4 parallel CI jobs (`backend-tests`, `frontend-checks`, `frontend-e2e`, `fullstack-e2e`) and `pip-audit` / `npm audit` |
