# PostgreSQL DB スキーマ・マイグレーション規約

**ステータス**: 実装済み  
**定義ファイル**: [`backend/src/rovon_server/database.py`](../../backend/src/rovon_server/database.py)

Rovon は **PostgreSQL 専用**（SQLAlchemy 2.0 + `psycopg` v3）であり、SQLite は使用しません。ネイティブ `UUID` / `JSONB` / `BYTEA` 型、PostgreSQL `COLLATE "C"`、および部分ユニークインデックスを活用しています。

---

## 1. 2 層非破壊キュレーション設計

- **Layer 1 (`episodes`)**: ディスク上の Parquet / MP4 シャードの純粋なミラー。再スキャン（`POST /api/scan`）時にも既存の編集結果を破壊しません。
- **Layer 2 (`curated_episodes` / `edit_operations`)**: ユーザーが編集した状態（Trim / Split / Merge / Reorder / Unmerge / Task / Soft Delete）と、アクター別 O(1) 差分 Undo/Redo 履歴を保持します。エクスポート時は `curated_episodes` の `sort_key` 順・`is_deleted = FALSE` のみが出力対象となります。

---

## 2. テーブル一覧（全 10 テーブル）

### データセット・キュレーション系

| テーブル名 | 主キー | 主なカラム・制約・インデックス |
| :--- | :--- | :--- |
| **`datasets`** | `id` (`TEXT`) | `name` (`TEXT`), `team_id` (`UUID` FK→`teams.id` RESTRICT), `created_by` (`UUID` FK→`users.id` SET NULL), `root_path` (`TEXT`, 相対パス `<team_id>/<dataset_id>`), `codebase_version`, `robot_type`, `fps`, `total_episodes`, `total_frames`, `total_tasks`, `chunks_size`, `data_path_template`, `video_path_template`, `cameras_json`, `state_info_json`, `action_info_json`, `updated_at`。<br>制約: `uq_datasets_team_name (team_id, name)` / Index: `idx_datasets_team_id` |
| **`episodes`** | `id` (`TEXT`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `episode_index` (`INT`), `length` (`INT`), `duration_s` (`DOUBLE`), `tasks_json`, `task_summary`, `data_chunk_index`, `data_file_index`, `data_relative_path`, `dataset_from_index`, `dataset_to_index`, `video_segments_json`, `is_deleted` (`BOOLEAN`)。<br>制約: `uq_episodes_dataset_episode_index (dataset_id, episode_index)` / Index: `idx_episodes_dataset_order` |
| **`curated_episodes`** | `id` (`UUID`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `sort_key` (`TEXT COLLATE "C"`), `version` (`INT`, 楽観ロック用), `frame_count` (`INT`), `task_text` (`TEXT`), `clips` (`JSONB` 配列: `{source_episode_id, start_frame, end_frame}`), `is_deleted` (`BOOLEAN`), `updated_by` (`UUID` FK→`users.id` SET NULL), `updated_at` (`TIMESTAMPTZ`)。<br>制約: `uq_curated_episodes_dataset_sort_key (dataset_id, sort_key)` / Index: `idx_curated_episodes_dataset_deleted_sort_key` |
| **`edit_operations`** | `id` (`UUID`) | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `actor_id` (`TEXT`), `actor_seq` (`INT`), `op_type` (`TEXT`), `action_label` (`TEXT`), `status` (`TEXT`), `affected_episode_ids` (`JSONB`), `before_rows` (`JSONB`), `after_rows` (`JSONB`), `created_at` (`TIMESTAMPTZ`)。<br>制約: `uq_edit_operations_dataset_actor_seq (dataset_id, actor_id, actor_seq)` / Index: `idx_edit_operations_dataset_actor_status_seq` |

### 認証・チーム・プレゼンス系

| テーブル名 | 主キー | 主なカラム・制約・インデックス |
| :--- | :--- | :--- |
| **`users`** | `id` (`UUID`) | `username`, `username_normalized` (UNIQUE), `display_name`, `email`, `show_email_to_team` (`BOOLEAN`), `avatar_version` (`TEXT`), `password_hash` (`TEXT`), `role` (`TEXT`), `is_active` (`BOOLEAN`), `is_dev_account` (`BOOLEAN`), `created_at`, `updated_at`, `last_login_at` |
| **`user_avatars`** | `user_id` (`UUID` FK→`users.id` CASCADE) | `content_type` (`image/webp`), `image_bytes` (`BYTEA`), `sha256_etag` (`TEXT`), `updated_at` (`TIMESTAMPTZ`) |
| **`user_sessions`** | `id` (`UUID`) | `user_id` (`UUID` FK→`users.id` CASCADE), `token_hash` (`TEXT` UNIQUE, SHA-256), `auth_mode` (`TEXT`), `ip_address`, `user_agent`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at`。<br>Index: `idx_user_sessions_user_id`, `idx_user_sessions_expires_at` |
| **`teams`** | `id` (`UUID`) | `slug` (`TEXT` UNIQUE), `name` (`TEXT`), `is_personal` (`BOOLEAN`), `is_default` (`BOOLEAN`), `episode_auto_lock` (`BOOLEAN`), `created_by` (`UUID` FK→`users.id` SET NULL), `created_at`, `updated_at`。<br>Index: `idx_teams_is_personal_created_by` |
| **`team_members`** | `(team_id, user_id)` | `team_id` (`UUID` FK→`teams.id` CASCADE), `user_id` (`UUID` FK→`users.id` CASCADE), `role` (`owner`/`admin`/`editor`/`viewer`/`custom`), `permissions_json` (`JSONB`), `joined_at` (`TIMESTAMPTZ`)。<br>Index: `idx_team_members_user_id` |
| **`episode_presence`** | `(dataset_id, actor_id)` | `dataset_id` (`TEXT` FK→`datasets.id` CASCADE), `actor_id` (`TEXT`, `<user_id>:<tab_id>`), `user_id` (`UUID` FK→`users.id` CASCADE), `episode_id` (`UUID` FK→`curated_episodes.id` SET NULL), `can_edit` (`BOOLEAN`), `mode` (`editing`/`viewing`), `has_lock` (`BOOLEAN`), `acquired_at`, `last_heartbeat_at`, `expires_at`。<br>Index: `idx_episode_presence_dataset_expires`, `idx_episode_presence_episode_lock`, `idx_episode_presence_user_id`, 部分ユニークインデックス **`uq_episode_presence_active_lock`** (`ON episode_presence (episode_id) WHERE has_lock IS TRUE AND episode_id IS NOT NULL`) |

---

## 3. `init_db()` 冪等マイグレーションと複数人開発時の規約

`database.py` の `init_db()` は `Base.metadata.create_all()` に加えて、`_ensure_schema_migrations()` / `_ensure_team_schema_migrations()` を実行します。

- `create_all()` は**未作成テーブルの新規作成のみ**を行い、既存テーブルへのカラム追加や制約変更は反映しません。
- そのため、複数メンバーが既存の PostgreSQL DB を使って開発する環境では、既存テーブルへカラム・制約・バックフィルを追加する場合に **必ず `init_db()` 内に冪等な `ALTER TABLE` / バックフィル処理を追加** し、後方互換性を維持してください。
- テスト環境（`backend/tests/`）は実 PostgreSQL 上で外側トランザクション＋HTTP リクエスト単位の `SAVEPOINT` ロールバックによって分離実行されます（詳細は `.agent/skills/pg-savepoint-testing/SKILL.md` を参照）。
