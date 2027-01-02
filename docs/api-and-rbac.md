# API Endpoints, Authentication & Team RBAC

English | [日本語](./ja/api-and-rbac.md)

**Status**: Implemented  
**OpenAPI Schema**: Available at `/docs`, `/redoc`, and `/openapi.json` when `ROVON_ENABLE_DOCS=true`.

---

## 1. Authentication, Sessions & Security Boundaries

Implementation: [`auth.py`](../backend/src/rovon_server/auth.py), [`auth_security.py`](../backend/src/rovon_server/auth_security.py), [`session_service.py`](../backend/src/rovon_server/session_service.py), [`auth_router.py`](../backend/src/rovon_server/auth_router.py), [`profile.py`](../backend/src/rovon_server/profile.py)

- **Session Cookies**: Server-side sessions in `user_sessions` (SHA-256 `token_hash`) backed by the `rovon_session` `HttpOnly` cookie. With `ROVON_COOKIE_SECURE=auto`, `Secure` is enabled on HTTPS or `X-Forwarded-Proto: https`.
- **Password Hashing**: `hashlib.scrypt` (`N=16384, r=8, p=1, dklen=32`, 16-byte salt). Passwords must be 5–20 half-width alphanumeric characters.
- **CSRF & Rate Limiting**: State-changing methods (`POST`, `PUT`, `PATCH`, `DELETE`) enforce same-origin / `ROVON_CORS_ORIGINS` Origin/Referer validation. Sliding-window per-IP and per-account limits (`rate_limit.py`) protect login, registration, account deletion, and credential updates.
- **Dev Mode**: `POST /api/auth/dev-login` is enabled only when `ROVON_DEV_AUTH_MODE=true` (returns `404` otherwise).

---

## 2. Team Workspaces & RBAC Model

Implementation: [`authorization.py`](../backend/src/rovon_server/authorization.py), [`teams.py`](../backend/src/rovon_server/teams.py), [`team_members.py`](../backend/src/rovon_server/team_members.py), [`team_router.py`](../backend/src/rovon_server/team_router.py)

- **Workspace Hierarchy (`Team → Dataset`)**:
  - Every user receives a `Personal` workspace (`is_personal=True`) upon registration.
  - A shared `Default` team (`is_default=True`) holds shared/migrated datasets (`ROVON_DEFAULT_TEAM_AUTO_JOIN=true` auto-joins new users as `viewer`; `ROVON_INITIAL_OWNER_USERNAME` or `team_cli.py` designates its `owner`).
- **Roles & Granular Overrides**:
  - Base roles: `owner`, `admin`, `editor`, `viewer`, `custom`.
  - Permission flags (`TeamPermissions`): `can_view`, `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`, `can_manage_team`.
  - Per-member `permissions_json` (`StrictBool` validated) can override `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, and `can_manage_members`.
  - Requests targeting teams, datasets, or episodes outside the caller's memberships are rejected (`404` / `403`) to prevent existence enumeration.

---

## 3. Optimistic Locking & Error Contract

- **Required Version**: All single-episode mutations require `expected_version` (`>= 1`) in the request body or query string; `merge` and `bulk-delete` require `expected_versions` covering every target episode ID. Missing values return `422`.
- **Conflict Response (`409 Conflict`)**: Returns structured detail `{"code": "edit_conflict", "reason": "<reason>", "message": "..."}` where `reason` is one of `"deleted"`, `"structure_changed"`, `"field_conflict"`, or `"history_conflict"`.

---

## 4. Router Endpoint Map (Prefix `/api`)

### Auth, Profile & Users (`auth_router.py`)
- `GET /api/auth/config`, `GET /api/auth/me`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/dev-login`, `POST /api/auth/logout`, `POST /api/auth/delete-account`
- `PATCH /api/auth/username`, `PUT /api/auth/password`, `PATCH /api/auth/profile`
- `PUT /api/auth/profile/avatar`, `DELETE /api/auth/profile/avatar`
- `GET /api/users/{user_id}/avatar` — Same-team WebP avatar delivery (`ETag` / `304` / `Cache-Control: private, no-cache`)

### Team Management (`team_router.py`)
- `GET /api/teams`, `POST /api/teams`
- `GET /api/teams/{team_id}`, `PATCH /api/teams/{team_id}`, `DELETE /api/teams/{team_id}`
- `POST /api/teams/{team_id}/members`, `PATCH /api/teams/{team_id}/members/{user_id}`, `DELETE /api/teams/{team_id}/members/{user_id}`
- `POST /api/teams/{team_id}/transfer-ownership`

### Storage & Cache (`storage_router.py`)
- `GET /api/storage/summary` — Per-team dataset, export artifact, and node-local preview/object cache usage (`Cache-Control: private, no-store`)
- `POST /api/storage/cache/clear` — Clear local preview caches on the handling App server node (`can_edit` on target teams for `all`/`sprites`/`telemetry`; Default-team `can_edit` without `team_id` for shared `target="objects"`)

### Soft Presence (`presence_router.py`)
- `GET /api/datasets/{dataset_id}/presence`, `PUT /api/datasets/{dataset_id}/presence`, `DELETE /api/datasets/{dataset_id}/presence`
- `POST /api/datasets/{dataset_id}/presence/leave` (`navigator.sendBeacon`-compatible)
- `GET /api/teams/{team_id}/presence` — Active participants grouped by dataset within a team

### Workspace, Datasets, Export & SSE (`dataset_router.py` / `hdf5_router.py`)
- `POST /api/scan`, `GET /api/workspace/bootstrap`, `GET /api/datasets`
- `DELETE /api/datasets/{dataset_id}`, `POST /api/datasets/{dataset_id}/move`
- `POST /api/datasets/import` (supports `?async_hdf5=true` returning `202` `{async_job}` on auto-detected HDF5 ZIPs), `POST /api/datasets/import-local`
- **ALOHA / ACT HDF5 Import (`hdf5_router.py`)**:
  - `POST /api/datasets/import-hdf5/sessions`, `PUT /api/datasets/import-hdf5/sessions/{session_id}/files/{file_index}/chunks/{chunk_index}`, `POST /api/datasets/import-hdf5/sessions/{session_id}/commit`, `DELETE /api/datasets/import-hdf5/sessions/{session_id}` (32 MiB proxy-safe chunked multi-file upload)
  - `POST /api/datasets/import-hdf5/jobs` (direct multipart), `POST /api/datasets/import-hdf5/local/jobs` (local path, enforces `ROVON_LOCAL_IMPORT_ALLOWED_ROOTS`)
- **ROS 2 CDR MCAP Import (`mcap_router.py`)**:
  - `POST /api/datasets/import-mcap/inspect-summary` (pre-upload tail slice `<= 8 MiB` + optional `head_magic`), `POST /api/datasets/import-mcap/inspect-local` (enforces `ROVON_LOCAL_IMPORT_ALLOWED_ROOTS`)
  - `POST /api/datasets/import-mcap/sessions`, `PUT /api/datasets/import-mcap/sessions/{session_id}/files/{file_index}/chunks/{chunk_index}`, `POST /api/datasets/import-mcap/sessions/{session_id}/inspect` (unindexed fallback), `POST /api/datasets/import-mcap/sessions/{session_id}/commit` (optional options override), `DELETE /api/datasets/import-mcap/sessions/{session_id}`
  - `POST /api/datasets/import-mcap/jobs` (direct multipart), `POST /api/datasets/import-mcap/local/jobs` (local path, enforces `ROVON_LOCAL_IMPORT_ALLOWED_ROOTS`)
- **Shared Async Import Job Tracking (`hdf5_router.py`)**:
  - `GET /api/datasets/import/jobs/{job_id}`, `POST /api/datasets/import/jobs/{job_id}/cancel` (cross-node PG `NOTIFY`)
- `GET /api/datasets/{dataset_id}/export`, `GET /api/datasets/{dataset_id}/export/estimate`
- `POST /api/datasets/{dataset_id}/export/jobs` (`export_format`: `"lerobot_v3"` | `"hdf5"`, `hdf5_compression`: `"jpeg"` | `"uncompressed"`, `jpeg_quality`: `1..100` default `90`; returns `413` on `ROVON_MAX_EXPORT_BYTES` / free-disk limit), `GET /api/datasets/{dataset_id}/export/jobs/{job_id}`, `GET /api/datasets/{dataset_id}/export/jobs/{job_id}/download`
- `GET /api/datasets/{dataset_id}/events` — SSE stream (`dataset_mutated`, `presence_changed`, `permissions_changed`, `access_revoked`)

### Episodes, History & Editing (`episode_router.py`)
- `GET /api/datasets/{dataset_id}/episodes`, `GET /api/datasets/{dataset_id}/episodes/page` (keyset/offset paginated), `GET /api/datasets/{dataset_id}/episodes/resolved`
- `GET /api/datasets/{dataset_id}/history`, `POST /api/datasets/{dataset_id}/episodes/merge`, `POST /api/datasets/{dataset_id}/episodes/bulk-delete`, `POST /api/datasets/{dataset_id}/undo`, `POST /api/datasets/{dataset_id}/redo`, `POST /api/datasets/{dataset_id}/history/skip`
- `GET /api/episodes/{episode_id}`, `GET /api/episodes/{episode_id}/preview`, `GET /api/episodes/{episode_id}/telemetry`
- `PATCH /api/episodes/{episode_id}/trim`, `POST /api/episodes/{episode_id}/trim/reset`, `PATCH /api/episodes/{episode_id}/task`, `POST /api/episodes/{episode_id}/split`, `PATCH /api/episodes/{episode_id}/clips/reorder`, `POST /api/episodes/{episode_id}/clips/unmerge`, `DELETE /api/episodes/{episode_id}`, `POST /api/episodes/{episode_id}/restore`

### Media, Sprites & Telemetry Blocks (`media_router.py`)
- `GET` / `HEAD /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}` (Range support), `GET` / `HEAD /api/episodes/{episode_id}/videos/{camera_key}`
- `GET /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}/frame`, `GET /api/episodes/{episode_id}/frame/{camera_key}`
- `GET /api/datasets/{dataset_id}/sprites/{camera_key}/{block_index}`, `GET /api/datasets/{dataset_id}/telemetry/blocks/{block_index}`
