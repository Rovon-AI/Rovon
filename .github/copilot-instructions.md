# Copilot instructions

## Architecture

Rovon is a LeRobot v3.0+ dataset inspection and curation web app. In production, one FastAPI process serves both `/api/*` and the built React SPA from `frontend/dist/`; frontend development uses Vite on port 3000 and proxies API requests to the backend.

- **Backend:** `backend/src/rovon_server/` follows a downward dependency flow: thin FastAPI routers validate requests and map domain errors to HTTP responses; services handle use cases and I/O; SQLAlchemy models and Pydantic schemas define persistence and API data.
- **Frontend:** `frontend/src/` is a React 19, React Router, TypeScript SPA. Components use API/client and state modules under `lib/`. Keep high-frequency playback, rendering, and synchronization state in external stores rather than React component state so playback does not trigger broad re-renders.
- **Dataset and curation model:** The backend reads the public LeRobot file formats directly (Parquet, MP4, JSON); it does not depend on `lerobot` or `torch`. PostgreSQL stores dataset metadata and edits. `episodes` mirrors source data; `curated_episodes` and `edit_operations` hold non-destructive edits and undo/redo history. Rescanning must not overwrite edits. Dataset files and generated media/telemetry caches live under `data/`.

For detailed contracts, see `docs/architecture.md`, `docs/database-schema.md`, `docs/api-and-rbac.md`, and the relevant `docs/design/` documents.

## Build, test, and lint

Run backend commands from the repository root as shown, or from `backend/` after removing the `cd backend &&` prefix. Backend tests use a live PostgreSQL database and transaction/savepoint isolation; configure `DATABASE_URL` with the `postgresql+psycopg://` scheme.

```bash
# Backend lint and full test suite
cd backend && uv run ruff check src tests
cd backend && uv run python -m unittest discover -s tests -v

# One backend test method (replace with the test method name)
cd backend && uv run python -m unittest discover -s tests -k test_method_name -v

# Frontend lint, type check, unit tests, and production build
cd frontend && npm run lint
cd frontend && npx tsc --noEmit
cd frontend && npm run test
cd frontend && npm run build

# One Vitest file or test name
cd frontend && npm run test -- src/lib/__tests__/settings.test.ts
cd frontend && npm run test -- -t "test name"

# Playwright mock E2E and one E2E spec
cd frontend && npm run test:e2e
cd frontend && npx playwright test e2e/auth-and-account-delete.spec.ts

# PostgreSQL + FastAPI full-stack E2E
bash scripts/run_fullstack_e2e.sh
```

Install backend dependencies with `uv sync --project backend` and frontend dependencies with `cd frontend && npm ci`. Full-stack E2E and backend integration tests require PostgreSQL; Playwright requires Chromium (`cd frontend && npx playwright install chromium`).

## Repository conventions

- **Database changes:** PostgreSQL is the supported database, using SQLAlchemy 2.0 and native PostgreSQL types. `Base.metadata.create_all()` does not update existing tables; add idempotent migration logic to `init_db()` in `database.py` when changing an existing schema.
- **Layer boundaries and resource safety:** Keep routers focused on HTTP concerns and domain services independent of FastAPI where practical. Validate external input, uploaded archives, and paths at the boundary; prevent traversal and unsafe symlink access, and release temporary files, streams, and database sessions on both success and failure.
- **Frontend state and browser APIs:** Keep playback/rendering loops decoupled from React state. Guard `window` and `localStorage` access so modules and tests work in non-browser environments.
- **UI and localization:** Use the existing `@base-ui/react`-based shadcn primitives and `lucide-react`; keep user-facing strings localized in English and Japanese via `frontend/src/lib/i18n.ts` and `frontend/src/lib/locales/`. Preserve the compact, high-density engineering-tool visual style rather than adding decorative gradients, heavy shadows, or unnecessary card layouts. If adding a UI primitive under `frontend/src/components/ui/`, document it in both `README.md` and `README.ja.md`.
- **Testing:** Backend tests are `unittest` cases against real PostgreSQL. Frontend Vitest tests cover pure logic, stores, and API/client behavior; Playwright covers user flows, with `e2e-fullstack/` for flows requiring the real backend and database.
- **Documentation and licensing:** Keep relevant English and Japanese documentation in sync when behavior, setup, environment variables, or UI primitives change. Implement Rovon-specific behavior from scratch; do not copy or adapt code, layouts, CSS, or logic from similar external dataset viewers.
