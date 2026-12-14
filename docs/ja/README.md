# Rovon ドキュメント

[English](../README.md) | 日本語

**Rovon** のアーキテクチャ、環境構築、データベーススキーマ、API / RBAC、および主要機能の詳細設計をまとめたドキュメント一覧です。  
開発ワークフロー・PR チェックリスト・コントリビューション規約は [CONTRIBUTING.md](../../CONTRIBUTING.md) を、利用開始ガイドは [README.ja.md](../../README.ja.md)（[English](../../README.md)）を参照してください。

> [!NOTE]
> `docs/`（英語）と `docs/ja/`（日本語）は常に両方同期して更新してください。

---

## 全体共通仕様（`docs/ja/`）

| ドキュメント | 対象領域 | ステータス |
| :--- | :--- | :--- |
| [architecture.md](./architecture.md) | 全体アーキテクチャ、単一オリジン配信、Backend / Frontend 層構造、参照分離設計、テストピラミッドと CI | 実装済み |
| [setup-and-env.md](./setup-and-env.md) | PostgreSQL・`uv`・`npm` セットアップ、単一サーバー / HMR 開発モード、CLI (`team_cli.py`)、全環境変数リファレンス | 実装済み |
| [database-schema.md](./database-schema.md) | PostgreSQL 全 10 テーブル定義、制約・インデックス、2 層非破壊キュレーション設計、`init_db()` 冪等マイグレーション | 実装済み |
| [api-and-rbac.md](./api-and-rbac.md) | Cookie セッション認証、CSRF・レートリミット、`Team → Dataset` RBAC、全ルーター API エンドポイント体系 | 実装済み |

---

## 個別機能の詳細仕様（`docs/ja/design/`）

| ドキュメント | 対象領域 | ステータス |
| :--- | :--- | :--- |
| [dataset-ingestion-and-storage.md](./design/dataset-ingestion-and-storage.md) | スキャン・ZIP/ローカルインポート・境界防御・チーム別 UUID ストレージ・`10×10` WebP スプライト / `TLB1` キャッシュ・非同期 ZIP エクスポート | 実装済み |
| [studio-editor.md](./design/studio-editor.md) | 3 ペイン Curation Studio UI、60fps 同期再生ストア、Trim / Split / Merge / Reorder / Unmerge / Soft Delete、アクター別 O(1) Undo/Redo | 実装済み |
| [multi-user-collaboration.md](./design/multi-user-collaboration.md) | リアルタイムプレゼンス、チーム任意エピソード自動ロック（45s TTL / 15s ハートビート / 150s+30s 一時停止中アイドル解放）、409 競合解決・履歴スキップ、SSE 配信 | 実装済み（一部拡張余地あり） |
