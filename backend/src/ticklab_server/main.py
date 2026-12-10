"""FastAPI application entrypoint for TickLab."""

from __future__ import annotations

import logging
import os
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware

from .auth_router import auth_router
from .database import dispose_engine, init_db, load_env
from .export_jobs import export_job_manager
from .realtime import dataset_event_hub
from .routers import router
from .scanner import scan_datasets
from .team_router import team_router

load_env()

logger = logging.getLogger(__name__)

DEFAULT_CORS_ORIGINS = [
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]


def _get_cors_origins() -> list[str]:
    """Read allowed CORS origins from ``TICKLAB_CORS_ORIGINS`` or use local dev defaults."""
    raw = os.getenv("TICKLAB_CORS_ORIGINS", "")
    if not raw.strip():
        return DEFAULT_CORS_ORIGINS
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Initialize PostgreSQL schema and scan local LeRobot datasets on server startup."""
    init_db()
    result = scan_datasets()
    logger.info(
        "Startup scan completed: %d datasets, %d episodes",
        result.datasets_scanned,
        result.episodes_indexed,
    )
    dataset_event_hub.start()
    try:
        yield
    finally:
        dataset_event_hub.stop()
        export_job_manager.shutdown()
        dispose_engine()


app = FastAPI(
    title="TickLab API",
    description="PaisyaluAI TickLab MVP API for LeRobot v3.0+ dataset inspection",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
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
        "X-TickLab-Sprite-Cols",
        "X-TickLab-Sprite-Rows",
        "X-TickLab-Sprite-Tile-Width",
        "X-TickLab-Sprite-Tile-Height",
        "X-TickLab-Telemetry-Slots",
        "X-TickLab-Telemetry-Samples",
        "X-TickLab-Telemetry-State-Dim",
        "X-TickLab-Telemetry-Action-Dim",
    ],
)

app.include_router(auth_router)
app.include_router(team_router)
app.include_router(router)


@app.middleware("http")
async def add_security_headers(
    request: Request,
    call_next: Callable[[Request], Awaitable[Response]],
) -> Response:
    """Attach baseline defensive HTTP security headers to all API responses."""
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    if request.url.path.startswith("/api/auth/"):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.get("/health")
def health_check() -> dict[str, str]:
    """Lightweight liveness probe."""
    return {"status": "ok"}
