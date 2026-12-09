"""PostgreSQL connection management, SQLAlchemy ORM models, and dynamic path resolution."""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from sqlalchemy import (
    Boolean,
    DateTime,
    Double,
    Engine,
    ForeignKey,
    Index,
    Integer,
    Text,
    UniqueConstraint,
    create_engine,
    false,
    true,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PG_UUID
from sqlalchemy.orm import (
    DeclarativeBase,
    Mapped,
    Session,
    mapped_column,
    relationship,
    sessionmaker,
)

DEFAULT_DATASETS_REL_PATH = Path("data") / "datasets"

_engine: Engine | None = None
_engine_url: str | None = None
_session_factory: sessionmaker[Session] | None = None


def get_project_root() -> Path:
    """Resolve the repository root dynamically from this module's file location.

    Anchoring paths to ``Path(__file__)`` rather than the current working directory
    or hardcoded OS paths ensures TickLab works identically regardless of where
    the repo is cloned or which directory the process is launched from.
    """
    return Path(__file__).resolve().parents[3]


def load_env() -> None:
    """Load environment variables from ``<repo>/.env`` without overriding shell variables."""
    load_dotenv(get_project_root() / ".env", override=False)


# Load .env eagerly at import time while letting shell environment variables take precedence.
load_env()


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


def resolve_dataset_root(stored_root_path: str, datasets_dir: Path | None = None) -> Path:
    """Resolve a stored dataset path relative to the active runtime datasets directory.

    The database stores dataset locations relative to ``datasets_dir`` so entries remain
    portable if the repository is moved. Legacy absolute entries fall back to resolving
    by dataset folder name inside ``datasets_dir`` when the old path is gone.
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


def get_database_url() -> str:
    """Read and validate the PostgreSQL connection URL from ``DATABASE_URL``."""
    load_env()
    url = os.getenv("DATABASE_URL", "").strip()
    if not url:
        raise RuntimeError(
            "DATABASE_URL is not set. Configure it in '<repo>/.env' or the shell environment "
            "using the format: postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>"
        )
    if url.startswith(("postgresql://", "postgres://")):
        raise RuntimeError(
            "DATABASE_URL must use the 'postgresql+psycopg://' dialect prefix so SQLAlchemy "
            "uses psycopg (v3) instead of psycopg2."
        )
    if not url.startswith("postgresql+psycopg://"):
        raise RuntimeError(
            "Unsupported DATABASE_URL scheme. Only PostgreSQL with psycopg (v3) "
            "('postgresql+psycopg://...') is supported."
        )
    return url


class Base(DeclarativeBase):
    """SQLAlchemy declarative base for TickLab PostgreSQL tables."""


class Dataset(Base):
    """Indexed LeRobot v3.0+ dataset metadata."""

    __tablename__ = "datasets"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    root_path: Mapped[str] = mapped_column(Text, nullable=False)
    codebase_version: Mapped[str] = mapped_column(Text, nullable=False)
    robot_type: Mapped[str | None] = mapped_column(Text, nullable=True)
    fps: Mapped[int] = mapped_column(Integer, nullable=False)
    total_episodes: Mapped[int] = mapped_column(Integer, nullable=False)
    total_frames: Mapped[int] = mapped_column(Integer, nullable=False)
    total_tasks: Mapped[int] = mapped_column(Integer, nullable=False)
    chunks_size: Mapped[int] = mapped_column(Integer, nullable=False)
    data_path_template: Mapped[str] = mapped_column(Text, nullable=False)
    video_path_template: Mapped[str | None] = mapped_column(Text, nullable=True)
    cameras_json: Mapped[str] = mapped_column(Text, nullable=False)
    state_info_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    action_info_json: Mapped[str | None] = mapped_column(Text, nullable=True)
    updated_at: Mapped[str] = mapped_column(Text, nullable=False)

    episodes: Mapped[list[Episode]] = relationship(
        "Episode",
        back_populates="dataset",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    curated_episodes: Mapped[list[CuratedEpisode]] = relationship(
        "CuratedEpisode",
        back_populates="dataset",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    edit_histories: Mapped[list[EditHistory]] = relationship(
        "EditHistory",
        back_populates="dataset",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )


class Episode(Base):
    """Indexed episode metadata, shard pointers, and soft-deletion state."""

    __tablename__ = "episodes"
    __table_args__ = (
        UniqueConstraint("dataset_id", "episode_index", name="uq_episodes_dataset_episode_index"),
        Index("idx_episodes_dataset_order", "dataset_id", "episode_index"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    dataset_id: Mapped[str] = mapped_column(
        Text,
        ForeignKey("datasets.id", ondelete="CASCADE"),
        nullable=False,
    )
    episode_index: Mapped[int] = mapped_column(Integer, nullable=False)
    length: Mapped[int] = mapped_column(Integer, nullable=False)
    duration_s: Mapped[float] = mapped_column(Double, nullable=False)
    tasks_json: Mapped[str] = mapped_column(Text, nullable=False)
    task_summary: Mapped[str] = mapped_column(Text, nullable=False)
    data_chunk_index: Mapped[int] = mapped_column(Integer, nullable=False)
    data_file_index: Mapped[int] = mapped_column(Integer, nullable=False)
    data_relative_path: Mapped[str] = mapped_column(Text, nullable=False)
    dataset_from_index: Mapped[int] = mapped_column(Integer, nullable=False)
    dataset_to_index: Mapped[int] = mapped_column(Integer, nullable=False)
    video_segments_json: Mapped[str] = mapped_column(Text, nullable=False)
    is_deleted: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )

    dataset: Mapped[Dataset] = relationship("Dataset", back_populates="episodes")


class CuratedEpisode(Base):
    """Layer-2 curated episode referencing ordered inclusive clips of source episodes.

    Why 2-layer separation: ``episodes`` stays an immutable mirror of on-disk Parquet/MP4
    shards during rescans, while ``curated_episodes`` stores non-destructive Trim, Split,
    Merge, Task, and Delete edits with 1:1 correspondence to the sidebar and exported ZIP.
    """

    __tablename__ = "curated_episodes"
    __table_args__ = (
        Index("idx_curated_episodes_dataset_order", "dataset_id", "display_order"),
    )

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    dataset_id: Mapped[str] = mapped_column(
        Text,
        ForeignKey("datasets.id", ondelete="CASCADE"),
        nullable=False,
    )
    display_order: Mapped[int] = mapped_column(Integer, nullable=False)
    task_text: Mapped[str] = mapped_column(Text, nullable=False)
    clips: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    is_deleted: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )

    dataset: Mapped[Dataset] = relationship("Dataset", back_populates="curated_episodes")


class EditHistory(Base):
    """Dataset-level snapshot stack enabling bounded Undo/Redo across curation edits."""

    __tablename__ = "edit_histories"
    __table_args__ = (
        UniqueConstraint("dataset_id", "step_index", name="uq_edit_histories_dataset_step"),
        Index("idx_edit_histories_dataset_current", "dataset_id", "is_current"),
    )

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    dataset_id: Mapped[str] = mapped_column(
        Text,
        ForeignKey("datasets.id", ondelete="CASCADE"),
        nullable=False,
    )
    step_index: Mapped[int] = mapped_column(Integer, nullable=False)
    action_label: Mapped[str] = mapped_column(Text, nullable=False)
    snapshot: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    is_current: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )

    dataset: Mapped[Dataset] = relationship("Dataset", back_populates="edit_histories")


class User(Base):
    """Registered TickLab user account (or system dev account) for session auth."""

    __tablename__ = "users"

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    username: Mapped[str] = mapped_column(Text, nullable=False)
    username_normalized: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    display_name: Mapped[str] = mapped_column(Text, nullable=False)
    password_hash: Mapped[str] = mapped_column(Text, nullable=False)
    role: Mapped[str] = mapped_column(
        Text,
        nullable=False,
        default="member",
        server_default="member",
    )
    is_active: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=True,
        server_default=true(),
    )
    is_dev_account: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    sessions: Mapped[list[UserSession]] = relationship(
        "UserSession",
        back_populates="user",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )


class UserSession(Base):
    """Opaque server-side session tracked by SHA-256 token hash."""

    __tablename__ = "user_sessions"
    __table_args__ = (
        Index("idx_user_sessions_user_id", "user_id"),
        Index("idx_user_sessions_expires_at", "expires_at"),
    )

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
    )
    token_hash: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    auth_mode: Mapped[str] = mapped_column(
        Text,
        nullable=False,
        default="password",
        server_default="password",
    )
    ip_address: Mapped[str | None] = mapped_column(Text, nullable=True)
    user_agent: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )
    last_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    user: Mapped[User] = relationship("User", back_populates="sessions")


def get_engine(database_url: str | None = None) -> Engine:
    """Return a lazily initialized SQLAlchemy Engine for PostgreSQL."""
    global _engine, _engine_url, _session_factory

    target_url = database_url or get_database_url()
    if _engine is None or _engine_url != target_url:
        if _engine is not None:
            _engine.dispose()
        _engine = create_engine(
            target_url,
            pool_pre_ping=True,
            connect_args={"connect_timeout": 5},
        )
        _engine_url = target_url
        _session_factory = sessionmaker(
            bind=_engine,
            autoflush=False,
            autocommit=False,
            expire_on_commit=False,
        )
    return _engine


def get_session_factory(database_url: str | None = None) -> sessionmaker[Session]:
    """Return the bound SQLAlchemy ``sessionmaker`` factory."""
    get_engine(database_url)
    assert _session_factory is not None
    return _session_factory


def dispose_engine() -> None:
    """Dispose the cached SQLAlchemy Engine and reset session factory state."""
    global _engine, _engine_url, _session_factory

    if _engine is not None:
        _engine.dispose()
    _engine = None
    _engine_url = None
    _session_factory = None


@contextmanager
def get_session(database_url: str | None = None) -> Iterator[Session]:
    """Provide a transactional SQLAlchemy Session context."""
    factory = get_session_factory(database_url)
    session = factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


@contextmanager
def session_scope(session: Session | None = None) -> Iterator[Session]:
    """Reuse an injected SQLAlchemy Session or open a short-lived transactional session."""
    if session is not None:
        yield session
        return
    with get_session() as db:
        yield db


def get_db() -> Iterator[Session]:
    """FastAPI dependency yielding a transactional database session."""
    with get_session() as session:
        yield session


def init_db(database_url: str | None = None) -> None:
    """Create all TickLab tables (including auth tables) in PostgreSQL if they do not exist."""
    Base.metadata.create_all(bind=get_engine(database_url))
