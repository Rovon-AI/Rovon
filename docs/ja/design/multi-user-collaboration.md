# 複数人同時編集・プレゼンス・ハイブリッド競合制御

**ステータス**: 実装済み（リアルタイム協調基盤の主要機能は実装完了。将来の拡張余地は末尾に記載）  
**関連モジュール**:
- Backend: [`presence.py`](../../../backend/src/rovon_server/presence.py), [`presence_router.py`](../../../backend/src/rovon_server/presence_router.py), [`realtime.py`](../../../backend/src/rovon_server/realtime.py), [`editor.py`](../../../backend/src/rovon_server/editor.py), [`teams.py`](../../../backend/src/rovon_server/teams.py)
- Frontend: [`collaboration.ts`](../../../frontend/src/lib/collaboration.ts), [`useEpisodePresence.ts`](../../../frontend/src/lib/useEpisodePresence.ts), [`CollaboratorsPopover.tsx`](../../../frontend/src/components/CollaboratorsPopover.tsx), [`ConflictResolutionDialog.tsx`](../../../frontend/src/components/ConflictResolutionDialog.tsx), [`TeamGeneralTab.tsx`](../../../frontend/src/components/teams/TeamGeneralTab.tsx)

---

## 1. ハイブリッド競合制御モデル

Rovon はチーム単位で **ソフトプレゼンスモード（既定）** と **エピソード自動ロックモード（任意）** を切り替えられるハイブリッド設計を採用しています。

### 1.1 ソフトプレゼンスモード（既定: `teams.episode_auto_lock = false`）

- 編集をブロックせず、誰がどのエピソードを閲覧／編集中かをリアルタイムに表示します。
- **下書き保護**: リモートから SSE で更新通知が届いても、ローカルで編集中の `taskDraft` や Trim `inFrame` / `outFrame` を上書きせず、インラインバナーでリモート更新を通知します。
- **409 競合解決 (`ConflictResolutionDialog.tsx`)**: 保存または Undo / Redo 時に `version` 不一致で `409 Conflict` が発生した場合、「自分の変更」と「サーバー最新（＋最終更新者 `updated_by_user`）」の差分を比較し、以下を選択できます：
  1. **最新を取り込む**: サーバー最新状態でローカルを更新
  2. **自分の変更で上書き**: 最新 `version` を指定して再送信
  3. **競合する履歴ステップをスキップ**: Undo / Redo 競合時に `POST /api/datasets/{dataset_id}/history/skip` で該当ステップをスキップ

### 1.2 エピソード自動ロックモード（`teams.episode_auto_lock = true`）

- 共有チームの `Teams → General` から `can_manage_members` 権限を持つメンバーが有効化できます（`Personal` チームでは UI 非表示、API `PATCH /api/teams/{id}/settings` は `400` で拒否）。新規共有チームおよび初期 `Default` チームの初期値は `ROVON_DEFAULT_EPISODE_AUTO_LOCK` で制御されます。
- **先着リースロック**:
  - DB の `episode_presence` テーブルと部分ユニークインデックス `uq_episode_presence_active_lock`（`WHERE has_lock IS TRUE AND episode_id IS NOT NULL`）により、同一エピソードに対する同時ロックを DB レベルで 1 件に保証します。
  - **リース TTL**: `45` 秒（`PRESENCE_LEASE_TTL_S = 45`）
  - **ハートビート間隔**: `15` 秒（`PRESENCE_HEARTBEAT_INTERVAL_MS = 15_000`、TTL の 1/3）
  - **参加デバウンス**: `400ms`（`PRESENCE_DEBOUNCE_MS = 400`）
- **ロック中の振る舞い**:
  - 他メンバーも該当エピソードの閲覧・動画再生・テレメトリ確認は可能です。編集系 API のみが HTTP `423 Locked` で保護されます。
  - 同一ユーザーが別タブで同じエピソードを開いた場合は自動引き継ぎ（Takeover）を行います。
  - `Split` 実行時は新規作成されたエピソードへもロックを引き継ぎます。
  - `Owner` / `Admin` は `POST /api/datasets/{id}/episodes/{ep_id}/lock/force-release` で強制ロック解除が可能です。
- **動画一時停止中専用アイドル解放**:
  - 無操作タイマー（`150` 秒無操作 + `30` 秒カウントダウン警告、`IDLE_LOCK_TIMEOUT_MS` / `IDLE_LOCK_WARNING_MS`）は **動画が一時停止中（`!isPlaying`）のみ** カウントし、再生中の誤解放を防ぎます。

---

## 2. リアルタイム通知（SSE & PostgreSQL `LISTEN/NOTIFY`）

- `realtime.py` は PostgreSQL の `NOTIFY rovon_dataset_events`（ペイロード上限 `7500` バイト）と単一 `LISTEN` スレッドを介し、各ワーカー・クライアントへ `GET /api/datasets/{dataset_id}/events`（SSE、ハートビート `15` 秒）でイベントを配信します。
- 主なイベント種別: データセット編集更新、`presence_changed`、`team_settings_changed`。
- SSE 切断時およびブラウザの `pagehide`（`POST /api/datasets/{dataset_id}/presence/leave` via `navigator.sendBeacon`）時にプレゼンスとロックを即時クリーンアップします。

---

## 3. 今後の拡張余地（未実装・検討事項）

以下は現時点では未実装であり、将来的な拡張候補として位置づけられています：

- **フィールド単位の自動マージ / CRDT**: 現在はエピソード単位の `version` 楽観ロック + 409 手動差分解決のみであり、複数フィールドの部分自動マージは未実装です。
- **チームアクティビティ履歴の永続化強化**: `TeamActivityTab.tsx` 等の監査ログ用途で、操作履歴を長期保持する専用監査テーブルは未実装です。
