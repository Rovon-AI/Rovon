"""CLI launcher for the Rovon FastAPI server."""

from __future__ import annotations

import argparse
import os

import uvicorn

from .database import load_env

DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8000


def _default_port() -> int:
    raw = os.getenv("ROVON_PORT", "").strip()
    if not raw:
        return DEFAULT_PORT
    try:
        port = int(raw)
    except ValueError:
        return DEFAULT_PORT
    return port if 1 <= port <= 65535 else DEFAULT_PORT


def main(argv: list[str] | None = None) -> None:
    """Run the Rovon server using Uvicorn."""
    load_env()
    parser = argparse.ArgumentParser(
        prog="rovon-server",
        description="Start the Rovon FastAPI backend and static frontend server.",
    )
    parser.add_argument(
        "--host",
        default=os.getenv("ROVON_HOST", "").strip() or DEFAULT_HOST,
        help=f"Bind host (default: ROVON_HOST or {DEFAULT_HOST})",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=_default_port(),
        help=f"Bind port (default: ROVON_PORT or {DEFAULT_PORT})",
    )
    parser.add_argument(
        "--reload",
        action="store_true",
        help="Enable auto-reload for backend development.",
    )
    args = parser.parse_args(argv)
    uvicorn.run("rovon_server.main:app", host=args.host, port=args.port, reload=args.reload)


if __name__ == "__main__":
    main()
