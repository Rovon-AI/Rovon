# API Endpoints, Authentication & Team RBAC

**Status**: Implemented  
**OpenAPI Schema**: Available at `/docs` (Swagger UI), `/redoc`, and `/openapi.json` when `ROVON_ENABLE_DOCS=true`.

---

## 1. Authentication, Sessions & Security Boundaries

Implementation: [`backend/src/rovon_server/auth.py`](../backend/src/rovon_server/auth.py), [`auth_router.py`](../backend/src/rovon_server/auth_router.py), [`profile.py`](../backend/src/rovon_server/profile.py)

- **Session Cookies**: Server-side sessions in `user_sessions` (SHA-256 `token_hash`) backed by the `rovon_session` HttpOnly cookie. With `ROVON_COOKIE_SECURE=auto`, `Secure` is enabled on HTTPS or `X-Forwarded-Proto: https`.
- **Password Hashing**: `hashlib.scrypt` (`N=16384, r=8, p=1, dklen=32`, 16-byte salt). Passwords must be 5–20 half-width alphanumeric characters.
- **CSRF Protection**: State-changing methods (`POST`, `PUT`, `PATCH`, `DELETE`) enforce same-origin / `ROVON_CORS_ORIGINS` Origin/Referer validation.
- **Rate Limiting**: Sliding-window per-IP and per-account limits on login, registration, account deletion, and credential updates.
- **Dev Mode**: `POST /api/auth/dev-login` is enabled only when `ROVON_DEV_AUTH_MODE=true` (returns `404` otherwise).

---

## 2. Team Workspaces & RBAC Model

Implementation: [`backend/src/rovon_server/authorization.py`](../backend/src/rovon_server/authorization.py), [`teams.py`](../backend/src/rovon_server/teams.py), [`team_router.py`](../backend/src/rovon_server/team_router.py)

- **Workspace Hierarchy (`Team → Dataset`)**:
  - Every user receives a dedicated `Personal` workspace (`is_personal=True`) upon registration.
  - A shared `Default` team (`is_default=True`) holds legacy/shared datasets (`ROVON_DEFAULT_TEAM_AUTO_JOIN=true` auto-joins new users as `viewer`; `ROVON_INITIAL_OWNER_USERNAME` or `team_cli.py` designates its `owner`).
- **Roles & Granular Overrides**:
  - Base roles: `owner`, `admin`, `editor`, `viewer`, `custom`.
  - Permission flags (`TeamPermissions`): `can_view`, `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`, `can_manage_team`.
  - Per-member `permissions_json` (`StrictBool` validated) can override `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, and `can_manage_members`.
  - Requests targeting teams, datasets, or episodes outside the caller's memberships are rejected (`404` / `403`) to prevent existence enumeration.

---

## 3. Router Endpoint Map

### Auth, Profile & Users (`auth_router.py`)
- `GET /api/auth/config`, `GET /api/auth/me`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/dev-login`, `POST /api/auth/logout`, `POST /api/auth/delete-account`
- `PATCH /api/auth/username`, `PUT /api/auth/password`, `PATCH /api/auth/profile`
- `PUT /api/auth/profile/avatar`, `DELETE /api/auth/profile/avatar`
- `GET /api/users/{user_id}/avatar` — Same-team WebP avatar delivery (`ETag` / `304` / `Cache-Control: private, no-cache`)

### Team Management (`team_router.py`, prefix `/api/teams`)
- `GET /api/teams`, `POST /api/teams`
- `GET /api/teams/{team_id}`, `PATCH /api/teams/{team_id}`, `DELETE /api/teams/{team_id}`
- `PATCH /api/teams/{team_id}/settings` — Toggle `episode_auto_lock` on shared teams (`Personal` teams return `400`)
- `POST /api/teams/{team_id}/members`, `PATCH /api/teams/{team_id}/members/{user_id}`, `DELETE /api/teams/{team_id}/members/{user_id}`
- `POST /api/teams/{team_id}/transfer-ownership`

### Storage & Cache (`storage_router.py`, prefix `/api/storage`)
- `GET /api/storage/summary` — Per-team dataset and preview cache usage (`Cache-Control: private, no-store`)
- `POST /api/storage/cache/clear` — Clear preview caches (requires `can_edit` on the target team)

### Presence & Locks (`presence_router.py`, prefix `/api`)
- `GET /api/datasets/{dataset_id}/presence`, `PUT /api/datasets/{dataset_id}/presence`, `DELETE /api/datasets/{dataset_id}/presence`
- `POST /api/datasets/{dataset_id}/presence/leave` (`navigator.sendBeacon`-compatible)
- `POST /api/datasets/{dataset_id}/episodes/{episode_id}/lock/force-release` (Owner/Admin only)
- `GET /api/teams/{team_id}/presence` — Active participants grouped by dataset within a team

### Workspace, Datasets, Curation & Media (`routers.py`, prefix `/api`)
- **Scan, Bootstrap & Dataset Management**:
  - `POST /api/scan`, `GET /api/workspace/bootstrap`, `GET /api/datasets`
  - `DELETE /api/datasets/{dataset_id}`, `POST /api/datasets/{dataset_id}/move`
  - `POST /api/datasets/import`, `POST /api/datasets/import-local`
- **Export & SSE**:
  - `GET /api/datasets/{dataset_id}/export`
  - `POST /api/datasets/{dataset_id}/export/jobs`, `GET /api/datasets/{dataset_id}/export/jobs/{job_id}`, `GET /api/datasets/{dataset_id}/export/jobs/{job_id}/download`
  - `GET /api/datasets/{dataset_id}/events` (Server-Sent Events)
- **Episodes, History & Editing**:
  - `GET /api/datasets/{dataset_id}/episodes` (paginated), `GET /api/datasets/{dataset_id}/episodes/metadata`, `GET /api/datasets/{dataset_id}/episodes/clips`
  - `GET /api/datasets/{dataset_id}/history`, `POST /api/datasets/{dataset_id}/episodes/merge`, `POST /api/datasets/{dataset_id}/undo`, `POST /api/datasets/{dataset_id}/redo`, `POST /api/datasets/{dataset_id}/history/skip`
  - `GET /api/episodes/{episode_id}`, `GET /api/episodes/{episode_id}/preview`, `GET /api/episodes/{episode_id}/telemetry`
  - `PATCH /api/episodes/{episode_id}/trim`, `POST /api/episodes/{episode_id}/trim/reset`, `PATCH /api/episodes/{episode_id}/task`, `POST /api/episodes/{episode_id}/split`, `PATCH /api/episodes/{episode_id}/clips/reorder`, `POST /api/episodes/{episode_id}/clips/unmerge`, `DELETE /api/episodes/{episode_id}`, `POST /api/episodes/{episode_id}/restore`
- **Media, Sprites & Telemetry Blocks**:
  - `GET /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}` (`GET`/`HEAD`, Range support), `GET /api/episodes/{episode_id}/videos/{camera_key}` (`GET`/`HEAD`)
  - `GET /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}/frame`, `GET /api/episodes/{episode_id}/frame/{camera_key}`
  - `GET /api/datasets/{dataset_id}/sprites/{camera_key}/{block_index}`, `GET /api/datasets/{dataset_id}/telemetry/blocks/{block_index}`
