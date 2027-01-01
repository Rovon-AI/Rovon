# 複数人同時編集・ソフトプレゼンス・楽観的競合制御

[English](../../design/multi-user-collaboration.md) | 日本語

**ステータス**: 実装済み

Rovon は **ソフトプレゼンス ＋ 必須楽観的ロック ＋ 安全限定 3-Way 自動マージ**（**Route A**）を採用しています。

---

## 1. 設計判断：なぜ排他ロック（Auto-Lock）を廃止したのか？

旧仕様ではチーム設定でエピソード単位の排他ロック（Auto-Lock / HTTP `423 Locked` / 無操作タイムアウト解除 / 管理者強制解除）を選択できましたが、実運用上の課題から **完全に撤廃** しました。

1. **非重複作業への過剰なブロック**: ロボティクスデータのキュレーションでは「A さんが `Task` 文を直し、B さんが同じエピソードの `Trim` 範囲を調整する」ことが日常的に起きます。排他ロックはデータ競合が起きない作業まで止めてしまいます。
2. **無操作タイマーのストレス**: 別タブや別アプリで作業指示書・Slack スレッドを 1〜2 分確認しただけでロックが解除され、意図せず閲覧モードへ戻される不満が生じます。
3. **ショートカットとモードの矛盾**: 閲覧モードで開いた際に `I`/`O`/`S`/`Delete` キーが無効になるのか自動ロック取得するのかが不自然になり、UI と操作感が複雑化します。

そのため Rovon ではサーバー側での排他ロックを一切持たず、`can_edit` 権限があれば誰でもすぐ編集でき、**ソフトプレゼンス**で他者の閲覧・編集状況を可視化しつつ、**保存時の楽観的ロック＋3-Way 自動マージ**でデータ整合性を担保します。

---

## 2. ソフトプレゼンスとインメモリ SSE Hub

### 2.1 プレゼンスのライフサイクル

- **タブ単位アクター ID**: ブラウザタブごとに `X-Rovon-Actor-Id` を発行し、サーバー側で `<user_id>:<tab_id>` にスコープ化します。同一ユーザーの別タブも区別され、他人の Undo 履歴を操作できません。
- **デバウンス参加とハートビート（`useEpisodePresence.ts`）**: エピソード切替時は `400ms`（`PRESENCE_DEBOUNCE_MS`）デバウンスしてから `PUT /api/datasets/{id}/presence` を送り、矢印キー長押し時の DB 負荷を抑えます。生存中は `15s`（`PRESENCE_HEARTBEAT_INTERVAL_MS`）ごとに延長し、`45s`（`PRESENCE_LEASE_TTL_S`）で期限切れ行を削除します。
- **離脱と再接続 ABA 誤削除防止**: タブを閉じる際は `pagehide` で `POST /api/datasets/{id}/presence/leave`（`navigator.sendBeacon` / `keepalive`）を送ります。また SSE 切断時の `finally` クリーンアップでは `DatasetEventHub.has_actor(dataset_id, actor_id)` を確認し、リロード等で同じタブの新しい SSE 接続が既に張られている場合はプレゼンスを消さない（ABA 競合防止）設計になっています。
- **権限変更の即時反映**: Owner/Admin がメンバーを `viewer` へ降格または削除した際（`team_members.py`）、`sync_member_presence_permissions()` が即座に `episode_presence` を更新・削除し、SSE へ `presence_changed` と `permissions_changed` を配信します。

### 2.2 なぜ DB ポーリングではなく PostgreSQL `LISTEN/NOTIFY` ＋ インメモリ Hub なのか

- **DB ポーリングを使わない理由**: 開いている全ブラウザが数秒おきに `curated_episodes` や `episode_presence` をポーリングすると、接続プール消費と無駄なクエリが急増します。
- **配信の仕組み（`realtime.py`）**: DB 更新トランザクション内で `pg_notify('rovon_dataset_events', payload)` を発行し、単一バックグラウンド `LISTEN` スレッドがコミット済み通知を受信してプロセス内の `DatasetEventHub` から各 SSE ストリーム（`GET /api/datasets/{id}/events`、`15s` ping）へファンアウトします。
- **複数サーバー配信とプロセスローカル境界**: 各 App サーバー／ワーカーは各自の PostgreSQL `LISTEN rovon_dataset_events` スレッドを持つため、`dataset_mutated`・`presence_changed`・`access_changed`・`job_cancel_requested` は**複数サーバー間でも自動配信**されます（再接続時は合成 `requires_window_sync=True` で自動再同期）。プロセスローカルに残るのはローカルキャッシュ（`ROVON_CACHE_DIR`）、メモリ内レートリミッタ、および `DatasetEventHub.has_actor()` 高速判定のみであり、SSE 切断時の Presence 削除には `5s` の `last_heartbeat_at` 猶予を設けることで別ノードへ再接続したユーザーの誤削除を防いでいます。
- **検索・フィルタ操作での非切断（`useStudioEvents.ts`）**: `silentlySyncDatasetWindow` や `loadTeamWorkspace` を Ref 経由で参照し、`useEffect` 依存配列を `[selectedDatasetId, currentUserId]` のみに限定しています。そのため検索入力や「削除済み表示」の切替で SSE やプレゼンスが切断されません。

---

## 3. Clean Viewing vs. Dirty Editing 状態遷移

**防ぎたい事故**: SSE 受信のたびに無条件で `EpisodeDetail` と `baseVersion` を上書きすると、編集中のユーザーの `baseVersion` まで勝手に最新化されてしまい、同時編集で上書き事故が起きても 409 モーダルが出なくなります。逆に、ただ再生して見ているだけの画面までバージョン固定すると、何も編集していないのに「最新を反映」や不要な 409 が連発します。

```mermaid
stateDiagram-v2
  [*] --> CleanViewing: エピソードを開く / 切り替える
  CleanViewing --> CleanViewing: SSE dataset_mutated (画面と基準バージョンを即時自動追従)
  CleanViewing --> DirtyEditing: EditTab 入力値がサーバー基準値から変化
  DirtyEditing --> CleanViewing: 入力を元の値に戻す (派生判定が自動で false へ復帰)
  DirtyEditing --> DirtyEditing: SSE dataset_mutated (baseVersion を固定し通知バー表示)
  DirtyEditing --> CleanViewing: 「最新を反映」(部分マージ) または保存成功
```

### 派生 `hasLocalEditIntent` と部分「最新を反映」

1. **派生状態による編集着手判定（`computeEditDraftDirtyState` / `collaboration.ts`）**: 手動の boolean フラグではなく、`taskDraft !== syncedBaseline.task || inFrame !== 0 || outFrame !== syncedBaseline.maxFrame` の派生値で判定します。文字を打ってから Backspace で元に戻せば、自動的に `CleanViewing`（即時自動追従）へ戻ります。
2. **タブ切替時の保持**: `InspectorPane.tsx` で `<TabsContent value="edit" keepMounted>` を指定しているため、`Overview` タブへ切り替えても入力中ドラフトと dirty 状態は維持されます。
3. **部分「最新を反映」（`mergePartialRemoteEpisodeDrafts`）**: 編集中に他メンバーの更新を受信すると `HeaderBar` 直下の `StudioNotificationBanner.tsx` に「最新を反映」ボタンが表示されます。押下すると最新サーバー状態を取得し、`baseVersion` と **未編集フィールドのみ** を同期し、**自分が編集中のフィールド（例：`taskDraft`）は消さずに維持**します（トリム編集中の場合は新しいフレーム長に合わせて安全にクランプ）。
4. **即時保存ショートカットとの整合**: `EditTab` の入力欄・`Set In` / `Set Out` はドラフト更新（`hasLocalEditIntent = true`）である一方、`TimelineControls` やキーボードショートカット（`I`/`O`/`S`/`Delete`）は現在の `baseVersion` で即座に保存 API を呼び出します。

---

## 4. 楽観的ロック・3-Way 自動マージ・409 競合ルール

すべての単一・一括編集 API で `expected_version`（または `allEpisodes` サマリから収集する `expected_versions`）が **必須** です。未指定は `422` となります。

### 4.1 項目別バージョンカラム（`curated_episodes`）

`version` に加え、行ごとに 4 つの項目別バージョンを保持します。

- `task_updated_version`
- `clips_updated_version`
- `deleted_updated_version`
- `structure_updated_version`（`split`, `merge`, `unmerge` 時に記録）

### 4.2 競合判定フロー（`resolve_optimistic_concurrency` / `editor_common.py`）

```mermaid
flowchart TD
  Start["expected_version 付きで編集リクエスト到着"]
  CheckMatch{"expected_version == ce.version?"}
  Clean["そのまま適用し version を +1"]
  CheckStruct{"structure_updated_version > expected_version<br/>または操作が structure?"}
  ErrStruct["409 reason: structure_changed<br/>(上書き禁止)"]
  CheckDel{"deleted_updated_version > expected_version<br/>または操作が deleted?"}
  ErrDel["409 reason: deleted<br/>(上書き禁止)"]
  CheckOverlap{"同一項目が更新済み?<br/>(task vs task / clips vs clips)"}
  ErrField["409 reason: field_conflict<br/>(差分モーダルで上書き可)"]
  AutoMerge["3-Way 自動マージ!<br/>非重複項目のみ適用し auto_merged=true"]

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

### 4.3 削除・構造変更が絶対に自動マージされない理由

- **削除（`is_deleted`）vs `Task` / `Trim`**: A さんが不要として削除した直後に B さんが `Task` を保存しても自動マージすると、「ゴミ箱に入ったエピソードのタスク名だけが書き換わり、B さんは削除に気づかない」バグが起きます。そのため `deleted` 競合は必ず `409`（`reason: "deleted"`）とし、`ConflictResolutionDialog.tsx` でも **「自分の変更で上書き」を非表示** にして最新状態の採用を促します。
- **構造変更（`split` / `merge` / `unmerge`）vs `Task` / `Trim`**: 分割や結合はエピソードの単位・クリップ構成・フレーム数そのものを変えるため、古い前提での保存は危険です。`structure_changed` も必ず `409` ＋上書き不可とします。
- **独立した `task` vs `clips`**: A さんがトリム（`v1 → v2`）し、B さんが `v1` のままタスク名を保存すると、サーバーは `v2` のトリムを保持したまま `task_text` だけを更新して `v3`（`auto_merged: true`）を返し、通知バーで自動マージを知らせます。
- **単一項目 Undo/Redo（`history_manager.py`）**: `edit_task`, `trim`, `reset_trim`, `reorder_clips` の Undo/Redo も 3-Way マージに対応しています。過去の `split` より *後* に記録された `edit_task` は他者の `trim` が入っても Undo 可能ですが、`edit_task` より *後* に他者が `split` した場合は `409 structure_changed` になります。自身の連続 Undo（例：`unmerge` Undo → `reorder_clips` Undo）はスナップショット完全一致としてそのまま成功します。

---

## 5. コード探索用索引

| レイヤー | ファイル | 責務 |
| :--- | :--- | :--- |
| **Backend 競合制御** | `editor_common.py`, `editor.py`, `editor_clips.py`, `history_manager.py`, `episode_queries.py`, `router_common.py`, `episode_router.py` | 必須 `expected_version`、`resolve_optimistic_concurrency`、3-Way Undo/Redo、型付き 409 レスポンス |
| **Backend プレゼンス・SSE** | `presence.py`, `presence_common.py`, `presence_router.py`, `realtime.py`, `authorization.py`, `dataset_router.py`, `team_members.py` | ソフトプレゼンス TTL/ハートビート、`DatasetEventHub`、`has_actor` ABA 保護、`permissions_changed` SSE |
| **Frontend 同期・状態** | `lib/collaboration.ts`, `lib/useEpisodePresence.ts`, `components/studio/useStudioEvents.ts`, `useStudioMutations.ts`, `useStudioResultAppliers.ts`, `useConflictResolution.ts` | 派生 dirty 判定、部分「最新を反映」、Ref 安定化 SSE 購読・再接続再同期、409 解決処理 |
| **Frontend UI** | `components/CurationStudio.tsx`, `HeaderBar.tsx`, `studio/StudioNotificationBanner.tsx`, `inspector/EditTab.tsx`, `inspector/CollaborationBanners.tsx`, `CollaboratorsPopover.tsx`, `ConflictResolutionDialog.tsx` | 全幅通知バー、SSE 接続状態バッジ、ソフトプレゼンス表示、理由別 409 モーダル |
