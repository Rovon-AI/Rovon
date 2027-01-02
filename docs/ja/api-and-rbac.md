# API エンドポイント・認証・チーム RBAC

[English](../api-and-rbac.md) | 日本語

**ステータス**: 実装済み  
**OpenAPI スキーマ**: `ROVON_ENABLE_DOCS=true` 時、`/docs`（Swagger UI）・`/redoc`・`/openapi.json` で参照可能。

---

## 1. 認証・セッション・セキュリティ境界

実装: [`auth.py`](../../backend/src/rovon_server/auth.py), [`auth_security.py`](../../backend/src/rovon_server/auth_security.py), [`session_service.py`](../../backend/src/rovon_server/session_service.py), [`auth_router.py`](../../backend/src/rovon_server/auth_router.py), [`profile.py`](../../backend/src/rovon_server/profile.py)

- **セッション Cookie**: `user_sessions`（SHA-256 `token_hash`）と `rovon_session` `HttpOnly` Cookie によるセッション管理。`ROVON_COOKIE_SECURE=auto` では HTTPS または `X-Forwarded-Proto: https` 時に `Secure` が有効になります。
- **パスワードハッシュ**: `hashlib.scrypt`（`N=16384, r=8, p=1, dklen=32`、16 バイトソルト）。パスワードは半角英数字 5〜20 文字（記号不可）。
- **CSRF 保護・レート制限**: 状態変更メソッド（`POST`, `PUT`, `PATCH`, `DELETE`）は同一オリジン / `ROVON_CORS_ORIGINS` に基づく Origin/Referer 検証を実施し、`rate_limit.py` でログイン・登録・アカウント削除・認証情報変更を保護します。
- **Dev モード**: `POST /api/auth/dev-login` は `ROVON_DEV_AUTH_MODE=true` 時のみ有効です（無効時は `404`）。

---

## 2. チームワークスペース & RBAC モデル

実装: [`authorization.py`](../../backend/src/rovon_server/authorization.py), [`teams.py`](../../backend/src/rovon_server/teams.py), [`team_members.py`](../../backend/src/rovon_server/team_members.py), [`team_router.py`](../../backend/src/rovon_server/team_router.py)

- **階層（`Team → Dataset`）**:
  - 登録時にユーザー専用の `Personal` チーム（`is_personal=True`）が自動作成されます。
  - 共有用の `Default` チーム（`is_default=True`）は `ROVON_DEFAULT_TEAM_AUTO_JOIN=true` で新規ユーザーを `viewer` として自動参加させ、`ROVON_INITIAL_OWNER_USERNAME` または `team_cli.py` で `owner` を指定できます。
- **ロールと個別権限オーバーライド**:
  - ベースロール: `owner`, `admin`, `editor`, `viewer`, `custom`。
  - 権限フラグ（`TeamPermissions`）: `can_view`, `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`, `can_manage_team`。
  - メンバー単位の `permissions_json`（`StrictBool` 検証）で `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members` を上書き可能です。
  - 所属外チーム・データセット・エピソードへのアクセスは存在列挙防止のため `404` / `403` で拒否されます。

---

## 3. 楽観的ロックと競合エラー規約

- **バージョン必須化**: すべての単一エピソード編集 API はボディまたはクエリで `expected_version`（`>= 1`）を必須とし、`merge` と `bulk-delete` は全対象エピソード分の `expected_versions` を必須とします。未指定は `422` になります。
- **409 競合レスポンス**: `{"code": "edit_conflict", "reason": "<reason>", "message": "..."}` の構造化 `detail` を返却します（`reason` は `"deleted"`, `"structure_changed"`, `"field_conflict"`, `"history_conflict"` のいずれか）。

---

## 4. ルータ別エンドポイント一覧（プレフィックス `/api`）

### 認証・プロフィール・ユーザー (`auth_router.py`)
- `GET /api/auth/config`, `GET /api/auth/me`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/dev-login`, `POST /api/auth/logout`, `POST /api/auth/delete-account`
- `PATCH /api/auth/username`, `PUT /api/auth/password`, `PATCH /api/auth/profile`
- `PUT /api/auth/profile/avatar`, `DELETE /api/auth/profile/avatar`
- `GET /api/users/{user_id}/avatar` — 同一チーム内 WebP アバター配信（`ETag` / `304` / `Cache-Control: private, no-cache`）

### チーム管理 (`team_router.py`)
- `GET /api/teams`, `POST /api/teams`
- `GET /api/teams/{team_id}`, `PATCH /api/teams/{team_id}`, `DELETE /api/teams/{team_id}`
- `POST /api/teams/{team_id}/members`, `PATCH /api/teams/{team_id}/members/{user_id}`, `DELETE /api/teams/{team_id}/members/{user_id}`
- `POST /api/teams/{team_id}/transfer-ownership`

### ストレージ・キャッシュ (`storage_router.py`)
- `GET /api/storage/summary` — チーム別データセット・エクスポート ZIP・当ノードのプレビュー／オブジェクトキャッシュ使用量（`Cache-Control: private, no-store`）
- `POST /api/storage/cache/clear` — リクエストを処理した単一 App サーバーのローカルキャッシュ削除（`all`/`sprites`/`telemetry` は対象チームの `can_edit`、共有 `target="objects"` は `team_id` 未指定かつ Default チームの `can_edit` 必須）

### ソフトプレゼンス (`presence_router.py`)
- `GET /api/datasets/{dataset_id}/presence`, `PUT /api/datasets/{dataset_id}/presence`, `DELETE /api/datasets/{dataset_id}/presence`
- `POST /api/datasets/{dataset_id}/presence/leave`（`navigator.sendBeacon` 対応）
- `GET /api/teams/{team_id}/presence` — チーム内データセット別アクティブ参加者一覧

### ワークスペース・データセット・エクスポート・SSE (`dataset_router.py` / `hdf5_router.py`)
- `POST /api/scan`, `GET /api/workspace/bootstrap`, `GET /api/datasets`
- `DELETE /api/datasets/{dataset_id}`, `POST /api/datasets/{dataset_id}/move`
- `POST /api/datasets/import`（`?async_hdf5=true` 指定時、HDF5 ZIP を自動検出すると `202` `{async_job}` を返却）, `POST /api/datasets/import-local`
- **ALOHA / ACT HDF5 インポート（`hdf5_router.py`）**:
  - `POST /api/datasets/import-hdf5/sessions`, `PUT /api/datasets/import-hdf5/sessions/{session_id}/files/{file_index}/chunks/{chunk_index}`, `POST /api/datasets/import-hdf5/sessions/{session_id}/commit`, `DELETE /api/datasets/import-hdf5/sessions/{session_id}`（32 MiB チャンク分割の複数ファイル順次送信）
  - `POST /api/datasets/import-hdf5/jobs`（直接 multipart）, `POST /api/datasets/import-hdf5/local/jobs`（ローカルパス、`ROVON_LOCAL_IMPORT_ALLOWED_ROOTS` を適用）
- **ROS 2 CDR MCAP インポート（`mcap_router.py`）**:
  - `POST /api/datasets/import-mcap/inspect-summary`（送信前の末尾 8 MiB スライス＋任意の `head_magic` 検査）, `POST /api/datasets/import-mcap/inspect-local`（`ROVON_LOCAL_IMPORT_ALLOWED_ROOTS` 適用）
  - `POST /api/datasets/import-mcap/sessions`, `PUT /api/datasets/import-mcap/sessions/{session_id}/files/{file_index}/chunks/{chunk_index}`, `POST /api/datasets/import-mcap/sessions/{session_id}/inspect`（未インデックス向けアップロード後検査）, `POST /api/datasets/import-mcap/sessions/{session_id}/commit`（オプション上書き可）, `DELETE /api/datasets/import-mcap/sessions/{session_id}`
  - `POST /api/datasets/import-mcap/jobs`（直接 multipart）, `POST /api/datasets/import-mcap/local/jobs`（ローカルパス、`ROVON_LOCAL_IMPORT_ALLOWED_ROOTS` 適用）
- **共通非同期インポートジョブ管理（`hdf5_router.py`）**:
  - `GET /api/datasets/import/jobs/{job_id}`, `POST /api/datasets/import/jobs/{job_id}/cancel`（クロスノード PG `NOTIFY` キャンセル）
- `GET /api/datasets/{dataset_id}/export`, `GET /api/datasets/{dataset_id}/export/estimate`
- `POST /api/datasets/{dataset_id}/export/jobs`（`export_format`: `"lerobot_v3"` | `"hdf5"`, `hdf5_compression`: `"jpeg"` | `"uncompressed"`, `jpeg_quality`: `1〜100` 既定 `90`。`ROVON_MAX_EXPORT_BYTES` / 空き容量超過時は `413`）, `GET /api/datasets/{dataset_id}/export/jobs/{job_id}`, `GET /api/datasets/{dataset_id}/export/jobs/{job_id}/download`
- `GET /api/datasets/{dataset_id}/events` — SSE ストリーム（`dataset_mutated`, `presence_changed`, `permissions_changed`, `access_revoked`）

### エピソード・履歴・編集 (`episode_router.py`)
- `GET /api/datasets/{dataset_id}/episodes`, `GET /api/datasets/{dataset_id}/episodes/page`（Keyset/Offset ページング）, `GET /api/datasets/{dataset_id}/episodes/resolved`
- `GET /api/datasets/{dataset_id}/history`, `POST /api/datasets/{dataset_id}/episodes/merge`, `POST /api/datasets/{dataset_id}/episodes/bulk-delete`, `POST /api/datasets/{dataset_id}/undo`, `POST /api/datasets/{dataset_id}/redo`, `POST /api/datasets/{dataset_id}/history/skip`
- `GET /api/episodes/{episode_id}`, `GET /api/episodes/{episode_id}/preview`, `GET /api/episodes/{episode_id}/telemetry`
- `PATCH /api/episodes/{episode_id}/trim`, `POST /api/episodes/{episode_id}/trim/reset`, `PATCH /api/episodes/{episode_id}/task`, `POST /api/episodes/{episode_id}/split`, `PATCH /api/episodes/{episode_id}/clips/reorder`, `POST /api/episodes/{episode_id}/clips/unmerge`, `DELETE /api/episodes/{episode_id}`, `POST /api/episodes/{episode_id}/restore`

### メディア・スプライト・テレメトリブロック (`media_router.py`)
- `GET` / `HEAD /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}`（Range 対応）, `GET` / `HEAD /api/episodes/{episode_id}/videos/{camera_key}`
- `GET /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}/frame`, `GET /api/episodes/{episode_id}/frame/{camera_key}`
- `GET /api/datasets/{dataset_id}/sprites/{camera_key}/{block_index}`, `GET /api/datasets/{dataset_id}/telemetry/blocks/{block_index}`
