# 環境構築・実行モード・環境変数

[English](../setup-and-env.md) | 日本語

**ステータス**: 実装済み

---

## 1. 前提条件

- **PostgreSQL**: 稼働中のサーバー（DB・ユーザー作成済み。SQLite は非対応）
- **uv**: Python パッケージ管理（`backend/pyproject.toml` は `>=3.11,<3.14`、`backend/.python-version` は `3.12`）
- **Node.js & npm**: Node.js 22+（`22.12+` 推奨）

---

## 2. セットアップ手順

### 2.1 PostgreSQL と `.env` の設定

1. PostgreSQL にユーザーとデータベースを作成します（テーブル作成・マイグレーションはサーバー起動時に `init_db()` が自動実行します）。
2. リポジトリルートで `.env.example` を `.env` にコピーし、`DATABASE_URL` を設定します。
   - **スキーム必須**: SQLAlchemy + `psycopg` (v3) を使用するため、必ず `postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>` を指定してください（`postgresql://` や `postgres://` はエラーになります）。
   - **動的環境ロード**: `backend/src/rovon_server/database.py` の `load_env()` がリポジトリルートの `.env` を読み込みます（シェル環境変数が優先）。

### 2.2 依存インストールとビルド

```bash
# Backend 依存インストール
uv sync --project backend

# Frontend 依存インストール & 本番ビルド（frontend/dist/ を生成）
cd frontend
npm install
npm run build
cd ..
```

---

## 3. 実行モード

### 3.1 単一サーバーモード（標準・本番推奨）

FastAPI が `/api/*` とビルド済み `frontend/dist/` の両方を単一ポート（既定 `0.0.0.0:8000`）で配信します。

```bash
uv run --project backend rovon
# または:
uv run --project backend uvicorn rovon_server.main:app --host 0.0.0.0 --port 8000
```

- CLI オプション（`backend/src/rovon_server/cli.py`）: `--host`, `--port`, `--reload`

### 3.2 Frontend HMR 開発モード

UI 開発時は Backend を `:8000` で起動したまま、Vite dev サーバーを `:3000` で起動します。

```bash
cd frontend && npm run dev
```

`frontend/vite.config.ts` が `/api` へのリクエストを `ROVON_BACKEND_URL`（既定 `http://127.0.0.1:8000`）へプロキシします。

### 3.3 管理 CLI (`team_cli.py`)

`Default` チームのオーナーを後から指定・変更する場合に使用します（`backend/src/rovon_server/team_cli.py`）：

```bash
uv run --project backend python -m rovon_server.team_cli set-default-owner <username>
```

---

## 4. 環境変数リファレンス

`.env.example` および Backend / Frontend コードベースで参照される全環境変数です。

### 接続・サーバー・パス

| 変数名 | 必須 / 既定値 | 参照元 | 説明 |
| :--- | :--- | :--- | :--- |
| `DATABASE_URL` | **必須** | `database.py` | PostgreSQL 接続 URL（`postgresql+psycopg://...`） |
| `ROVON_HOST` | `0.0.0.0` | `cli.py` | `rovon` CLI のバインドホスト |
| `ROVON_PORT` | `8000` | `cli.py` | `rovon` CLI のバインドポート |
| `ROVON_FRONTEND_DIST_DIR` | `frontend/dist` | `database.py` | FastAPI が配信するビルド済み Frontend ディレクトリ（相対パスはリポジトリルート基準） |
| `ROVON_ENABLE_DOCS` | `true` | `main.py` | `/docs`, `/redoc`, `/openapi.json` の公開有無（`false`/`0`/`no`/`off` で無効化） |
| `ROVON_DATASETS_DIR` | `data/datasets` | `database.py` | データセット格納ルート（相対パスはリポジトリルート基準） |
| `ROVON_CACHE_DIR` | `data/.rovon_cache` | `database.py` | 遅延生成スプライト・`TLB1` キャッシュルート |
| `ROVON_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | `main.py`, `auth.py` | カンマ区切り許可オリジン（CORS および CSRF Origin 検証に使用） |
| `ROVON_BACKEND_URL` | `http://127.0.0.1:8000` | `frontend/vite.config.ts` | Vite dev サーバーの `/api` プロキシ先 |
| `VITE_API_URL` | `""`（同一オリジン） | `frontend/src/lib/api.ts` | 分離オリジン構成時のみ指定する Backend URL |

### 認証・セッション・チーム

| 変数名 | 既定値 | 参照元 | 説明 |
| :--- | :--- | :--- | :--- |
| `ROVON_DEV_AUTH_MODE` | `false` | `auth.py` | ローカル開発用ワンクリックログイン（`POST /api/auth/dev-login`）有効化。無効時は 404 |
| `ROVON_ALLOW_REGISTRATION` | `true` | `auth.py` | ログイン画面からのセルフサービス新規登録の許可 |
| `ROVON_SESSION_TTL_HOURS` | `168` | `auth.py` | パスワードログインセッションの有効期間（時間、`1`–`720`） |
| `ROVON_DEV_SESSION_TTL_HOURS` | `24` | `auth.py` | Dev ログインセッションの有効期間（時間、`1`–`168`） |
| `ROVON_COOKIE_SECURE` | `auto` | `auth_security.py` | セッション Cookie の `Secure` 属性（`auto` は HTTPS、または信頼プロキシ経由の `X-Forwarded-Proto: https` 時に `true`） |
| `ROVON_TRUSTED_PROXIES` | `""` | `auth_security.py`, `rate_limit.py` | `X-Forwarded-{For,Proto,Host}` を信頼するリバースプロキシ IP/CIDR（カンマ区切り、未設定時はすべて無視） |
| `ROVON_LOCAL_IMPORT_ALLOWED_ROOTS` | `""` | `importer.py` | `POST /api/datasets/import-local` の許可ディレクトリ一覧（`s3` モードでは未設定時は無効） |
| `ROVON_DEFAULT_TEAM_AUTO_JOIN` | `false` | `teams.py`, `database.py` | `true` の場合、新規ユーザーを共有 `Default` チームへ `viewer` として自動参加 |
| `ROVON_INITIAL_OWNER_USERNAME` | `""` | `teams.py`, `database.py` | `Default` チームに Owner が未設定のとき、指定ユーザー名（大小文字非区別）を `owner` に設定 |
| `ROVON_ALLOW_INVITE_LINKS` | `true` | `auth_security.py`, `team_invitations.py` | 共有可能なチーム招待リンク（`/invites#<token>`）を有効化。`false` でサーバー全体を Username のみモードに固定 |
| `ROVON_PUBLIC_BASE_URL` | `""` | `team_invitations.py` | 招待 URL 生成用の検証済み `http`/`https` オリジン（パス/クエリ/フラグメント/認証情報不可、`Host` ヘッダ非使用） |
| `ROVON_INVITE_RETENTION_DAYS` | `30` | `team_invitations.py`, `main.py` | 期限切れ・失効済み・上限到達の招待履歴を起動時に自動削除するまでの保持日数（`1`〜`365`、監査ログは保持） |
| `ROVON_SECRET_KEY` | 自動生成ファイル（`data/.rovon_secret_key`） | `hf_crypto.py`, `invite_crypto.py` | ユーザー別 HF トークンおよび再コピー用招待リンクの暗号化用マスター鍵。**複数 App サーバー運用時は全サーバーで同一値を必ず指定** |

### オブジェクトストレージ（S3 互換モード・任意）

`ROVON_STORAGE_BACKEND=s3` を有効化する前に、オプション依存を導入してください：

```bash
uv sync --project backend --extra s3
# pip の場合:
pip install "rovon[s3]"
```

| 変数名 | 既定値 | 参照元 | 説明 |
| :--- | :--- | :--- | :--- |
| `ROVON_STORAGE_BACKEND` | `local` | `storage_backend.py` | `local`（既定ローカル FS）または `s3`（S3, R2, MinIO, SeaweedFS, custom） |
| `ROVON_S3_PROVIDER` | `s3` | `storage_s3_profiles.py` | プロバイダプリセット：`s3`, `r2`, `minio`, `seaweedfs`, `custom` |
| `ROVON_S3_BUCKET` | *（`s3` 時は必須）* | `storage_s3_profiles.py` | 対象バケット名 |
| `ROVON_S3_PREFIX` | `""` | `storage_s3_profiles.py` | 任意のキープレフィックス（前後 `/` は自動正規化） |
| `ROVON_S3_ENDPOINT_URL` | *（`r2`, `minio`, `seaweedfs` 時は必須）* | `storage_s3_profiles.py` | バックエンド内部通信用の S3 API エンドポイント |
| `ROVON_S3_PUBLIC_ENDPOINT_URL` | `ROVON_S3_ENDPOINT_URL` と同じ | `storage_s3_profiles.py` | ブラウザ向け Presigned URL 署名専用エンドポイント（Docker 内の SeaweedFS / MinIO 等で正しい Host 署名に使用） |
| `ROVON_S3_REGION` | `auto`（`r2`）, `us-east-1`（`minio`/`seaweedfs`） | `storage_s3_profiles.py` | 署名リージョン（`AWS_DEFAULT_REGION` へフォールバック） |
| `ROVON_S3_ACCESS_KEY_ID` | *（IAM / 環境既定）* | `storage_s3_profiles.py` | S3 アクセスキー ID（IAM ロール利用時は省略可） |
| `ROVON_S3_SECRET_ACCESS_KEY` | *（IAM / 環境既定）* | `storage_s3_profiles.py` | S3 シークレットアクセスキー |
| `ROVON_S3_SESSION_TOKEN` | `""` | `storage_s3_profiles.py` | 任意の一時セッショントークン |
| `ROVON_S3_ADDRESSING_STYLE` | `virtual`（`s3`）, `path`（その他） | `storage_s3_profiles.py` | `virtual`, `path`, `auto` |
| `ROVON_S3_REQUEST_CHECKSUM_CALCULATION` | `when_required`（`r2`/`seaweedfs`） | `storage_s3_profiles.py` | botocore リクエストチェックサム設定（GCS XML API を `custom` で使う場合は `when_required` を指定） |
| `ROVON_S3_RESPONSE_CHECKSUM_VALIDATION` | `when_required`（`r2`/`seaweedfs`） | `storage_s3_profiles.py` | botocore レスポンスチェックサム設定（GCS XML API を `custom` で使う場合は `when_required` を指定） |
| `ROVON_MEDIA_DELIVERY_MODE` | `presigned` | `storage_s3_profiles.py`, `media_router.py`, `dataset_router.py` | `presigned`（署名付き URL へ `302` リダイレクト）または `proxy`（FastAPI 経由で Range `206` 中継） |
| `ROVON_S3_PRESIGN_TTL_SECONDS` | `900` | `storage_s3_profiles.py` | Presigned URL の有効秒数（`60`–`86400`） |
| `ROVON_OBJECT_CACHE_MAX_BYTES` | `5368709120`（5 GiB） | `storage_s3_profiles.py`, `storage_object_cache.py` | 各サーバーの `ROVON_CACHE_DIR/objects/` LRU ディスクキャッシュ上限（`0` で永続キャッシュ無効） |

---

## 5. ローカル → S3 / R2 / MinIO / SeaweedFS 移行手順

`local` と `s3` は完全に同一の相対キー構造（`<team_id>/<dataset_id>/...`）を使うため、専用移行 CLI は不要です：

1. `data/datasets/` の中身を `aws s3 sync` または `rclone copy` でバケット／プレフィックスへそのままコピーします。
2. **既存の PostgreSQL DB も必ず一緒に引き継ぎます**。S3 モードでは起動時自動スキャン（`scan_datasets()`）が無効なため、空の DB のままファイルだけコピーしても一覧には表示されません。
3. `import-local` の `mode="link"` で登録したデータセットは管理フォルダ外にあり、**丸ごとコピーから漏れます**。事前に管理フォルダ内へ移すか、移行後に `mode="copy"` 等で取り込み直してください。
4. `.env` で `ROVON_STORAGE_BACKEND=s3` と各プロバイダ変数（複数サーバー時は共通の `ROVON_SECRET_KEY` も）を設定し再起動します。

### 運用上の注意点

- **Presigned URL と CORS**: `<video>` には `crossOrigin` を付与せず（`<canvas>` 読取不要）、ZIP エクスポートも資格情報付き `fetch()` ではなくブラウザ標準ダウンロード遷移で取得するため、`presigned` 302 配信でもバケット側に `Access-Control-Allow-Credentials: true` は不要で、AWS S3 / Cloudflare R2 / GCS / MinIO / SeaweedFS でそのまま動作します。すべての通信を API 経由に閉じ込めたい場合は `ROVON_MEDIA_DELIVERY_MODE=proxy` を使用してください。
- **Google Cloud Storage（GCS）**: `ROVON_S3_PROVIDER=custom`、`ROVON_S3_ENDPOINT_URL=https://storage.googleapis.com`、`ROVON_S3_REGION=auto`、HMAC キーに加え、`ROVON_S3_REQUEST_CHECKSUM_CALCULATION=when_required` と `ROVON_S3_RESPONSE_CHECKSUM_VALIDATION=when_required` を設定してください。
- **ストレージ使用量集計**: `datasets.storage_bytes` はインポート／計測時のファイル合計サイズであり、バケット側の課金サイズ（未完了マルチパートアップロード・バージョニング等）やローカルキャッシュ（`ROVON_CACHE_DIR`）とは一致しない場合があります。エクスポート一時 ZIP（`<prefix>/_exports/`）は `export_jobs.artifact_size` として別枠集計されます。
- **`_exports/` のライフサイクルルール**: Rovon 側の TTL 掃除と併用し、バケット側にも `<prefix>/_exports/` を 1〜3 日で自動削除するライフサイクルルールを設定することを推奨します。
- **`cache/clear` の対象範囲**: `POST /api/storage/cache/clear` が削除するのは、**そのリクエストを受けた単一 App サーバーのローカルキャッシュのみ**です。共有 `objects/` キャッシュは `target="objects"` の明示指定（Default チーム編集・管理権限）時のみ削除され、`target="all"` ではスプライト／テレメトリキャッシュのみを削除します。

## 6. チーム招待リンク・ブラックリストのマイグレーション

起動時の `init_db()` で以下が自動適用されます：
- `team_invitations` および `team_bans` テーブルを `Base.metadata.create_all()` で作成。
- 既存 PostgreSQL の `teams` テーブルへ `allow_invite_links BOOLEAN NOT NULL DEFAULT TRUE` を `ensure_team_schema_migrations()` で冪等追加。

セキュリティ上の補足：
- 招待 URL はフラグメント形式（`/invites#<token>`）、プレビュー／参加 API は `POST`（JSON body）のため、サーバー／プロキシのアクセスログやクエリ文字列にトークンは残りません。
- 招待リンクの作成・復号コピーはチームの `owner` または `admin` ロールのみ可能です（`custom` で `can_manage_members` を持つメンバーは一覧確認・失効のみ可能）。
- 再コピー用の暗号化保存には `ROVON_SECRET_KEY`（ドメイン分離 HKDF-SHA256＋AES-256-GCM、`(team_id, invite_id)` AAD）を共有します。複数サーバー運用時は**全 App サーバーで同一の `ROVON_SECRET_KEY`** を指定してください。鍵を変更すると既存リンクの再コピーは `409` になりますが、SHA-256 ハッシュによる参加判定自体は引き続き動作します。

---

## HDF5（ALOHA / ACT）相互互換仕様

Rovon は内部標準形式を **LeRobot v3.0（Parquet + MP4）** に単一化したまま、標準依存 `h5py` を用いて ALOHA / ACT HDF5（`episode_*.hdf5`）との双方向変換を行います。

### 環境変数によるサイズ上限

| 変数名 | 既定値 | 用途 |
| :--- | :--- | :--- |
| `ROVON_MAX_EXPORT_BYTES` | `10737418240`（10 GiB） | **全エクスポート形式共通**（`lerobot_v3` および `hdf5` の JPEG / 非圧縮）の最大出力サイズ。`0` で無制限。実行前の推定サイズ＋空き容量チェック、および書き込み中の実サイズチェックの両方でガードします。 |
| `ROVON_MAX_DIRECT_UPLOAD_BYTES` | `2147483648`（2 GiB） | ブラウザ／直接 HDF5 および MCAP アップロードの合計上限（未設定時は旧 `ROVON_MAX_HDF5_UPLOAD_BYTES` へフォールバック）。`0` で無制限。数 GB 規模のデータセットはローカルパス取り込み（`POST /api/datasets/import-hdf5/local/jobs` / `POST /api/datasets/import-mcap/local/jobs`）を利用してください。 |

### データ対応表・往復属性

| HDF5 パス / 属性 | LeRobot v3.0 / Rovon | 備考 |
| :--- | :--- | :--- |
| `/observations/qpos` `(T, D)` float32 | `observation.state` | 軸名は `attrs["state_names"]`（JSON）に保持 |
| `/action` `(T, D)` float32 | `action` | 軸名は `attrs["action_names"]`（JSON）に保持 |
| `/observations/qvel` `(T, D)` float32 | `observation.velocity` | 任意。存在時のみ相互変換 |
| `/observations/effort` `(T, D)` float32 | `observation.effort` | 任意。存在時のみ相互変換 |
| `/observations/images/<cam>` | `observation.images.<cam>` | 読取時は非圧縮 4D `uint8` / 2D ゼロパディング JPEG + `/compress_len` / 1D `vlen=uint8` JPEG の 3 形式に自動対応 |
| `attrs["fps"]`, `robot_type`, `task`, `subtasks`, `sim` | データセット／エピソードメタデータ | ファイル内 attrs を優先（未記載時の既定 `fps=50`）。`subtasks` は JSON `[{"start_frame", "end_frame", "label"}]` |

### JPEG 圧縮格納規約と非可逆再圧縮の注意

- **エクスポート時（`hdf5_compression="jpeg"`、既定）**:
  - 内部 MP4 からデコードした RGB `uint8` フレームを Pillow JPEG（`jpeg_quality` 既定 **`90`**、API のみ `1〜100` 指定可・UI には非表示）でエンコードします。
  - `/observations/images/<cam>` は末尾 `0x00` パディング付きの 2D `uint8` 配列 `(T, max_len)` として格納します。
  - `/compress_len` はソート済みカメラ順（`attrs["compress_len_cameras"]`）の `int64` 配列 `(num_cams, T)` として格納します。
  - ルート属性に `attrs["compress"] = True` を設定します。
  - ZIP 梱包時は CPU 負荷を抑えるため **`ZIP_STORED`**（無圧縮格納）を使用し、1 エピソード追加ごとに一時 `.hdf5` を即削除してディスク二重保持を防ぎます。
- **非可逆再圧縮に関する注意**: 内部 MP4 映像から JPEG へ再圧縮する構造上、`jpeg_quality=100` を指定しても**元データと完全一致せず容量だけ大きく増加します**。通常は既定値の `90` で十分です。
- **複数 App サーバー時のチャンク送信注意**: ブラウザ直接アップロードは Nginx / Cloudflare の 1 リクエスト上限回避のため **32 MiB** チャンクで 1 ファイルずつ送信します。ローカルステージングディスクを使う複数サーバー構成では、同一セッションのチャンクを同一ノードへ届けるスティッキーセッション（または `ROVON_DATASETS_DIR` 共有）を設定してください。
- **セキュリティ**: インポート時に HDF5 の `ExternalLink`・`SoftLink`・外部ストレージ（`ds.external`）はすべて拒否します。ローカル HDF5 取り込みにも `ROVON_LOCAL_IMPORT_ALLOWED_ROOTS` およびシンボリックリンク脱出拒否がそのまま適用されます。

---

## ROS 2 CDR MCAP インポート仕様

Rovon は純 Python の `mcap`（MIT）・`rosbags`（Apache-2.0、`Stores.ROS2_JAZZY`）・`zstandard`・`lz4` を用いて、**ROS 2 CDR `.mcap`**（`1 .mcap = 1 episode`）を内部標準の **LeRobot v3.0（Parquet + MP4）** へ変換して取り込みます（ROS 2 本体不要）。

- **取り込み経路**: ブラウザ 32 MiB チャンク分割送信（**MCAP** タブ、送信前に末尾 8 MiB スライスで Summary 検査／未インデックス時はアップロード後セッション検査）と、許可済みローカルパス取り込み（`ROVON_LOCAL_IMPORT_ALLOWED_ROOTS`）。誤取り込み防止のため ZIP 内 `.mcap` の自動判別は対象外としています。
- **対応 ROS 2 CDR スキーマ（v1）**:
  - カラーカメラ: `sensor_msgs/msg/Image`（`rgb8` / `bgr8` / `rgba8` / `bgra8` / `mono8`、偶数解像度・最大 `4096`）、`sensor_msgs/msg/CompressedImage`（JPEG/PNG、`compressedDepth` 拒否）。
  - 数値ベクトル（v1 は単一トピック割当）: `sensor_msgs/msg/JointState`（`position` / `velocity` / `effort`、任意の `observation.velocity`・`observation.effort` 同時出力）、`std_msgs/msg/Float32MultiArray` / `Float64MultiArray` / `Int32MultiArray`、`geometry_msgs/msg/Twist` / `TwistStamped`、`Pose` / `PoseStamped`、`trajectory_msgs/msg/JointTrajectoryPoint`。
  - 未選択の深度画像（`16UC1` / `32FC1` / `mono16`）・点群・`/tf`・カスタム `.msg`/`.idl` はスキップし、明示割当された場合のみ `400` で拒否します。
- **時間同期・`action_mode`**:
  - 両パスとも `log_time_order=True` で走査し、非単調格納に対応します。
  - 全割当トピックの `log_time` 共通区間 `[max(first), min(last)]` 上で、整数ナノ秒の固定 FPS グリッド＋厳密 **ZOH（直前値保持）** のみでリサンプリングします（線形補間による角度／クォータニオンのワープを防止）。
  - `max(1.0s, 10 / fps)` 以上の欠損ギャップを検知した場合は、取り込みを止めず `ImportDatasetResult.warnings` に警告を返します。
  - `action_mode`: `"topic"`（明示トピック）、`"none"`（`observation.state` のみ。TelemetryGraph・TLB1・LeRobot / HDF5 エクスポートと互換）、`"shift_state"`（`action[t] = observation.state[t + 1]`、最終フレームは保持）。
