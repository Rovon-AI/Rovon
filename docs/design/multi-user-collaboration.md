# Multi-User Collaboration, Presence & Hybrid Conflict Control

**Status**: Implemented (core real-time collaboration is complete; future extension candidates are noted at the bottom)  
**Key Modules**:
- Backend: [`presence.py`](../../backend/src/rovon_server/presence.py), [`presence_router.py`](../../backend/src/rovon_server/presence_router.py), [`realtime.py`](../../backend/src/rovon_server/realtime.py), [`editor.py`](../../backend/src/rovon_server/editor.py), [`teams.py`](../../backend/src/rovon_server/teams.py)
- Frontend: [`collaboration.ts`](../../frontend/src/lib/collaboration.ts), [`useEpisodePresence.ts`](../../frontend/src/lib/useEpisodePresence.ts), [`CollaboratorsPopover.tsx`](../../frontend/src/components/CollaboratorsPopover.tsx), [`ConflictResolutionDialog.tsx`](../../frontend/src/components/ConflictResolutionDialog.tsx), [`TeamGeneralTab.tsx`](../../frontend/src/components/teams/TeamGeneralTab.tsx)

---

## 1. Hybrid Conflict Control Model

Rovon supports both a non-blocking **Soft Presence Mode (default)** and an opt-in per-team **Auto Episode Lock Mode**.

### 1.1 Soft Presence Mode (Default: `teams.episode_auto_lock = false`)

- Allows concurrent editing without blocking while displaying live collaborator avatars on episode rows, the datasets catalog, and the Studio header popover (`CollaboratorsPopover.tsx`).
- **Draft Protection**: Incoming SSE updates do not overwrite active local `taskDraft` or Trim `inFrame`/`outFrame` drafts; instead, an inline banner notifies the user of remote changes.
- **409 Conflict Resolution (`ConflictResolutionDialog.tsx`)**: When a save or Undo/Redo encounters a `version` mismatch (`409 Conflict`), the dialog compares local changes against the latest server state (with `updated_by_user` attribution) and lets the user:
  1. **Adopt latest**: Refresh local state from the server.
  2. **Overwrite with my changes**: Resubmit using the latest server `version`.
  3. **Skip conflicting history step**: On Undo/Redo conflicts, call `POST /api/datasets/{dataset_id}/history/skip` to advance past the conflicting step.

### 1.2 Auto Episode Lock Mode (`teams.episode_auto_lock = true`)

- Enabled by members with `can_manage_members` under `Teams → General` on shared teams (hidden in UI and rejected with `400` on `Personal` teams via `PATCH /api/teams/{id}/settings`). Initial defaults for new shared teams and `Default` are governed by `ROVON_DEFAULT_EPISODE_AUTO_LOCK`.
- **First-Come Lease Locks**:
  - `episode_presence` + partial unique index `uq_episode_presence_active_lock` (`WHERE has_lock IS TRUE AND episode_id IS NOT NULL`) guarantee at most one active lock per episode in PostgreSQL.
  - **Lease TTL**: `45s` (`PRESENCE_LEASE_TTL_S = 45`)
  - **Heartbeat interval**: `15s` (`PRESENCE_HEARTBEAT_INTERVAL_MS = 15_000`, 1/3 TTL)
  - **Join debounce**: `400ms` (`PRESENCE_DEBOUNCE_MS = 400`)
- **Lock Behavior**:
  - Other members can still view, play video, and inspect telemetry on locked episodes; mutating endpoints return HTTP `423 Locked`.
  - Opening the same episode in another tab by the same user triggers automatic lock takeover.
  - `Split` transfers lock ownership to the newly created episode as well.
  - `Owner` / `Admin` can force-release locks via `POST /api/datasets/{id}/episodes/{ep_id}/lock/force-release`.
- **Paused-Only Idle Release**:
  - The inactivity timer (`150s` idle + `30s` countdown warning, `IDLE_LOCK_TIMEOUT_MS` / `IDLE_LOCK_WARNING_MS`) counts **only while playback is paused (`!isPlaying`)** to avoid releasing locks during video playback.

---

## 2. Real-Time Delivery (SSE & PostgreSQL `LISTEN/NOTIFY`)

- `realtime.py` uses PostgreSQL `NOTIFY rovon_dataset_events` (`7500`-byte payload limit) and a single `LISTEN` thread to fan out events over `GET /api/datasets/{dataset_id}/events` (SSE with `15s` heartbeats).
- Event types include dataset curation updates, `presence_changed`, and `team_settings_changed`.
- Disconnecting SSE or triggering `pagehide` (`POST /api/datasets/{dataset_id}/presence/leave` via `navigator.sendBeacon`) immediately releases presence and locks.

---

## 3. Future Extension Candidates (Not Yet Implemented)

- **Field-level auto-merge / CRDT**: Currently conflict resolution operates at the episode `version` level via `409` manual diff resolution.
- **Persistent team audit log**: Dedicated long-term audit storage for team activity feeds (`TeamActivityTab.tsx`) is not yet implemented.
