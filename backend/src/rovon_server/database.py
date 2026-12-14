"""PostgreSQL connection management, SQLAlchemy ORM models, and dynamic path resolution."""

from __future__ import annotations

import atexit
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
    LargeBinary,
    Text,
    UniqueConstraint,
    create_engine,
    false,
    inspect,
    text,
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

from .order_key import generate_initial_keys

DEFAULT_DATASETS_REL_PATH = Path("data") / "datasets"
DEFAULT_CACHE_REL_PATH = Path("data") / ".rovon_cache"
DEFAULT_FRONTEND_DIST_REL_PATH = Path("frontend") / "dist"
BUNDLED_FRONTEND_DIST_DIR = Path(__file__).resolve().parent / "_frontend_dist"

_engine: Engine | None = None
_engine_url: str | None = None
_session_factory: sessionmaker[Session] | None = None


def _is_repo_checkout(candidate: Path) -> bool:
    """Return True when ``candidate`` looks like a Rovon source repository checkout."""
    return (
        (candidate / "backend" / "pyproject.toml").is_file()
        and (candidate / "frontend" / "package.json").is_file()
    )


def get_project_root() -> Path:
    """Resolve the active workspace base directory (repo root in dev, CWD when installed).

    When running from a source checkout, anchoring paths to ``Path(__file__)`` ensures
    Rovon works regardless of the caller's working directory. When installed via PyPI
    into ``site-packages``, fall back to ``Path.cwd()`` so ``.env`` and ``data/`` live
    in the user's working directory instead of ``site-packages``.
    """
    repo_candidate = Path(__file__).resolve().parents[3]
    if _is_repo_checkout(repo_candidate):
        return repo_candidate
    return Path.cwd().resolve()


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
    return _resolve_configured_path("ROVON_DATASETS_DIR", DEFAULT_DATASETS_REL_PATH)


def get_cache_dir() -> Path:
    """Return the runtime cache root directory for generated thumbnail sprites."""
    return _resolve_configured_path("ROVON_CACHE_DIR", DEFAULT_CACHE_REL_PATH)


def get_frontend_dist_dir() -> Path:
    """Return the built frontend dist directory served by FastAPI.

    Precedence:
    1. Explicit ``ROVON_FRONTEND_DIST_DIR`` override
    2. Repo-local ``frontend/dist`` (when running from a source checkout and built)
    3. Package-bundled ``rovon_server/_frontend_dist`` (for PyPI / wheel installs)
    4. Default ``<project_root>/frontend/dist`` fallback
    """
    env_val = os.getenv("ROVON_FRONTEND_DIST_DIR")
    if env_val and env_val.strip():
        return _resolve_configured_path("ROVON_FRONTEND_DIST_DIR", DEFAULT_FRONTEND_DIST_REL_PATH)

    repo_dist = get_project_root() / DEFAULT_FRONTEND_DIST_REL_PATH
    if (repo_dist / "index.html").is_file():
        return repo_dist.resolve()

    if (BUNDLED_FRONTEND_DIST_DIR / "index.html").is_file():
        return BUNDLED_FRONTEND_DIST_DIR.resolve()

    return _resolve_configured_path("ROVON_FRONTEND_DIST_DIR", DEFAULT_FRONTEND_DIST_REL_PATH)


def resolve_dataset_root(stored_root_path: str, datasets_dir: Path | None = None) -> Path:
    """Resolve a stored dataset path relative to the active runtime datasets directory.

    The database stores dataset locations relative to ``datasets_dir`` so entries remain
    portable if the repository is moved. Legacy absolute entries fall back to resolving
    by dataset folder name inside ``datasets_dir`` when the old path is gone.

    Why lexical symlink check: datasets imported via ``mode="link"`` live as top-level
    symlinks under ``datasets_dir`` whose targets exist outside ``datasets_dir``. We verify
    the symlink entry itself stays inside ``datasets_dir`` before resolving its target.
    """
    base_dir = (datasets_dir or get_datasets_dir()).resolve()
    stored = Path(stored_root_path)
    if stored.is_absolute():
        if stored.exists():
            return stored.resolve()
        lexical = Path(os.path.normpath(base_dir / stored.name))
    else:
        lexical = Path(os.path.normpath(base_dir / stored))

    if not lexical.is_relative_to(base_dir):
        raise ValueError(f"Dataset path escapes datasets directory: {stored_root_path}")
    if lexical.is_symlink():
        # Ensure parent directory (e.g. data/datasets/<team_id>) itself is not an escaping symlink.
        if not lexical.parent.resolve().is_relative_to(base_dir):
            raise ValueError(f"Dataset parent path escapes datasets directory: {stored_root_path}")
        return lexical.resolve()

    candidate = lexical.resolve()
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


def get_psycopg_conninfo(database_url: str | None = None) -> str:
    """Return a plain ``postgresql://`` connection string for direct psycopg v3 connections."""
    url = database_url or get_database_url()
    if url.startswith("postgresql+psycopg://"):
        return "postgresql://" + url[len("postgresql+psycopg://") :]
    return url


class Base(DeclarativeBase):
    """SQLAlchemy declarative base for Rovon PostgreSQL tables."""


class Dataset(Base):
    """Indexed LeRobot v3.0+ dataset metadata."""

    __tablename__ = "datasets"
    __table_args__ = (
        Index("idx_datasets_team_id", "team_id"),
        UniqueConstraint("team_id", "name", name="uq_datasets_team_name"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    team_id: Mapped[uuid.UUID] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("teams.id", ondelete="RESTRICT"),
        nullable=False,
    )
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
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

    team: Mapped[Team] = relationship("Team", back_populates="datasets")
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
    edit_operations: Mapped[list[EditOperation]] = relationship(
        "EditOperation",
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
        UniqueConstraint("dataset_id", "sort_key", name="uq_curated_episodes_dataset_sort_key"),
        Index(
            "idx_curated_episodes_dataset_deleted_sort_key",
            "dataset_id",
            "is_deleted",
            "sort_key",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    dataset_id: Mapped[str] = mapped_column(
        Text,
        ForeignKey("datasets.id", ondelete="CASCADE"),
        nullable=False,
    )
    # Why COLLATE "C": ensures PostgreSQL B-tree ordering and ORDER BY match Python ASCII/base-62 order.
    sort_key: Mapped[str] = mapped_column(Text(collation="C"), nullable=False)
    version: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=1,
        server_default="1",
    )
    frame_count: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=0,
        server_default="0",
    )
    task_text: Mapped[str] = mapped_column(Text, nullable=False)
    clips: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    is_deleted: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )

    dataset: Mapped[Dataset] = relationship("Dataset", back_populates="curated_episodes")


class EditOperation(Base):
    """Per-actor O(1) differential operation log enabling isolated Undo/Redo."""

    __tablename__ = "edit_operations"
    __table_args__ = (
        UniqueConstraint("dataset_id", "actor_id", "actor_seq", name="uq_edit_operations_dataset_actor_seq"),
        Index(
            "idx_edit_operations_dataset_actor_status_seq",
            "dataset_id",
            "actor_id",
            "status",
            "actor_seq",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    dataset_id: Mapped[str] = mapped_column(
        Text,
        ForeignKey("datasets.id", ondelete="CASCADE"),
        nullable=False,
    )
    actor_id: Mapped[str] = mapped_column(Text, nullable=False, default="default")
    actor_seq: Mapped[int] = mapped_column(Integer, nullable=False)
    op_type: Mapped[str] = mapped_column(Text, nullable=False)
    action_label: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, default="applied")
    affected_episode_ids: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    before_rows: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    after_rows: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )

    dataset: Mapped[Dataset] = relationship("Dataset", back_populates="edit_operations")


class User(Base):
    """Registered Rovon user account (or system dev account) for session auth."""

    __tablename__ = "users"

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    username: Mapped[str] = mapped_column(Text, nullable=False)
    username_normalized: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    display_name: Mapped[str] = mapped_column(Text, nullable=False)
    email: Mapped[str | None] = mapped_column(Text, nullable=True)
    show_email_to_team: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    avatar_version: Mapped[str | None] = mapped_column(Text, nullable=True)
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
    team_memberships: Mapped[list[TeamMember]] = relationship(
        "TeamMember",
        back_populates="user",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    avatar: Mapped[UserAvatar | None] = relationship(
        "UserAvatar",
        back_populates="user",
        uselist=False,
        cascade="all, delete-orphan",
        passive_deletes=True,
    )


class UserAvatar(Base):
    """Sanitized 256x256 WebP avatar bytes stored per user in PostgreSQL."""

    __tablename__ = "user_avatars"

    user_id: Mapped[uuid.UUID] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        primary_key=True,
    )
    content_type: Mapped[str] = mapped_column(
        Text,
        nullable=False,
        default="image/webp",
        server_default="image/webp",
    )
    image_bytes: Mapped[bytes] = mapped_column(LargeBinary, nullable=False)
    sha256_etag: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )

    user: Mapped[User] = relationship("User", back_populates="avatar")


class Team(Base):
    """Collaborative workspace or personal space owning datasets and member roles."""

    __tablename__ = "teams"
    __table_args__ = (
        Index("idx_teams_is_personal_created_by", "is_personal", "created_by"),
    )

    id: Mapped[uuid.UUID] = mapped_column(PG_UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    slug: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    is_personal: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    is_default: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    episode_auto_lock: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="SET NULL"),
        nullable=True,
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

    members: Mapped[list[TeamMember]] = relationship(
        "TeamMember",
        back_populates="team",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    datasets: Mapped[list[Dataset]] = relationship("Dataset", back_populates="team")


class TeamMember(Base):
    """User membership, role, and optional per-member granular permission overrides."""

    __tablename__ = "team_members"
    __table_args__ = (Index("idx_team_members_user_id", "user_id"),)

    team_id: Mapped[uuid.UUID] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("teams.id", ondelete="CASCADE"),
        primary_key=True,
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        primary_key=True,
    )
    role: Mapped[str] = mapped_column(
        Text,
        nullable=False,
        default="viewer",
        server_default="viewer",
    )
    permissions_json: Mapped[dict[str, bool] | None] = mapped_column(JSONB, nullable=True)
    joined_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )

    team: Mapped[Team] = relationship("Team", back_populates="members")
    user: Mapped[User] = relationship("User", back_populates="team_memberships")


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


class EpisodePresence(Base):
    """Per-tab active presence and optional lease-based exclusive lock on curated episodes."""

    __tablename__ = "episode_presence"
    __table_args__ = (
        Index("idx_episode_presence_dataset_expires", "dataset_id", "expires_at"),
        Index("idx_episode_presence_episode_lock", "episode_id", "has_lock", "expires_at"),
        Index("idx_episode_presence_user_id", "user_id"),
        Index(
            "uq_episode_presence_active_lock",
            "episode_id",
            unique=True,
            postgresql_where=text("has_lock IS TRUE AND episode_id IS NOT NULL"),
        ),
    )

    dataset_id: Mapped[str] = mapped_column(
        Text,
        ForeignKey("datasets.id", ondelete="CASCADE"),
        primary_key=True,
    )
    actor_id: Mapped[str] = mapped_column(Text, primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
    )
    episode_id: Mapped[uuid.UUID | None] = mapped_column(
        PG_UUID(as_uuid=True),
        ForeignKey("curated_episodes.id", ondelete="SET NULL"),
        nullable=True,
    )
    can_edit: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    mode: Mapped[str] = mapped_column(
        Text,
        nullable=False,
        default="viewing",
        server_default="viewing",
    )
    has_lock: Mapped[bool] = mapped_column(
        Boolean,
        nullable=False,
        default=False,
        server_default=false(),
    )
    acquired_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )
    last_heartbeat_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(UTC),
    )
    expires_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
    )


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


# Why atexit: SQLAlchemy's QueuePool retains idle psycopg connections until disposed;
# registering the idempotent cleanup avoids ResourceWarning when scripts or tests exit
# without running FastAPI's lifespan shutdown.
atexit.register(dispose_engine)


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


def _ensure_team_schema_migrations(conn: Any, inspector: Any) -> None:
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


def _ensure_schema_migrations(engine: Engine) -> None:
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

        _ensure_team_schema_migrations(conn, inspector)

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

        if inspector.has_table("episode_presence"):
            ep_presence_indexes = {
                idx["name"] for idx in inspector.get_indexes("episode_presence")
            }
            if "uq_episode_presence_active_lock" not in ep_presence_indexes:
                conn.execute(
                    text(
                        "CREATE UNIQUE INDEX IF NOT EXISTS uq_episode_presence_active_lock "
                        "ON episode_presence (episode_id) "
                        "WHERE has_lock IS TRUE AND episode_id IS NOT NULL"
                    )
                )


def init_db(database_url: str | None = None) -> None:
    """Create all Rovon tables (including auth and team tables) in PostgreSQL and run idempotent migrations."""
    engine = get_engine(database_url)
    # Run team/dataset pre-migration first if legacy datasets exists without team_id;
    # create_all only creates missing tables and does not add columns to existing ones.
    Base.metadata.create_all(bind=engine)
    _ensure_schema_migrations(engine)
