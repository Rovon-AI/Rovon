# API エンドポイント体系・認証・チーム RBAC

**ステータス**: 実装済み  
**OpenAPI スキーマ**: サーバー起動中に `/docs`（Swagger UI）、`/redoc`、`/openapi.json` で確認可能（`ROVON_ENABLE_DOCS=false` で無効化可）。

---

## 1. 認証・セッション・セキュリティ境界

実装: [`backend/src/rovon_server/auth.py`](../../backend/src/rovon_server/auth.py), [`auth_router.py`](../../backend/src/rovon_server/auth_router.py), [`profile.py`](../../backend/src/rovon_server/profile.py)

- **セッション管理**: `rovon_session` HttpOnly Cookie によるサーバーサイドセッション（`user_sessions` テーブルに SHA-256 `token_hash` を保存）。`ROVON_COOKIE_SECURE=auto` の場合、HTTPS または `X-Forwarded-Proto: https` で `Secure` を付与。
- **パスワードハッシュ**: `hashlib.scrypt`（`N=16384, r=8, p=1, dklen=32`, 16 バイトソルト）。パスワード長は `5–20` 文字の半角英数字規約。
- **CSRF 保護**: 状態変更メソッド（`POST`, `PUT`, `PATCH`, `DELETE`）では同一オリジン / `ROVON_CORS_ORIGINS` に基づく Origin / Referer 検証を実施。
- **レートリミット**: ログイン・新規登録・アカウント削除・認証情報変更に IP / アカウント単位のスライディングウィンドウ制限を適用。
- **Dev モード**: `ROVON_DEV_AUTH_MODE=true` の場合のみ `POST /api/auth/dev-login` が有効（無効時は `404`）。

---

## 2. チームワークスペース & RBAC モデル

実装: [`backend/src/rovon_server/authorization.py`](../../backend/src/rovon_server/authorization.py), [`teams.py`](../../backend/src/rovon_server/teams.py), [`team_router.py`](../../backend/src/rovon_server/team_router.py)

- **ワークスペースモデル (`Team → Dataset`)**:
  - 各ユーザーには登録時に専用の `Personal` ワークスペース（`is_personal=True`）が自動作成されます。
  - 既存データセットおよび明示参加用の共有 `Default` チーム（`is_default=True`）が存在します（`ROVON_DEFAULT_TEAM_AUTO_JOIN=true` で新規ユーザーを `viewer` として自動参加、`ROVON_INITIAL_OWNER_USERNAME` または `team_cli.py` で Owner 指定）。
- **ロールと権限オーバーライド**:
  - 基底ロール: `owner`, `admin`, `editor`, `viewer`, `custom`
  - 権限フラグ（`TeamPermissions`）: `can_view`, `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members`, `can_manage_team`
  - 個別メンバーの `permissions_json`（厳密 `StrictBool` 検証）で `can_edit`, `can_import`, `can_export`, `can_delete_dataset`, `can_move_dataset`, `can_manage_members` を上書き可能。
  - 非所属チームのチーム・データセット・エピソードへのアクセスは存在列挙防止のため `404` / `403` で拒否されます。

---

## 3. ルーター別 API エンドポイント一覧

### 認証・プロフィール・ユーザー (`auth_router.py`)
- `GET /api/auth/config`, `GET /api/auth/me`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/dev-login`, `POST /api/auth/logout`, `POST /api/auth/delete-account`
- `PATCH /api/auth/username`, `PUT /api/auth/password`, `PATCH /api/auth/profile`
- `PUT /api/auth/profile/avatar`, `DELETE /api/auth/profile/avatar`
- `GET /api/users/{user_id}/avatar` — 同一チームメンバー向けアバター WebP 配信（`ETag` / `304` / `Cache-Control: private, no-cache`）

### チーム管理 (`team_router.py`, prefix `/api/teams`)
- `GET /api/teams`, `POST /api/teams`
- `GET /api/teams/{team_id}`, `PATCH /api/teams/{team_id}`, `DELETE /api/teams/{team_id}`
- `PATCH /api/teams/{team_id}/settings` — 共有チームの `episode_auto_lock` 更新（`Personal` チームは `400`）
- `POST /api/teams/{team_id}/members`, `PATCH /api/teams/{team_id}/members/{user_id}`, `DELETE /api/teams/{team_id}/members/{user_id}`
- `POST /api/teams/{team_id}/transfer-ownership`

### ストレージ・キャッシュ (`storage_router.py`, prefix `/api/storage`)
- `GET /api/storage/summary` — 所属チーム単位のディスク使用量・キャッシュ容量サマリー（`Cache-Control: private, no-store`）
- `POST /api/storage/cache/clear` — プレビューキャッシュ削除（`can_edit` 権限チームのみ）

### プレゼンス・ロック (`presence_router.py`, prefix `/api`)
- `GET /api/datasets/{dataset_id}/presence`, `PUT /api/datasets/{dataset_id}/presence`, `DELETE /api/datasets/{dataset_id}/presence`
- `POST /api/datasets/{dataset_id}/presence/leave`（`navigator.sendBeacon` 対応）
- `POST /api/datasets/{dataset_id}/episodes/{episode_id}/lock/force-release`（Owner/Admin 専用）
- `GET /api/teams/{team_id}/presence` — チーム内データセット別アクティブユーザー一覧

### ワークスペース・データセット・キュレーション・メディア (`routers.py`, prefix `/api`)
- **スキャン・ブートストラップ・データセット操作**:
  - `POST /api/scan`, `GET /api/workspace/bootstrap`, `GET /api/datasets`
  - `DELETE /api/datasets/{dataset_id}`, `POST /api/datasets/{dataset_id}/move`
  - `POST /api/datasets/import`, `POST /api/datasets/import-local`
- **エクスポート・SSE**:
  - `GET /api/datasets/{dataset_id}/export`
  - `POST /api/datasets/{dataset_id}/export/jobs`, `GET /api/datasets/{dataset_id}/export/jobs/{job_id}`, `GET /api/datasets/{dataset_id}/export/jobs/{job_id}/download`
  - `GET /api/datasets/{dataset_id}/events`（Server-Sent Events）
- **エピソード一覧・履歴・編集**:
  - `GET /api/datasets/{dataset_id}/episodes`（ページネーション）、`GET /api/datasets/{dataset_id}/episodes/metadata`、`GET /api/datasets/{dataset_id}/episodes/clips`
  - `GET /api/datasets/{dataset_id}/history`, `POST /api/datasets/{dataset_id}/episodes/merge`, `POST /api/datasets/{dataset_id}/undo`, `POST /api/datasets/{dataset_id}/redo`, `POST /api/datasets/{dataset_id}/history/skip`
  - `GET /api/episodes/{episode_id}`, `GET /api/episodes/{episode_id}/preview`, `GET /api/episodes/{episode_id}/telemetry`
  - `PATCH /api/episodes/{episode_id}/trim`, `POST /api/episodes/{episode_id}/trim/reset`, `PATCH /api/episodes/{episode_id}/task`, `POST /api/episodes/{episode_id}/split`, `PATCH /api/episodes/{episode_id}/clips/reorder`, `POST /api/episodes/{episode_id}/clips/unmerge`, `DELETE /api/episodes/{episode_id}`, `POST /api/episodes/{episode_id}/restore`
- **メディア・スプライト・テレメトリブロック**:
  - `GET /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}`（`GET`/`HEAD`, Range 対応）, `GET /api/episodes/{episode_id}/videos/{camera_key}`（`GET`/`HEAD`）
  - `GET /api/datasets/{dataset_id}/videos/{camera_key}/{chunk_index}/{file_index}/frame`, `GET /api/episodes/{episode_id}/frame/{camera_key}`
  - `GET /api/datasets/{dataset_id}/sprites/{camera_key}/{block_index}`, `GET /api/datasets/{dataset_id}/telemetry/blocks/{block_index}`
