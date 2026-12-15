# Contributing to Rovon

Thank you for your interest in contributing to **Rovon**! Issues and Pull Requests in both **English** and **Japanese** are welcome.

---

## Development Setup & Workflow

1. Create a feature or fix branch from `main` (e.g., `feat/my-feature` or `fix/issue-description`).
2. Follow [README.md](./README.md) (or [README.ja.md](./README.ja.md)) and [docs/setup-and-env.md](./docs/setup-and-env.md) to configure PostgreSQL (`DATABASE_URL`), Backend (`uv`), and Frontend (`npm`).
3. Implement your changes in accordance with the core engineering rules below and the detailed specifications in [`docs/`](./docs/README.md).
4. Run all Backend and Frontend checks before opening a Pull Request.

---

## Core Engineering Rules

1. **Reference-Separated LeRobot v3.0+ Design**: Do not add `lerobot` or `torch` dependencies. Read and write datasets directly via Parquet (`pyarrow` / `pandas`), MP4 (`av`), and JSON.
2. **PostgreSQL & Non-Destructive Two-Layer Curation**: Keep immutable source metadata (`episodes`) separate from user edits (`curated_episodes`, `edit_operations`). When adding columns or constraints to existing tables, always add idempotent migrations in `init_db()` (`database.py`) because `create_all()` only creates missing tables.
3. **Unidirectional Layer Dependencies**: Keep Backend routers thin (no heavy I/O inside DB sessions) and decouple Frontend high-frequency playback loops from React component state.
4. **UI Consistency & Storage Safety**: Use `@base-ui/react`-based `shadcn` components and `lucide-react`. List any new primitives added under `frontend/src/components/ui/` in both `README.md` and `README.ja.md`, and guard `window` / `localStorage` accesses for Vitest.
5. **Clean-Room Original Implementation**: Never copy, adapt, or port source code, UI layouts, CSS, or logic from similar external dataset viewer or annotation tools. Only use standard OSS dependencies (`backend/pyproject.toml`, `frontend/package.json`) or properly attributed UI primitives.
6. **Input Validation & Resource Hygiene**: Validate all external inputs, archive entries, and paths at the boundary (blocking Zip Slip / path traversal and unsafe symlinks), and always release temporary files, streams, and DB sessions in `try ... finally` blocks.

---

## Documentation Index (`docs/` & `docs/ja/`)

Keep both English (`docs/`) and Japanese (`docs/ja/`) documentation synchronized on every relevant change.

- [docs/README.md](./docs/README.md) ([日本語](./docs/ja/README.md)) — Documentation index & implementation status
- [docs/architecture.md](./docs/architecture.md) ([日本語](./docs/ja/architecture.md)) — System architecture, single-origin serving, layer structure, and CI
- [docs/setup-and-env.md](./docs/setup-and-env.md) ([日本語](./docs/ja/setup-and-env.md)) — Setup, run modes, CLI, and environment variable reference
- [docs/database-schema.md](./docs/database-schema.md) ([日本語](./docs/ja/database-schema.md)) — PostgreSQL tables, indexes, and idempotent migration rules
- [docs/api-and-rbac.md](./docs/api-and-rbac.md) ([日本語](./docs/ja/api-and-rbac.md)) — Authentication, team RBAC, and REST API endpoints
- [docs/design/dataset-ingestion-and-storage.md](./docs/design/dataset-ingestion-and-storage.md) ([日本語](./docs/ja/design/dataset-ingestion-and-storage.md)) — Dataset scanning, import, cache (`sprites` / `TLB1`), and ZIP export
- [docs/design/studio-editor.md](./docs/design/studio-editor.md) ([日本語](./docs/ja/design/studio-editor.md)) — 3-pane Curation Studio UI, 60fps playback, and actor-scoped O(1) Undo/Redo
- [docs/design/multi-user-collaboration.md](./docs/design/multi-user-collaboration.md) ([日本語](./docs/ja/design/multi-user-collaboration.md)) — Real-time presence, optional auto-lock, SSE, and 409 conflict resolution

---

## Running Tests & Checks

```bash
# Backend Lint, Live PostgreSQL SAVEPOINT Integration Tests & Coverage (report-only)
cd backend && uv run ruff check src tests
cd backend && uv run python -m unittest discover -s tests
cd backend && uv run coverage run -m unittest discover -s tests && uv run coverage report

# Frontend Lint, Type Check, Vitest Unit Tests, Coverage (report-only) & Production Build
cd frontend && npm run lint && npx tsc --noEmit && npm run test && npm run build
cd frontend && npm run test:coverage

# Frontend Playwright Mock E2E (install Chromium once via `npx playwright install chromium`)
cd frontend && npm run test:e2e

# Full-Stack Integration E2E (Live PostgreSQL + single-process FastAPI)
bash scripts/run_fullstack_e2e.sh
```

---

## License & Contributor Agreement

By submitting a Pull Request or Contribution to **Rovon**, you agree that your contribution will be licensed under the [Apache License, Version 2.0](./LICENSE), and you grant **Rovon-AI** the right to use, reproduce, modify, sublicense, and distribute your contribution as part of Rovon (including commercial support and enterprise distributions).

---

## Pull Request Checklist

- [ ] Backend passes `uv run ruff check src tests` and `uv run python -m unittest discover -s tests`.
- [ ] Frontend passes `npm run lint`, `npx tsc --noEmit`, `npm run test`, `npm run build`, and `npm run test:e2e` (plus `bash scripts/run_fullstack_e2e.sh` for end-to-end changes).
- [ ] Relevant documentation in both `docs/` (EN) and `docs/ja/` (JA), as well as `README.md` / `README.ja.md`, is updated in sync when behavior, environment variables, or UI primitives change.
- [ ] Temporary files, local datasets (`data/datasets/`), and `.env` are not committed.
