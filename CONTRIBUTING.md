# Contributing to Rovon

Thank you for your interest in contributing to **Rovon**! Issues and Pull Requests in both **English** and **Japanese** are welcome.

---

## Development Workflow

1. Create a feature or fix branch from `main` (e.g., `feat/my-feature` or `fix/issue-description`).
2. Follow the setup instructions in [README.md](./README.md) (or [README.ja.md](./README.ja.md)) to configure PostgreSQL, Backend (`uv`), and Frontend (`npm`).
3. Implement your changes following the architectural principles below.
4. Run all backend tests and frontend checks before opening a Pull Request.

---

## Architectural Principles

1. **Reference-Separated LeRobot v3.0+ Loader**:
   - Do not add `lerobot` or `torch` as runtime dependencies. Read and write datasets directly via standard Parquet (`pyarrow` / `pandas`), MP4 (`av`), and JSON specifications.
2. **Two-Layer Non-Destructive Curation on PostgreSQL**:
   - Keep immutable source episode metadata (`episodes`) separate from user curation states (`curated_episodes` and `edit_operations`). Re-scanning datasets must never overwrite existing curation edits.
   - Because multiple developers share this codebase, if you modify existing database columns or constraints, ensure backward compatibility or document migration steps clearly (`init_db()` runs idempotent migrations for `curated_episodes.sort_key`, `curated_episodes.version`, `curated_episodes.frame_count`, and `edit_operations`; `create_all()` alone only creates missing tables).
3. **Unidirectional Layer Dependencies**:
   - **Backend (`backend/src/rovon_server/`)**: API router boundary → domain/use-case modules → persistence/schema models. Keep routers thin and avoid holding DB sessions during heavy file or media I/O.
   - **Frontend (`frontend/src/`)**: UI components → state/sync stores/API clients → type definitions. Keep high-frequency playback synchronization decoupled from React component state to avoid full-tree re-renders.
4. **UI Consistency & Safe Browser Storage Access**:
   - Use `@base-ui/react`-based `shadcn/ui` components and `lucide-react`. If you add a new component under `frontend/src/components/ui/`, list it in the Third-Party Components section of both `README.md` and `README.ja.md`.
   - Guard `window` and `localStorage` accesses so pure-logic tests running in Node (`vitest`) and restricted browser storage contexts remain safe.
5. **Original Implementation & License Hygiene**:
   - All application logic and UI must be original implementations. Never copy, adapt, or port source code, UI layouts, CSS, configurations, or logic from similar external dataset viewer or annotation tools.
   - Only use standard open-source packages managed via `backend/pyproject.toml` and `frontend/package.json` or properly attributed UI primitives.
6. **Input Validation & Resource Hygiene**:
   - Validate all external inputs, archive entries, and user-supplied paths at the boundary (blocking path traversal / Zip Slip and unsafe symlinks).
   - Always release temporary files, staging directories, streams, and database sessions in `try ... finally` blocks, even on exceptions or cancelled requests.

---

## Running Tests & Checks

### Backend Lint & Integration Tests (Live PostgreSQL)

Ensure `DATABASE_URL` is configured in `.env` or your shell environment:

```bash
cd backend && uv run ruff check src tests
cd backend && uv run python -m unittest discover -s tests
```

Tests run against PostgreSQL and isolate each test case inside a rolled-back outer transaction (`SAVEPOINT` per HTTP request).

### Frontend Lint, Type Check, Unit Tests, E2E & Production Build

```bash
cd frontend && npm run lint && npx tsc --noEmit && npm run test && npm run build
```

To run the Playwright smoke E2E suite (install Chromium once via `npx playwright install chromium`):

```bash
cd frontend && npm run test:e2e
```

To run the full-stack integration E2E suite against live PostgreSQL + single-process FastAPI serving the built Vite SPA (from the repository root):

```bash
bash scripts/run_fullstack_e2e.sh
```

---

## License & Contributor Agreement

By submitting a Pull Request or Contribution to **Rovon**, you agree that your contribution will be licensed under the [Apache License, Version 2.0](./LICENSE), and you grant **PaisyaluAI** the right to use, reproduce, modify, sublicense, and distribute your contribution as part of Rovon (including commercial support and enterprise distributions).

---

## Pull Request Checklist

- [ ] Backend passes `uv run ruff check src tests` and unit/integration tests pass without leaving test artifacts behind.
- [ ] Frontend passes `npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`, and `npm run test:e2e` with zero errors (plus `bash scripts/run_fullstack_e2e.sh` for end-to-end changes).
- [ ] Any user-facing changes (setup, environment variables, shortcuts, or UI primitives) are updated in both `README.md` and `README.ja.md`.
- [ ] Temporary files, local datasets (`data/datasets/`), and `.env` are not committed.
