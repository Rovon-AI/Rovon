"""Idempotent PostgreSQL schema migrations run during application initialization."""

from __future__ import annotations

import os
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import Engine, inspect, text

from .order_key import generate_initial_keys


def ensure_team_schema_migrations(conn: Any, inspector: Any) -> None:
    """Idempotently create Default team, migrate datasets.team_id, and backfill user teams."""
    if inspector.has_table("teams"):
        team_columns = {col["name"] for col in inspector.get_columns("teams")}
        if "is_default" not in team_columns:
            conn.execute(
                text("ALTER TABLE teams ADD COLUMN is_default BOOLEAN NOT NULL DEFAULT FALSE")
            )
        if "episode_auto_lock" not in team_columns:
            conn.execute(
                text(
                    "ALTER TABLE teams ADD COLUMN episode_auto_lock BOOLEAN NOT NULL DEFAULT FALSE"
                )
            )
        if "allow_invite_links" not in team_columns:
            conn.execute(
                text(
                    "ALTER TABLE teams ADD COLUMN allow_invite_links BOOLEAN NOT NULL DEFAULT TRUE"
                )
            )
    if inspector.has_table("team_members"):
        tm_columns = {col["name"] for col in inspector.get_columns("team_members")}
        if "permissions_json" not in tm_columns:
            conn.execute(
                text("ALTER TABLE team_members ADD COLUMN permissions_json JSONB")
            )

    if not inspector.has_table("teams") or not inspector.has_table("team_members"):
        return

    now = datetime.now(UTC)
    default_row = conn.execute(
        text("SELECT id, is_default FROM teams WHERE slug = 'default' LIMIT 1")
    ).first()
    if default_row is None:
        conn.execute(
            text(
                """
                INSERT INTO teams (id, slug, name, is_personal, is_default, created_by, created_at, updated_at)
                VALUES (:id, 'default', 'Default', FALSE, TRUE, NULL, :now, :now)
                ON CONFLICT (slug) DO NOTHING
                """
            ),
            {"id": uuid.uuid4(), "now": now},
        )
        default_row = conn.execute(
            text("SELECT id, is_default FROM teams WHERE slug = 'default' LIMIT 1")
        ).first()
    assert default_row is not None
    default_team_id, default_flag = default_row
    if not default_flag:
        conn.execute(
            text("UPDATE teams SET is_default = TRUE WHERE id = :id"),
            {"id": default_team_id},
        )

    if inspector.has_table("datasets"):
        ds_columns = {col["name"] for col in inspector.get_columns("datasets")}
        ds_indexes = {idx["name"] for idx in inspector.get_indexes("datasets")} | {
            uc["name"] for uc in inspector.get_unique_constraints("datasets")
        }
        if "team_id" not in ds_columns:
            conn.execute(text("ALTER TABLE datasets ADD COLUMN team_id UUID"))
            conn.execute(
                text("UPDATE datasets SET team_id = :default_team_id WHERE team_id IS NULL"),
                {"default_team_id": default_team_id},
            )
            conn.execute(text("ALTER TABLE datasets ALTER COLUMN team_id SET NOT NULL"))

        has_team_fk = conn.execute(
            text(
                """
                SELECT 1
                FROM pg_constraint c
                JOIN pg_class t ON c.conrelid = t.oid
                JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
                WHERE t.relname = 'datasets'
                  AND c.contype = 'f'
                  AND a.attname = 'team_id'
                LIMIT 1
                """
            )
        ).first()
        if has_team_fk is None:
            conn.execute(
                text(
                    "ALTER TABLE datasets ADD CONSTRAINT fk_datasets_team_id "
                    "FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE RESTRICT"
                )
            )
        if "idx_datasets_team_id" not in ds_indexes:
            conn.execute(
                text("CREATE INDEX IF NOT EXISTS idx_datasets_team_id ON datasets (team_id)")
            )

        if "created_by" not in ds_columns:
            conn.execute(
                text(
                    "ALTER TABLE datasets ADD COLUMN created_by UUID "
                    "REFERENCES users(id) ON DELETE SET NULL"
                )
            )

        if "name" not in ds_columns:
            conn.execute(text("ALTER TABLE datasets ADD COLUMN name TEXT"))
            conn.execute(text("UPDATE datasets SET name = id WHERE name IS NULL"))
            conn.execute(text("ALTER TABLE datasets ALTER COLUMN name SET NOT NULL"))

        if "uq_datasets_team_name" not in ds_indexes:
            conn.execute(
                text("CREATE UNIQUE INDEX IF NOT EXISTS uq_datasets_team_name ON datasets (team_id, name)")
            )

        if "storage_bytes" not in ds_columns:
            # Keep existing rows NULL (unmeasured) rather than backfilling 0 bytes.
            conn.execute(text("ALTER TABLE datasets ADD COLUMN storage_bytes BIGINT"))

        if "hf_repo_id" not in ds_columns:
            conn.execute(text("ALTER TABLE datasets ADD COLUMN hf_repo_id TEXT"))
        if "hf_revision" not in ds_columns:
            conn.execute(text("ALTER TABLE datasets ADD COLUMN hf_revision TEXT"))

    if inspector.has_table("users"):
        auto_join_raw = os.getenv("ROVON_DEFAULT_TEAM_AUTO_JOIN", "")
        auto_join_enabled = auto_join_raw.strip().lower() in ("1", "true", "yes", "on")
        initial_owner_raw = os.getenv("ROVON_INITIAL_OWNER_USERNAME", "").strip().lower()
        initial_owner = initial_owner_raw or None

        has_default_owner = (
            conn.execute(
                text(
                    "SELECT 1 FROM team_members WHERE team_id = :tid AND role = 'owner' LIMIT 1"
                ),
                {"tid": default_team_id},
            ).first()
            is not None
        )
        users_rows = conn.execute(
            text("SELECT id, username_normalized FROM users ORDER BY created_at ASC, id ASC")
        ).all()
        for user_id, uname_norm in users_rows:
            personal_id = conn.execute(
                text(
                    "SELECT id FROM teams WHERE is_personal = TRUE AND created_by = :uid LIMIT 1"
                ),
                {"uid": user_id},
            ).scalar_one_or_none()
            personal_created = False
            if personal_id is None:
                personal_created = True
                base_slug = f"personal-{uname_norm}"
                slug_taken = (
                    conn.execute(
                        text("SELECT 1 FROM teams WHERE slug = :slug LIMIT 1"),
                        {"slug": base_slug},
                    ).first()
                    is not None
                )
                slug = f"{base_slug}-{str(user_id)[:8]}" if slug_taken else base_slug
                conn.execute(
                    text(
                        """
                        INSERT INTO teams (id, slug, name, is_personal, is_default, created_by, created_at, updated_at)
                        VALUES (:id, :slug, 'Personal', TRUE, FALSE, :uid, :now, :now)
                        ON CONFLICT (slug) DO NOTHING
                        """
                    ),
                    {"id": uuid.uuid4(), "slug": slug, "uid": user_id, "now": now},
                )
                personal_id = conn.execute(
                    text(
                        "SELECT id FROM teams WHERE is_personal = TRUE AND created_by = :uid LIMIT 1"
                    ),
                    {"uid": user_id},
                ).scalar_one()

            conn.execute(
                text(
                    """
                    INSERT INTO team_members (team_id, user_id, role, permissions_json, joined_at)
                    VALUES (:tid, :uid, 'owner', NULL, :now)
                    ON CONFLICT (team_id, user_id) DO NOTHING
                    """
                ),
                {"tid": personal_id, "uid": user_id, "now": now},
            )

            if initial_owner is not None and uname_norm == initial_owner and not has_default_owner:
                conn.execute(
                    text(
                        """
                        INSERT INTO team_members (team_id, user_id, role, permissions_json, joined_at)
                        VALUES (:tid, :uid, 'owner', NULL, :now)
                        ON CONFLICT (team_id, user_id) DO UPDATE
                        SET role = 'owner', permissions_json = NULL
                        """
                    ),
                    {"tid": default_team_id, "uid": user_id, "now": now},
                )
                has_default_owner = True
            elif personal_created and auto_join_enabled:
                conn.execute(
                    text(
                        """
                        INSERT INTO team_members (team_id, user_id, role, permissions_json, joined_at)
                        VALUES (:tid, :uid, 'viewer', NULL, :now)
                        ON CONFLICT (team_id, user_id) DO NOTHING
                        """
                    ),
                    {"tid": default_team_id, "uid": user_id, "now": now},
                )


def ensure_schema_migrations(engine: Engine) -> None:
    """Idempotently upgrade legacy curated_episodes/edit_histories/team schemas in PostgreSQL."""
    with engine.begin() as conn:
        inspector = inspect(conn)
        if inspector.has_table("curated_episodes"):
            columns = {col["name"] for col in inspector.get_columns("curated_episodes")}
            if "sort_key" not in columns:
                conn.execute(text('ALTER TABLE curated_episodes ADD COLUMN sort_key TEXT COLLATE "C"'))
                order_clause = (
                    "dataset_id ASC, display_order ASC, id ASC"
                    if "display_order" in columns
                    else "dataset_id ASC, id ASC"
                )
                rows = conn.execute(
                    text(f"SELECT id, dataset_id FROM curated_episodes ORDER BY {order_clause}")
                ).all()

                ids_by_dataset: dict[str, list[Any]] = {}
                for row_id, ds_id in rows:
                    ids_by_dataset.setdefault(str(ds_id), []).append(row_id)

                update_params: list[dict[str, Any]] = []
                for ds_ids in ids_by_dataset.values():
                    keys = generate_initial_keys(len(ds_ids))
                    for row_id, sort_key in zip(ds_ids, keys, strict=True):
                        update_params.append({"id": row_id, "sort_key": sort_key})

                if update_params:
                    conn.execute(
                        text("UPDATE curated_episodes SET sort_key = :sort_key WHERE id = :id"),
                        update_params,
                    )
                conn.execute(text("ALTER TABLE curated_episodes ALTER COLUMN sort_key SET NOT NULL"))

            if "display_order" in columns:
                conn.execute(text("DROP INDEX IF EXISTS idx_curated_episodes_dataset_order"))
                conn.execute(text("DROP INDEX IF EXISTS idx_curated_episodes_dataset_deleted_order"))
                conn.execute(text("ALTER TABLE curated_episodes DROP COLUMN display_order"))

            if "version" not in columns:
                conn.execute(
                    text("ALTER TABLE curated_episodes ADD COLUMN version INTEGER NOT NULL DEFAULT 1")
                )
            for sub_col in (
                "task_updated_version",
                "clips_updated_version",
                "subtasks_updated_version",
                "deleted_updated_version",
                "structure_updated_version",
            ):
                if sub_col not in columns:
                    conn.execute(
                        text(
                            f"ALTER TABLE curated_episodes ADD COLUMN {sub_col} INTEGER NOT NULL DEFAULT 0"
                        )
                    )
            if "subtasks" not in columns:
                conn.execute(
                    text(
                        "ALTER TABLE curated_episodes ADD COLUMN subtasks JSONB NOT NULL DEFAULT '[]'::jsonb"
                    )
                )
            if "updated_by" not in columns:
                conn.execute(
                    text(
                        "ALTER TABLE curated_episodes ADD COLUMN updated_by UUID "
                        "REFERENCES users(id) ON DELETE SET NULL"
                    )
                )
            if "frame_count" not in columns:
                conn.execute(
                    text(
                        "ALTER TABLE curated_episodes ADD COLUMN frame_count INTEGER NOT NULL DEFAULT 0"
                    )
                )
                conn.execute(
                    text(
                        """
                        UPDATE curated_episodes AS ce
                        SET frame_count = COALESCE((
                            SELECT SUM(
                                (elem->>'end_frame')::bigint - (elem->>'start_frame')::bigint + 1
                            )::integer
                            FROM jsonb_array_elements(ce.clips) AS elem
                        ), 0)
                        """
                    )
                )

            ce_indexes = {idx["name"] for idx in inspector.get_indexes("curated_episodes")} | {
                uc["name"] for uc in inspector.get_unique_constraints("curated_episodes")
            }
            if "uq_curated_episodes_dataset_sort_key" not in ce_indexes:
                conn.execute(
                    text(
                        "CREATE UNIQUE INDEX IF NOT EXISTS uq_curated_episodes_dataset_sort_key "
                        "ON curated_episodes (dataset_id, sort_key)"
                    )
                )
            if "idx_curated_episodes_dataset_deleted_sort_key" not in ce_indexes:
                conn.execute(
                    text(
                        "CREATE INDEX IF NOT EXISTS idx_curated_episodes_dataset_deleted_sort_key "
                        "ON curated_episodes (dataset_id, is_deleted, sort_key)"
                    )
                )
            if inspector.has_table("edit_histories"):
                conn.execute(text("DROP TABLE IF EXISTS edit_histories"))

        ensure_team_schema_migrations(conn, inspector)

        if inspector.has_table("users"):
            # Why inspect columns before ALTER TABLE: PostgreSQL acquires ACCESS EXCLUSIVE
            # even on no-op `ADD COLUMN IF NOT EXISTS`, which self-deadlocks if `init_db()`
            # runs on a second connection while another request holds ACCESS SHARE on `users`.
            user_columns = {col["name"] for col in inspector.get_columns("users")}
            if "email" not in user_columns:
                conn.execute(text("ALTER TABLE users ADD COLUMN email TEXT"))
            if "show_email_to_team" not in user_columns:
                conn.execute(
                    text(
                        "ALTER TABLE users ADD COLUMN show_email_to_team BOOLEAN NOT NULL DEFAULT FALSE"
                    )
                )
            if "avatar_version" not in user_columns:
                conn.execute(text("ALTER TABLE users ADD COLUMN avatar_version TEXT"))

        if inspector.has_table("export_jobs"):
            export_job_columns = {col["name"] for col in inspector.get_columns("export_jobs")}
            if "export_format" not in export_job_columns:
                conn.execute(
                    text(
                        "ALTER TABLE export_jobs ADD COLUMN export_format TEXT NOT NULL DEFAULT 'lerobot_v3'"
                    )
                )
            if "hdf5_compression" not in export_job_columns:
                conn.execute(text("ALTER TABLE export_jobs ADD COLUMN hdf5_compression TEXT"))
            if "jpeg_quality" not in export_job_columns:
                conn.execute(text("ALTER TABLE export_jobs ADD COLUMN jpeg_quality INTEGER"))
