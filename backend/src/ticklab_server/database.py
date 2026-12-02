"""PostgreSQL connection management, SQLAlchemy ORM models, and dynamic path resolution."""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from dotenv import load_dotenv
from sqlalchemy import (
    Boolean,
    Double,
    Engine,
    ForeignKey,
    Index,
    Integer,
    Text,
    UniqueConstraint,
    create_engine,
    false,
)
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


def get_engine(database_url: str | None = None) -> Engine:
    """Return a lazily initialized SQLAlchemy Engine for PostgreSQL."""
    global _engine, _engine_url, _session_factory

    target_url = database_url or get_database_url()
    if _engine is None or _engine_url != target_url:
        if _engine is not None:
            _engine.dispose()
        _engine = create_engine(target_url, pool_pre_ping=True)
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


def get_db() -> Iterator[Session]:
    """FastAPI dependency yielding a transactional database session."""
    with get_session() as session:
        yield session


def init_db(database_url: str | None = None) -> None:
    """Create the ``datasets`` and ``episodes`` tables in PostgreSQL if they do not exist."""
    Base.metadata.create_all(bind=get_engine(database_url))
