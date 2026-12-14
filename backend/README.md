# Rovon

**Rovon** is a unified dataset inspection and curation platform for heterogeneous robotics and physical AI, developed by **Rovon-AI** (`Rovon-AI/rovon`).

It provides fast indexing for local **LeRobot v3.0+** datasets, 60fps synchronized multi-camera video playback, interactive time-series telemetry visualization, non-destructive dataset curation on PostgreSQL, and frame-exact ZIP export.

## Installation

```bash
pip install rovon
# or with uv
uv tool install rovon
```

## Quick Start

1. Prepare a running **PostgreSQL** database and set `DATABASE_URL` in your working directory's `.env` (or shell environment):

   ```dotenv
   DATABASE_URL=postgresql+psycopg://<user>:<password>@localhost:5432/rovon
   ```

2. Start Rovon (serves both the Web UI and `/api/*` on `http://localhost:8000`):

   ```bash
   rovon
   ```

For full documentation, Docker/PostgreSQL setup, environment variables, and team RBAC configuration, see the [GitHub Repository](https://github.com/rovon-ai/rovon).

## License

Apache License, Version 2.0
