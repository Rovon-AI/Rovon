"""FastAPI application entrypoint for Rovon."""

from __future__ import annotations

import logging
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware

from . import __version__
from .auth_router import auth_router, user_router
from .database import dispose_engine, init_db, load_env
from .dataset_import_jobs import dataset_import_job_manager
from .export_jobs import export_job_manager
from .hdf5_router import hdf5_router
from .hdf5_upload_sessions import hdf5_upload_session_manager, mcap_upload_session_manager
from .hf_import_jobs import hf_import_job_manager
from .hf_router import hf_dataset_router, hf_user_router
from .invite_router import invite_router
from .mcap_router import mcap_router
from .presence_router import presence_router
from .realtime import dataset_event_hub
from .routers import router
from .scanner import scan_datasets
from .static_frontend import register_frontend_routes
from .storage_backend import get_storage_backend
from .storage_router import storage_router
from .team_invitations import sweep_expired_team_invitations
from .team_router import team_router

load_env()

logger = logging.getLogger(__name__)

DEFAULT_CORS_ORIGINS = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]


def _get_cors_origins() -> list[str]:
    """Read allowed CORS origins from ``ROVON_CORS_ORIGINS`` or use local dev defaults."""
    raw = os.getenv("ROVON_CORS_ORIGINS", "")
    if not raw.strip():
        return DEFAULT_CORS_ORIGINS
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


def _is_docs_enabled() -> bool:
    """Return True unless ``ROVON_ENABLE_DOCS`` is explicitly set to a falsy value."""
    raw = os.getenv("ROVON_ENABLE_DOCS")
    if raw is None or not raw.strip():
        return True
    normalized = raw.strip().lower()
    if normalized in ("0", "false", "no", "off"):
        return False
    return True


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Initialize PostgreSQL schema and scan local LeRobot datasets on server startup."""
    init_db()
    backend = get_storage_backend()
    if backend.supports_local_scan:
        result = scan_datasets()
        logger.info(
            "Startup scan completed: %d datasets, %d episodes",
            result.datasets_scanned,
            result.episodes_indexed,
        )
    else:
        logger.info(
            "Skipping startup local scan because storage backend '%s' uses DB as source of truth.",
            backend.backend_name,
        )
    try:
        stale_exp, cleaned_exp = export_job_manager.sweep_stale_and_expired_jobs()
        stale_hf = hf_import_job_manager.sweep_stale_jobs()
        stale_imp = dataset_import_job_manager.sweep_stale_jobs()
        swept_invites = sweep_expired_team_invitations()
        if stale_exp or cleaned_exp or stale_hf or stale_imp or swept_invites:
            logger.info(
                "Startup job sweep: %d stale export jobs, %d expired export artifacts, %d stale HF import jobs, %d stale HDF5 import jobs, %d old team invites removed",
                stale_exp,
                cleaned_exp,
                stale_hf,
                stale_imp,
                swept_invites,
            )
    except Exception:
        logger.warning("Startup job sweep failed", exc_info=True)
    dataset_event_hub.start()
    try:
        yield
    finally:
        dataset_event_hub.stop()
        hdf5_upload_session_manager.shutdown()
        mcap_upload_session_manager.shutdown()
        dataset_import_job_manager.shutdown()
        hf_import_job_manager.shutdown()
        export_job_manager.shutdown()
        dispose_engine()


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    docs_enabled = _is_docs_enabled()
    application = FastAPI(
        title="Rovon API",
        description="Rovon-AI Rovon API for LeRobot v3.0+ dataset inspection",
        version=__version__,
        lifespan=lifespan,
        docs_url="/docs" if docs_enabled else None,
        redoc_url="/redoc" if docs_enabled else None,
        openapi_url="/openapi.json" if docs_enabled else None,
    )

    application.add_middleware(
        CORSMiddleware,
        allow_origins=_get_cors_origins(),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=[
            "Accept-Ranges",
            "Content-Range",
            "Content-Length",
            "ETag",
            "X-Rovon-Sprite-Cols",
            "X-Rovon-Sprite-Rows",
            "X-Rovon-Sprite-Tile-Width",
            "X-Rovon-Sprite-Tile-Height",
            "X-Rovon-Telemetry-Slots",
            "X-Rovon-Telemetry-Samples",
            "X-Rovon-Telemetry-State-Dim",
            "X-Rovon-Telemetry-Action-Dim",
        ],
    )

    application.include_router(auth_router)
    application.include_router(user_router)
    application.include_router(hf_user_router)
    application.include_router(invite_router)
    application.include_router(team_router)
    application.include_router(storage_router)
    application.include_router(presence_router)
    application.include_router(hf_dataset_router)
    application.include_router(hdf5_router)
    application.include_router(mcap_router)
    application.include_router(router)

    @application.middleware("http")
    async def add_security_headers(
        request: Request,
        call_next: Callable[[Request], Awaitable[Response]],
    ) -> Response:
        """Attach baseline defensive HTTP security headers to all responses."""
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        req_path = request.url.path
        is_sensitive_invite_route = (
            req_path == "/invites"
            or req_path.startswith("/invites/")
            or req_path == "/api/invites"
            or req_path.startswith("/api/invites/")
            or (
                req_path.startswith("/api/teams/")
                and "/invites/" in req_path
                and req_path.endswith("/link")
            )
        )
        if is_sensitive_invite_route:
            response.headers["Referrer-Policy"] = "no-referrer"
            response.headers["Cache-Control"] = "no-store"
            response.headers["Pragma"] = "no-cache"
        else:
            response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
            if req_path.startswith("/api/auth/"):
                response.headers.setdefault("Cache-Control", "no-store")
        return response

    @application.get("/health")
    def health_check() -> dict[str, str]:
        """Lightweight liveness probe."""
        return {"status": "ok"}

    register_frontend_routes(application)
    return application


app = create_app()
