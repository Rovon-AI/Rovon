# Rovon Documentation

English | [日本語](./ja/README.md)

This directory contains the architecture, setup, database schema, API / RBAC, and feature design documentation for **Rovon**.  
For contribution workflow, core engineering rules, and PR checklists, see [CONTRIBUTING.md](../CONTRIBUTING.md). For user-facing quick-start guides, see [README.md](../README.md) ([日本語](../README.ja.md)).

> [!NOTE]
> Keep both English (`docs/`) and Japanese (`docs/ja/`) documentation synchronized whenever specifications change.

---

## Core Specifications (`docs/`)

| Document | Scope | Status |
| :--- | :--- | :--- |
| [architecture.md](./architecture.md) | System architecture, single-origin serving, Backend / Frontend layering, reference-separated design, testing pyramid, and CI | Implemented |
| [setup-and-env.md](./setup-and-env.md) | PostgreSQL / `uv` / `npm` setup, single-server vs. HMR dev modes, CLI (`team_cli.py`), and environment variable reference | Implemented |
| [database-schema.md](./database-schema.md) | All 10 PostgreSQL tables, constraints & indexes, two-layer non-destructive curation, and idempotent `init_db()` migrations | Implemented |
| [api-and-rbac.md](./api-and-rbac.md) | Cookie session auth, CSRF & rate limiting, `Team → Dataset` RBAC, and full REST / media / SSE endpoint map | Implemented |

---

## Feature Design Specifications (`docs/design/`)

| Document | Scope | Status |
| :--- | :--- | :--- |
| [dataset-ingestion-and-storage.md](./design/dataset-ingestion-and-storage.md) | Scanning, ZIP/local import, boundary validation, per-team UUID storage, `10×10` WebP sprite & `TLB1` caches, and async ZIP export | Implemented |
| [studio-editor.md](./design/studio-editor.md) | 3-pane Curation Studio UI, zero-rerender 60fps playback stores, Trim / Split / Merge / Reorder / Unmerge / Soft Delete, and actor-scoped O(1) Undo/Redo | Implemented |
| [multi-user-collaboration.md](./design/multi-user-collaboration.md) | Real-time presence, optional per-team episode auto-lock (`45s` TTL / `15s` heartbeat / `150s+30s` paused-only idle release), `409` conflict resolution, SSE | Implemented (future extensions noted) |
