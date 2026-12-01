"""SQLite connection management, dynamic path resolution, and schema setup."""

from __future__ import annotations

import os
import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

DEFAULT_DATASETS_REL_PATH = Path("data") / "datasets"
DEFAULT_DB_REL_PATH = Path("data") / "ticklab.db"


def get_project_root() -> Path:
    """Resolve the repository root dynamically from this module's file location.

    Anchoring paths to ``Path(__file__)`` rather than the current working directory
    or hardcoded OS paths ensures TickLab works identically regardless of where
    the repo is cloned or which directory the process is launched from.
    """
    return Path(__file__).resolve().parents[3]


def _resolve_configured_path(env_var: str, default_relative: Path) -> Path:
    """Resolve an optional env var path (relative paths anchor to project root)."""
    project_root = get_project_root()
    env_val = os.getenv(env_var)
    if not env_val or not env_val.strip():
        return (project_root / default_relative).resolve()
    configured = Path(env_val.strip()).expanduser()
    if configured.is_absolute():
        return configured.resolve()
    return (project_root / configured).resolve()


def get_datasets_dir() -> Path:
    """Return the runtime datasets root directory."""
    return _resolve_configured_path("TICKLAB_DATASETS_DIR", DEFAULT_DATASETS_REL_PATH)


def get_db_path() -> Path:
    """Return the runtime SQLite database file path."""
    return _resolve_configured_path("TICKLAB_DB_PATH", DEFAULT_DB_REL_PATH)


def resolve_dataset_root(stored_root_path: str, datasets_dir: Path | None = None) -> Path:
    """Resolve a stored dataset path relative to the active runtime datasets directory.

    SQLite stores dataset locations relative to ``datasets_dir`` so the database file
    remains portable if the repository is moved. Legacy absolute entries fall back to
    resolving by dataset folder name inside ``datasets_dir`` when the old path is gone.
    """
    base_dir = (datasets_dir or get_datasets_dir()).resolve()
    stored = Path(stored_root_path)
    if stored.is_absolute():
        if stored.exists():
            return stored.resolve()
        candidate = (base_dir / stored.name).resolve()
    else:
        candidate = (base_dir / stored).resolve()

    if not candidate.is_relative_to(base_dir):
        raise ValueError(f"Dataset path escapes datasets directory: {stored_root_path}")
    return candidate


@contextmanager
def get_connection(db_path: Path | None = None) -> Iterator[sqlite3.Connection]:
    """Open a SQLite connection with row-factory access and foreign-key enforcement."""
    target_path = db_path or get_db_path()
    target_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(target_path), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: Path | None = None) -> None:
    """Create the Dataset and Episode tables if they do not already exist."""
    with get_connection(db_path) as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS datasets (
                id TEXT PRIMARY KEY,
                root_path TEXT NOT NULL,
                codebase_version TEXT NOT NULL,
                robot_type TEXT,
                fps INTEGER NOT NULL,
                total_episodes INTEGER NOT NULL,
                total_frames INTEGER NOT NULL,
                total_tasks INTEGER NOT NULL,
                chunks_size INTEGER NOT NULL,
                data_path_template TEXT NOT NULL,
                video_path_template TEXT,
                cameras_json TEXT NOT NULL,
                state_info_json TEXT,
                action_info_json TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS episodes (
                id TEXT PRIMARY KEY,
                dataset_id TEXT NOT NULL,
                episode_index INTEGER NOT NULL,
                length INTEGER NOT NULL,
                duration_s REAL NOT NULL,
                tasks_json TEXT NOT NULL,
                task_summary TEXT NOT NULL,
                data_chunk_index INTEGER NOT NULL,
                data_file_index INTEGER NOT NULL,
                data_relative_path TEXT NOT NULL,
                dataset_from_index INTEGER NOT NULL,
                dataset_to_index INTEGER NOT NULL,
                video_segments_json TEXT NOT NULL,
                is_deleted INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (dataset_id) REFERENCES datasets (id) ON DELETE CASCADE,
                UNIQUE (dataset_id, episode_index)
            );

            CREATE INDEX IF NOT EXISTS idx_episodes_dataset_order
                ON episodes (dataset_id, episode_index);
            """
        )
        # Non-destructive migration for existing SQLite files created before logical delete.
        columns = {str(r["name"]) for r in conn.execute("PRAGMA table_info(episodes)").fetchall()}
        if "is_deleted" not in columns:
            conn.execute("ALTER TABLE episodes ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0;")
