# PostgreSQL Database Schema & Migration Rules

**Status**: Implemented  
**Source**: [`backend/src/rovon_server/database.py`](../backend/src/rovon_server/database.py)

Rovon targets **PostgreSQL exclusively** (SQLAlchemy 2.0 + `psycopg` v3); SQLite is not supported. The schema uses native PostgreSQL `UUID`, `JSONB`, `BYTEA`, `COLLATE "C"`, and partial unique indexes.

---

## 1. Two-Layer Non-Destructive Curation Design

- **Layer 1 (`episodes`)**: Immutable mirror of on-disk Parquet/MP4 shards populated by `scanner.py`. Re-scanning (`POST /api/scan`) never overwrites curation edits.
- **Layer 2 (`curated_episodes` / `edit_operations`)**: Stores non-destructive edits (Trim / Split / Merge / Reorder / Unmerge / Task / Soft Delete) and per-actor O(1) differential Undo/Redo history. ZIP export reads active (`is_deleted = FALSE`) `curated_episodes` ordered by `sort_key`.

---

## 2. Tables (10 Total)

### Datasets & Curation

| Table | Primary Key | Key Columns, Constraints & Indexes |
| :--- | :--- | :--- |
| **`datasets`** | `id` (`TEXT`) | `name` (`TEXT`), `team_id` (`UUID` FK→`teams.id` RESTRICT), `created_by` (`UUID` FK→`users.id` SET NULL), `root_path` (`TEXT`, relative `<team_id>/<dataset_id>`), `codebase_version`, `robot_type`, `fps`, `total_episodes`, `total_frames`, `total_tasks`, `chunks_size`, `data_path_template`, `video_path_template`, `cameras_json`, `state_info_json`, `action_info_json`, `updated_at`.<br>Constraints: `uq_datasets_team_name (team_id, name)` / Index: `idx_datasets_team_id` |
| **`episodes`** | `id` (`TEXT`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `episode_index` (`INT`), `length` (`INT`), `duration_s` (`DOUBLE`), `tasks_json`, `task_summary`, `data_chunk_index`, `data_file_index`, `data_relative_path`, `dataset_from_index`, `dataset_to_index`, `video_segments_json`, `is_deleted` (`BOOLEAN`).<br>Constraints: `uq_episodes_dataset_episode_index (dataset_id, episode_index)` / Index: `idx_episodes_dataset_order` |
| **`curated_episodes`** | `id` (`UUID`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `sort_key` (`TEXT COLLATE "C"`), `version` (`INT`, optimistic locking), `frame_count` (`INT`), `task_text` (`TEXT`), `clips` (`JSONB` array of `{source_episode_id, start_frame, end_frame}`), `is_deleted` (`BOOLEAN`), `updated_by` (`UUID` FK→`users.id` SET NULL), `updated_at` (`TIMESTAMPTZ`).<br>Constraints: `uq_curated_episodes_dataset_sort_key (dataset_id, sort_key)` / Index: `idx_curated_episodes_dataset_deleted_sort_key` |
| **`edit_operations`** | `id` (`UUID`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `actor_id` (`TEXT`), `actor_seq` (`INT`), `op_type` (`TEXT`), `action_label` (`TEXT`), `status` (`TEXT`), `affected_episode_ids` (`JSONB`), `before_rows` (`JSONB`), `after_rows` (`JSONB`), `created_at` (`TIMESTAMPTZ`).<br>Constraints: `uq_edit_operations_dataset_actor_seq (dataset_id, actor_id, actor_seq)` / Index: `idx_edit_operations_dataset_actor_status_seq` |

### Auth, Teams & Presence

| Table | Primary Key | Key Columns, Constraints & Indexes |
| :--- | :--- | :--- |
| **`users`** | `id` (`UUID`) | `username`, `username_normalized` (UNIQUE), `display_name`, `email`, `show_email_to_team` (`BOOLEAN`), `avatar_version` (`TEXT`), `password_hash` (`TEXT`), `role` (`TEXT`), `is_active` (`BOOLEAN`), `is_dev_account` (`BOOLEAN`), `created_at`, `updated_at`, `last_login_at` |
| **`user_avatars`** | `user_id` (`UUID` FK→`users.id` CASCADE) | `content_type` (`image/webp`), `image_bytes` (`BYTEA`), `sha256_etag` (`TEXT`), `updated_at` (`TIMESTAMPTZ`) |
| **`user_sessions`** | `id` (`UUID`) | `user_id` (`UUID` FK→`users.id` CASCADE), `token_hash` (`TEXT` UNIQUE, SHA-256), `auth_mode` (`TEXT`), `ip_address`, `user_agent`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at`.<br>Indexes: `idx_user_sessions_user_id`, `idx_user_sessions_expires_at` |
| **`teams`** | `id` (`UUID`) | `slug` (`TEXT` UNIQUE), `name` (`TEXT`), `is_personal` (`BOOLEAN`), `is_default` (`BOOLEAN`), `episode_auto_lock` (`BOOLEAN`), `created_by` (`UUID` FK→`users.id` SET NULL), `created_at`, `updated_at`.<br>Index: `idx_teams_is_personal_created_by` |
| **`team_members`** | `(team_id, user_id)` | `team_id` (`UUID` FK→`teams.id` CASCADE), `user_id` (`UUID` FK→`users.id` CASCADE), `role` (`owner`/`admin`/`editor`/`viewer`/`custom`), `permissions_json` (`JSONB`), `joined_at` (`TIMESTAMPTZ`).<br>Index: `idx_team_members_user_id` |
| **`episode_presence`** | `(dataset_id, actor_id)` | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `actor_id` (`TEXT`, `<user_id>:<tab_id>`), `user_id` (`UUID` FK→`users.id` CASCADE), `episode_id` (`UUID` FK→`curated_episodes.id` SET NULL), `can_edit` (`BOOLEAN`), `mode` (`editing`/`viewing`), `has_lock` (`BOOLEAN`), `acquired_at`, `last_heartbeat_at`, `expires_at`.<br>Indexes: `idx_episode_presence_dataset_expires`, `idx_episode_presence_episode_lock`, `idx_episode_presence_user_id`, partial unique index **`uq_episode_presence_active_lock`** (`ON episode_presence (episode_id) WHERE has_lock IS TRUE AND episode_id IS NOT NULL`) |

---

## 3. Idempotent `init_db()` Migrations

`init_db()` runs `Base.metadata.create_all()` followed by `_ensure_schema_migrations()` and `_ensure_team_schema_migrations()`.

- `create_all()` only creates **missing tables**; it does not add new columns or constraints to existing tables.
- When modifying existing tables in a shared multi-developer environment, always add idempotent `ALTER TABLE` / backfill logic inside `init_db()` and preserve backward compatibility.
- Backend integration tests (`backend/tests/`) run against live PostgreSQL using an outer transaction and per-request `SAVEPOINT` rollbacks (see `.agent/skills/pg-savepoint-testing/SKILL.md`).
