# Stage 1: Build the React SPA frontend
FROM node:22-slim AS frontend-builder

WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY frontend/ ./
RUN npm run build

# Stage 2: Python backend runtime + built static frontend
FROM python:3.12-slim AS runtime

# Pin uv version to match local development lockfile environment for reproducible builds
COPY --from=ghcr.io/astral-sh/uv:0.13.10 /uv /uvx /bin/

WORKDIR /app

# Create non-root runtime user (default UID/GID 1000; overridable via compose.yaml `user:`)
RUN groupadd --gid 1000 rovon \
    && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin rovon

# 1. Install third-party dependencies first so source edits reuse this cached layer
ARG ROVON_S3_EXTRA=1
COPY backend/pyproject.toml backend/uv.lock backend/README.md ./backend/
RUN if [ "$ROVON_S3_EXTRA" = "1" ]; then \
        uv sync --project backend --frozen --no-dev --no-install-project --no-cache --extra s3; \
    else \
        uv sync --project backend --frozen --no-dev --no-install-project --no-cache; \
    fi

# 2. Install the Rovon package itself without re-resolving or downloading dependencies
COPY backend/src ./backend/src
RUN if [ "$ROVON_S3_EXTRA" = "1" ]; then \
        uv sync --project backend --frozen --no-dev --no-cache --extra s3; \
    else \
        uv sync --project backend --frozen --no-dev --no-cache; \
    fi

# Copy built frontend SPA
COPY --from=frontend-builder /frontend/dist ./frontend/dist

# Ensure runtime data and cache directories exist and are writable by the non-root user.
# Chown only /app/data to avoid duplicating the venv/dist layers in the image.
RUN mkdir -p /app/data/datasets /app/data/.rovon_cache \
    && chown -R rovon:rovon /app/data

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    ROVON_HOST=0.0.0.0 \
    ROVON_PORT=8000 \
    ROVON_FRONTEND_DIST_DIR=/app/frontend/dist \
    ROVON_DATASETS_DIR=/app/data/datasets \
    ROVON_CACHE_DIR=/app/data/.rovon_cache

USER rovon

EXPOSE 8000

CMD ["/app/backend/.venv/bin/rovon"]
