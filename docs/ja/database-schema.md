# PostgreSQL データベーススキーマとマイグレーション規約

[English](../database-schema.md) | 日本語

**ステータス**: 実装済み  
**参照ソース**: [`backend/src/rovon_server/database.py`](../../backend/src/rovon_server/database.py), [`migrations.py`](../../backend/src/rovon_server/migrations.py)

Rovon は **PostgreSQL 専用**（SQLAlchemy 2.0 ＋ `psycopg` v3）であり、SQLite は非対応です。`UUID`・`JSONB`・`BYTEA`・`TEXT COLLATE "C"` など PostgreSQL ネイティブ型を活用しています。

---

## 1. 非破壊 2 層キュレーション設計

- **なぜ 2 層に分けるのか？** 再スキャン（`POST /api/scan`）時に新規追加エピソードを安全に取り込みつつ人手の編集内容を消さないため、また ZIP エクスポート時にディスク上の元 Parquet / MP4 ファイルを書き換えないためです。
- **Layer 1（`episodes`）**: `scanner.py` がディスク上の Parquet / MP4 シャードから生成する不変の原盤ミラー。
- **Layer 2（`curated_episodes` & `edit_operations`）**: 非破壊編集（Trim / Split / Merge / Reorder / Unmerge / Task / 論理削除）、項目別楽観的ロックバージョン、アクター別 O(1) 差分 Undo/Redo 履歴を保持します。ZIP エクスポート時は `is_deleted = FALSE` の `curated_episodes` を `sort_key` 順に読み出します。

---

## 2. テーブル構成（全 17 テーブル）

> [!NOTE]
> 以下のコアテーブルに加え、`user_huggingface_tokens`・`team_invitations`・`team_bans`・`team_audit_logs`・`export_jobs`（`export_format`, `hdf5_compression`, `jpeg_quality` 列を含む）・`hf_import_jobs`・`dataset_import_jobs`（HDF5 および MCAP の非同期インポートジョブ共通。および `datasets.storage_bytes`、`datasets.hf_repo_id`、`datasets.hf_revision`、`curated_episodes.subtasks`、`curated_episodes.subtasks_updated_version`、`teams.allow_invite_links`）が定義されています。全カラム定義は `backend/src/rovon_server/database.py` を参照してください。

### データセット・キュレーション

| テーブル | 主キー | 主なカラム・制約・インデックス |
| :--- | :--- | :--- |
| **`datasets`** | `id` (`TEXT`) | `name` (`TEXT`), `team_id` (`UUID` FK→`teams.id` RESTRICT), `created_by` (`UUID` FK→`users.id` SET NULL), `root_path` (`TEXT`, 相対 `<team_id>/<dataset_id>`), `codebase_version`, `robot_type`, `fps`, `total_episodes`, `total_frames`, `total_tasks`, `chunks_size`, `data_path_template`, `video_path_template`, `cameras_json`, `state_info_json`, `action_info_json`, `updated_at`。<br>制約: `uq_datasets_team_name (team_id, name)` / Index: `idx_datasets_team_id` |
| **`episodes`** | `id` (`TEXT`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `episode_index` (`INT`), `length` (`INT`), `duration_s` (`DOUBLE`), `tasks_json`, `task_summary`, `data_chunk_index`, `data_file_index`, `data_relative_path`, `dataset_from_index`, `dataset_to_index`, `video_segments_json`, `is_deleted` (`BOOLEAN`)。<br>制約: `uq_episodes_dataset_episode_index (dataset_id, episode_index)` / Index: `idx_episodes_dataset_order` |
| **`curated_episodes`** | `id` (`UUID`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `sort_key` (`TEXT COLLATE "C"`), `version` (`INT`), `task_updated_version` (`INT`), `clips_updated_version` (`INT`), `deleted_updated_version` (`INT`), `structure_updated_version` (`INT`), `frame_count` (`INT`), `task_text` (`TEXT`), `clips` (`JSONB` 配列 `{source_episode_id, start_frame, end_frame}`), `is_deleted` (`BOOLEAN`), `updated_by` (`UUID` FK→`users.id` SET NULL), `updated_at` (`TIMESTAMPTZ`)。<br>制約: `uq_curated_episodes_dataset_sort_key (dataset_id, sort_key)` / Index: `idx_curated_episodes_dataset_deleted_sort_key` |
| **`edit_operations`** | `id` (`UUID`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `actor_id` (`TEXT`), `actor_seq` (`INT`), `op_type` (`TEXT`), `action_label` (`TEXT`), `status` (`TEXT`), `affected_episode_ids` (`JSONB`), `before_rows` (`JSONB`), `after_rows` (`JSONB`), `created_at` (`TIMESTAMPTZ`)。<br>制約: `uq_edit_operations_dataset_actor_seq (dataset_id, actor_id, actor_seq)` / Index: `idx_edit_operations_dataset_actor_status_seq` |

> [!NOTE]
> `curated_episodes` の 4 つの `*_updated_version` カラムにより、独立した `task` と `clips` の同時編集のみ安全に 3-Way 自動マージし、`is_deleted` や構造変更（`split`/`merge`/`unmerge`）との重複を厳格に 409 で遮断できます。

### 認証・チーム・ソフトプレゼンス

| テーブル | 主キー | 主なカラム・制約・インデックス |
| :--- | :--- | :--- |
| **`users`** | `id` (`UUID`) | `username`, `username_normalized` (UNIQUE), `display_name`, `email`, `show_email_to_team` (`BOOLEAN`), `avatar_version` (`TEXT`), `password_hash` (`TEXT`), `role` (`TEXT`), `is_active` (`BOOLEAN`), `is_dev_account` (`BOOLEAN`), `created_at`, `updated_at`, `last_login_at` |
| **`user_avatars`** | `user_id` (`UUID` FK→`users.id` CASCADE) | `content_type` (`image/webp`), `image_bytes` (`BYTEA`), `sha256_etag` (`TEXT`), `updated_at` (`TIMESTAMPTZ`) |
| **`user_sessions`** | `id` (`UUID`) | `user_id` (`UUID` FK→`users.id` CASCADE), `token_hash` (`TEXT` UNIQUE, SHA-256), `auth_mode` (`TEXT`), `ip_address`, `user_agent`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at`。<br>Index: `idx_user_sessions_user_id`, `idx_user_sessions_expires_at` |
| **`teams`** | `id` (`UUID`) | `slug` (`TEXT` UNIQUE), `name` (`TEXT`), `is_personal` (`BOOLEAN`), `is_default` (`BOOLEAN`), `episode_auto_lock` (`BOOLEAN`, 後方互換のため残置しアプリ層では常に `FALSE`), `created_by` (`UUID` FK→`users.id` SET NULL), `created_at`, `updated_at`。<br>Index: `idx_teams_is_personal_created_by` |
| **`team_members`** | `(team_id, user_id)` | `team_id` (`UUID` FK→`teams.id` CASCADE), `user_id` (`UUID` FK→`users.id` CASCADE), `role` (`owner`/`admin`/`editor`/`viewer`/`custom`), `permissions_json` (`JSONB`), `joined_at` (`TIMESTAMPTZ`)。<br>Index: `idx_team_members_user_id` |
| **`episode_presence`** | `(dataset_id, actor_id)` | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `actor_id` (`TEXT`, `<user_id>:<tab_id>`), `user_id` (`UUID` FK→`users.id` CASCADE), `episode_id` (`UUID` FK→`curated_episodes.id` SET NULL), `can_edit` (`BOOLEAN`), `mode` (`editing`/`viewing`), `has_lock` (`BOOLEAN`, 後方互換のため残置し常に `FALSE`), `acquired_at`, `last_heartbeat_at`, `expires_at`。<br>Index: `idx_episode_presence_dataset_expires`, `idx_episode_presence_episode_lock`, `idx_episode_presence_user_id` |

---

## 3. 冪等な `init_db()` マイグレーション規約

`init_db()` は `Base.metadata.create_all()` に続き、`migrations.py` の `_ensure_schema_migrations()` と `_ensure_team_schema_migrations()` を実行します。

- **なぜ `ALTER TABLE` 前にカラム存在検査を行うのか？** PostgreSQL では `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` であっても毎回 `ACCESS EXCLUSIVE` ロックを取得するためです。`inspector.get_columns(...)` で不足カラムを事前検査することで、不要なロック競合を避けています。
- `create_all()` は **存在しないテーブルの作成のみ** を行うため、複数人開発環境で既存テーブルへカラム・制約を追加する際は必ず `migrations.py` に冪等なマイグレーションと後方互換処理を記述してください。
