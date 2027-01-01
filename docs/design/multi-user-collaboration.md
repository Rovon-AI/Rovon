# Multi-User Collaboration, Soft Presence & Optimistic Concurrency

English | [日本語](../ja/design/multi-user-collaboration.md)

**Status**: Implemented

Rovon uses a unified **Soft Presence + Strict Optimistic Concurrency + Safe 3-Way Auto-Merge** model (referred to as **Route A**).

---

## 1. Design Rationale: Why Soft Presence Instead of Exclusive Locks?

Earlier designs offered an optional per-team exclusive Auto-Lock (`423 Locked`, idle timeout timers, and Admin force-release). Exclusive locks were **removed completely** for three practical reasons:

1. **Unnecessary blocking on orthogonal work**: In robotics curation, one member often fixes `Task` labels while another adjusts `Trim` bounds on the same episode. Exclusive locks block non-overlapping edits even when no data conflict exists.
2. **Idle-timer friction**: Switching to another tab or app for 1–2 minutes to read annotation guidelines or team chat caused unexpected lock releases and forced mode switches back to read-only.
3. **Shortcut & UX contradictions**: Auto-Lock forced an awkward split between "viewing mode" and "locked editing mode", breaking keyboard shortcuts (`I`/`O`/`S`/`Delete`) when an episode was opened without a lock.

Instead, Rovon never locks episodes on the server. Any member with `can_edit` can edit immediately, while **soft presence** signals who is looking at what and **optimistic locking + 3-way merge** protects data integrity at save time.

---

## 2. Soft Presence & In-Memory SSE Hub

### 2.1 Presence Lifecycle

- **Scoped Actor ID**: Each browser tab generates an actor ID (`X-Rovon-Actor-Id`), scoped server-side as `<user_id>:<client_actor_id>` so tabs from the same user remain distinct and cannot spoof another user's Undo stack.
- **Debounced Join & Heartbeat (`useEpisodePresence.ts`)**: Episode switches debounce `PUT /api/datasets/{dataset_id}/presence` by `400ms` (`PRESENCE_DEBOUNCE_MS`) so holding arrow keys (`↑`/`↓`) does not spam PostgreSQL. Active tabs renew every `15s` (`PRESENCE_HEARTBEAT_INTERVAL_MS`), and expired rows are pruned after `45s` (`PRESENCE_LEASE_TTL_S`).
- **Clean Unload & Reconnect ABA Protection**: Tabs fire `POST /api/datasets/{dataset_id}/presence/leave` via `navigator.sendBeacon` / `keepalive` on `pagehide`. When an SSE stream closes, `DatasetEventHub.has_actor(dataset_id, actor_id)` checks whether a newer SSE connection for the same tab is already registered before deleting presence—preventing a slow teardown from wiping a freshly reloaded tab's presence.
- **Immediate Permission Sync**: When an Owner/Admin demotes a member to `viewer` or removes them (`team_members.py`), `sync_member_presence_permissions()` updates or deletes their active `episode_presence` rows immediately and emits `presence_changed` + `access_changed` (`permissions_changed` on SSE).

### 2.2 Why PostgreSQL `LISTEN/NOTIFY` + In-Memory Hub (and Single-Process Constraint)

- **Why not DB polling?** Polling `curated_episodes` and `episode_presence` from every open Studio tab every second wastes DB connections and adds latency.
- **How delivery works (`realtime.py`)**: Mutations emit a transactional `pg_notify('rovon_dataset_events', payload)` inside the committing PostgreSQL transaction. A single background `LISTEN` thread receives committed payloads and fans them out in memory (`DatasetEventHub`) to active SSE subscribers (`GET /api/datasets/{dataset_id}/events`, `15s` heartbeat pings).
- **Multi-server fan-out & process-local boundaries**: Every App server/worker runs its own PostgreSQL `LISTEN rovon_dataset_events` thread, so `dataset_mutated`, `presence_changed`, `access_changed`, and `job_cancel_requested` **do fan out across multiple servers** (and reconnect triggers an automatic `requires_window_sync=True` resync). Only local preview/object caches (`ROVON_CACHE_DIR`), sliding-window rate limiters, and the in-process `DatasetEventHub.has_actor()` fast check remain per-process; SSE teardown uses a `5s` `last_heartbeat_at` grace window so a disconnect on Server A does not wipe active presence just renewed on Server B.
- **Search/Filter Stability (`useStudioEvents.ts`)**: `useStudioEvents` reads `silentlySyncDatasetWindow` and `loadTeamWorkspace` through refs so `useEffect` depends only on `[selectedDatasetId, currentUserId]`. Typing in the episode search bar or toggling "Show deleted" never closes SSE or drops presence.

---

## 3. Clean Viewing vs. Dirty Editing State Machine

**Goal & Accident Prevention**: Overwriting `EpisodeDetail` blindly on every SSE event silently replaces the user's `baseVersion` mid-edit (causing the 409 diff dialog to never appear and silently clobbering another user's work). Conversely, freezing the screen the moment an episode is opened causes needless 409 errors for users who are only watching playback without editing.

```mermaid
stateDiagram-v2
  [*] --> CleanViewing: Open or switch episode
  CleanViewing --> CleanViewing: SSE dataset_mutated (auto-follow fresh state & version)
  CleanViewing --> DirtyEditing: EditTab input differs from synced baseline
  DirtyEditing --> CleanViewing: User reverts input back to baseline (derived false)
  DirtyEditing --> DirtyEditing: SSE dataset_mutated (baseVersion stays fixed; banner shown)
  DirtyEditing --> CleanViewing: Click "Apply latest" (partial merge) or Save succeeds
```

### Derived `hasLocalEditIntent` & Partial "Apply Latest"

1. **Derived dirty detection (`computeEditDraftDirtyState` in `collaboration.ts`)**: `hasLocalEditIntent` is **not** a manual boolean flag; it is computed as `taskDraft !== syncedBaseline.task || inFrame !== 0 || outFrame !== syncedBaseline.maxFrame`. Reverting typed text or trim inputs back to the server baseline automatically returns the Studio to `CleanViewing` auto-follow.
2. **Tab persistence**: `InspectorPane.tsx` mounts `<TabsContent value="edit" keepMounted>` so switching briefly to `Overview` does not discard `taskDraft` or reset dirty state.
3. **Partial "Apply Latest" (`mergePartialRemoteEpisodeDrafts`)**: When a remote member updates the episode while `hasLocalEditIntent` is `true`, `StudioNotificationBanner.tsx` shows a slim banner below `HeaderBar` (`Apply latest`). Clicking it fetches the latest server state and updates `baseVersion` and any **unedited** fields while **preserving** the user's edited field (e.g., keeping `taskDraft` intact while syncing new frame bounds, clamping dirty trim bounds if the episode shrank).
4. **Immediate shortcuts vs. drafts**: `EditTab` inputs (`In`/`Out`/`Task`) update local drafts (`hasLocalEditIntent = true`), whereas `TimelineControls` / keyboard shortcuts (`I`/`O`/`S`/`Delete`) fire immediate API mutations using the current `baseVersion`.

---

## 4. Optimistic Locking, 3-Way Auto-Merge & 409 Conflict Rules

Every single-episode and bulk mutation **requires** `expected_version` (or `expected_versions` map collected from `allEpisodes` summaries without N+1 detail fetches). Missing versions are rejected with `422`.

### 4.1 Per-Scope Version Columns (`curated_episodes`)

Alongside `version`, each `CuratedEpisode` row tracks four scope-specific integer versions:

- `task_updated_version`
- `clips_updated_version`
- `deleted_updated_version`
- `structure_updated_version` (set on `split`, `merge`, `unmerge`)

### 4.2 Decision Flow (`resolve_optimistic_concurrency` in `editor_common.py`)

```mermaid
flowchart TD
  Start["Mutation arrives with expected_version"]
  CheckMatch{"expected_version == ce.version?"}
  Clean["Apply directly & bump version"]
  CheckStruct{"structure_updated_version > expected_version<br/>OR op_scope == structure?"}
  ErrStruct["409 reason: structure_changed<br/>(Overwrite disabled)"]
  CheckDel{"deleted_updated_version > expected_version<br/>OR op_scope == deleted?"}
  ErrDel["409 reason: deleted<br/>(Overwrite disabled)"]
  CheckOverlap{"Same scope modified?<br/>(task vs task, or clips vs clips)"}
  ErrField["409 reason: field_conflict<br/>(Diff modal allows Overwrite)"]
  AutoMerge["3-Way Auto-Merge!<br/>Apply independent field, set auto_merged=true"]

  Start --> CheckMatch
  CheckMatch -->|Yes| Clean
  CheckMatch -->|No| CheckStruct
  CheckStruct -->|Yes| ErrStruct
  CheckStruct -->|No| CheckDel
  CheckDel -->|Yes| ErrDel
  CheckDel -->|No| CheckOverlap
  CheckOverlap -->|Yes| ErrField
  CheckOverlap -->|No| AutoMerge
```

### 4.3 Why Deletion & Structural Changes Never Auto-Merge

- **Deletion (`is_deleted`) vs. Task/Trim**: If User A deletes an episode while User B edits its `task_text`, auto-merging would silently rewrite a trashed episode without User B realizing it was deleted. Therefore `deleted` conflicts always return `409` (`reason: "deleted"`) and `ConflictResolutionDialog.tsx` hides the **Overwrite** button, guiding the user to **Adopt latest**.
- **Structural (`split` / `merge` / `unmerge`) vs. Task/Trim**: Splitting or merging changes what the episode *is* (clip count, frame indices, or existence). `structure_changed` conflicts always return `409` with **Overwrite** disabled.
- **Independent `task` vs. `clips`**: If User A trims `clips` (`v1 → v2`) and User B saves `task_text` with `expected_version=1`, the server safely merges `task_text` onto `v2` (`v3`, `auto_merged: true`, `merged_fields: ["task"]`) and shows a brief confirmation notice in `StudioNotificationBanner.tsx`.
- **Single-Field Undo/Redo (`history_manager.py`)**: `edit_task`, `trim`, `reset_trim`, and `reorder_clips` Undo/Redo also perform safe 3-way field-level merging when the other field changed concurrently, while verifying `structure_updated_version` only against the snapshot recorded with that operation (so a prior `split` followed by `edit_task` + `trim` still allows `edit_task` Undo, whereas a `split` *after* `edit_task` raises `409 structure_changed`). Self-initiated stacked Undos (e.g. Undo `unmerge` → Undo `reorder_clips`) match the exact row snapshot and succeed cleanly.

---

## 5. Code Navigation Index

| Layer | Files | Responsibility |
| :--- | :--- | :--- |
| **Backend Concurrency** | `editor_common.py`, `editor.py`, `editor_clips.py`, `history_manager.py`, `episode_queries.py`, `router_common.py`, `episode_router.py` | Required `expected_version`, `resolve_optimistic_concurrency`, 3-way Undo/Redo, typed `409` error formatting |
| **Backend Presence & SSE** | `presence.py`, `presence_common.py`, `presence_router.py`, `realtime.py`, `authorization.py`, `dataset_router.py`, `team_members.py` | Soft presence TTL/heartbeat, `DatasetEventHub`, `has_actor` ABA guard, `permissions_changed` SSE, member presence sync |
| **Frontend Sync & State** | `lib/collaboration.ts`, `lib/useEpisodePresence.ts`, `components/studio/useStudioEvents.ts`, `useStudioMutations.ts`, `useStudioResultAppliers.ts`, `useConflictResolution.ts` | Derived dirty state, partial "Apply latest", stable ref-based SSE & reconnect resync, `409` handling |
| **Frontend UI** | `components/CurationStudio.tsx`, `HeaderBar.tsx`, `studio/StudioNotificationBanner.tsx`, `inspector/EditTab.tsx`, `inspector/CollaborationBanners.tsx`, `CollaboratorsPopover.tsx`, `ConflictResolutionDialog.tsx` | Full-width notification banner, SSE status pill, soft-presence indicators, reason-aware 409 dialog |
