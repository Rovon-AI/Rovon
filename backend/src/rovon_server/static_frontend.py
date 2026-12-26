"""Static frontend asset serving and SPA fallback routes for FastAPI."""

from __future__ import annotations

from pathlib import Path, PurePosixPath
from urllib.parse import unquote

from fastapi import FastAPI, HTTPException, status
from fastapi.responses import FileResponse, PlainTextResponse, Response

from .database import get_frontend_dist_dir

RESERVED_EXACT_PATHS = frozenset({"/api", "/health", "/docs", "/redoc", "/openapi.json"})
RESERVED_PREFIXES = ("/api/", "/docs/", "/redoc/")
STRICT_STATIC_PREFIXES = ("assets/", "images/")

IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
STATIC_ASSET_CACHE_CONTROL = "public, max-age=3600"
INDEX_HTML_CACHE_CONTROL = "no-cache"
UNBUILT_CACHE_CONTROL = "no-store"

FRONTEND_UNBUILT_MESSAGE = (
    "Rovon frontend build not found. Run 'npm --prefix frontend run build' to build the UI."
)


def _is_reserved_path(req_path: str) -> bool:
    """Return True when the path belongs to API/health/OpenAPI routes and must never fall back to SPA HTML."""
    return req_path in RESERVED_EXACT_PATHS or req_path.startswith(RESERVED_PREFIXES)


def _has_unsafe_path_segment(rel_path: str) -> bool:
    """Reject NUL bytes, backslashes, or dot-dot traversal segments before filesystem resolution."""
    for candidate in (rel_path, unquote(rel_path)):
        if "\x00" in candidate or "\\" in candidate:
            return True
        if ".." in PurePosixPath(candidate).parts:
            return True
    return False


def _resolve_static_file(dist_dir: Path, rel_path: str) -> Path | None:
    """Resolve ``rel_path`` inside ``dist_dir`` safely, returning None for directories or escapes."""
    if not rel_path or _has_unsafe_path_segment(rel_path):
        return None
    candidate = (dist_dir / rel_path).resolve()
    if not candidate.is_relative_to(dist_dir):
        return None
    if candidate.is_file():
        return candidate
    return None


def _select_cache_control(rel_path: str) -> str:
    if rel_path.startswith("assets/"):
        return IMMUTABLE_CACHE_CONTROL
    if rel_path == "index.html":
        return INDEX_HTML_CACHE_CONTROL
    return STATIC_ASSET_CACHE_CONTROL


def register_frontend_routes(app: FastAPI) -> None:
    """Register GET/HEAD static asset and SPA fallback routes at lowest precedence."""

    @app.api_route("/{full_path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    def serve_frontend(full_path: str) -> Response:
        req_path = "/" + full_path.lstrip("/")
        if _is_reserved_path(req_path):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found.")

        dist_dir = get_frontend_dist_dir().resolve()
        index_file = (dist_dir / "index.html").resolve()
        if not index_file.is_relative_to(dist_dir) or not index_file.is_file():
            return PlainTextResponse(
                FRONTEND_UNBUILT_MESSAGE,
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                headers={"Cache-Control": UNBUILT_CACHE_CONTROL},
            )

        rel_path = full_path.lstrip("/")
        if rel_path:
            if _has_unsafe_path_segment(rel_path):
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found.")

            # Why check is_relative_to explicitly even for missing paths: a symlink inside dist_dir
            # pointing outside must never leak existence or fall through improperly.
            unresolved = dist_dir / rel_path
            resolved = unresolved.resolve()
            if not resolved.is_relative_to(dist_dir):
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found.")

            static_file = _resolve_static_file(dist_dir, rel_path)
            if static_file is not None:
                return FileResponse(
                    static_file,
                    headers={"Cache-Control": _select_cache_control(rel_path)},
                )

            # Why prefix-based rather than extension-based 404: legacy dataset IDs may contain dots
            # (e.g. /datasets/so101.v1) and must still resolve via the SPA client router.
            if rel_path.startswith(STRICT_STATIC_PREFIXES):
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Asset not found.")

        is_invite_page = req_path == "/invites" or req_path.startswith("/invites/")
        index_headers = (
            {
                "Cache-Control": UNBUILT_CACHE_CONTROL,
                "Pragma": "no-cache",
                "Referrer-Policy": "no-referrer",
            }
            if is_invite_page
            else {"Cache-Control": INDEX_HTML_CACHE_CONTROL}
        )
        return FileResponse(
            index_file,
            media_type="text/html; charset=utf-8",
            headers=index_headers,
        )
