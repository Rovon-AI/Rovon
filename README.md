<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/images/rovon-logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/images/rovon-logo.png" />
    <img src="./docs/images/rovon-logo.png" alt="Rovon" width="560" />
  </picture>
</p>

# Rovon

English | [日本語](./README.ja.md)

[![PyPI](https://img.shields.io/pypi/v/rovon?include_prereleases)](https://pypi.org/project/rovon/)
[![GitHub Release](https://img.shields.io/github/v/release/Rovon-AI/rovon?include_prereleases)](https://github.com/Rovon-AI/rovon/releases)
[![CI](https://github.com/Rovon-AI/rovon/actions/workflows/ci.yml/badge.svg)](https://github.com/Rovon-AI/rovon/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
![LeRobot v3.0+](https://img.shields.io/badge/LeRobot-v3.0%2B-orange)
![Python 3.11–3.13](https://img.shields.io/badge/Python-3.11%E2%80%933.13-blue)
![Status: Beta](https://img.shields.io/badge/Status-Beta-yellow)
[![Discord](https://img.shields.io/badge/Discord-Join-5865F2?logo=discord&logoColor=white)](https://discord.gg/bNm4q7dyn)
[![X](https://img.shields.io/badge/X-@Rovon__ai-000000?logo=x&logoColor=white)](https://x.com/Rovon_ai)

> **Curate LeRobot datasets as a team** — split episodes across people, see who's working on what, and never silently overwrite each other. *(beta)*

Rovon (`Rovon-AI/rovon`) is currently in **beta** (see [GitHub Releases](https://github.com/Rovon-AI/rovon/releases) and [PyPI](https://pypi.org/project/rovon/) for the latest version). It reads and writes **LeRobot v3.0+** Parquet, MP4, and JSON files directly without depending on `lerobot` or `torch`, keeping original dataset files untouched while storing edits non-destructively. When curation is done, export a frame-exact LeRobot v3.0+ ZIP archive ready for training.

<p align="center">
  <img src="./docs/images/rovon-screenshot.png" alt="Rovon collaborative dataset curation interface showing two users editing the same episode side by side" width="960" />
</p>

<details>
<summary>Watch animated demo (8.4 MB GIF — click to expand)</summary>

<p align="center">
  <img src="./docs/images/rovon-demo.gif" alt="Rovon collaborative dataset curation demo showing live sync, presence, and conflict detection" width="960" />
</p>

</details>

---

## Why Rovon

- **Parallel curation** — Split episodes across teammates and see who's working on what via live presence.
- **Collision-safe** — Independent edits auto-merge; conflicts open a modal so changes are never silently overwritten.
- **Frame-exact export** — Export non-destructive Trim / Split / Merge / Soft Delete edits as frame-exact LeRobot v3.0+ ZIP archives.

| Capability | Typical read-only dataset visualizer | Rovon |
| :--- | :--- | :--- |
| Multi-camera & telemetry inspection | Yes | Yes |
| Non-destructive Trim / Split / Merge / task edit | Usually read-only | Yes (original files stay untouched) |
| Frame-exact training-ready export | No | Yes (LeRobot v3.0+ ZIP) |
| Multi-user presence & live sync | No | Yes (SSE + optimistic locking) |
| Team workspaces & RBAC | No | Yes (`Personal` & shared teams) |

---

## Quick Start

### Option A: Docker Compose (Recommended)

> **Prerequisite**: [Docker](https://docs.docker.com/get-docker/) with Docker Compose v2 installed.

```bash
git clone https://github.com/Rovon-AI/rovon.git
cd rovon
docker compose up -d
```

Open **`http://localhost:8000`** in your browser to reach the login / registration screen (first build takes ~3–5 minutes; database tables and migrations are applied automatically on startup).

> **⚠️ Security**: `compose.yaml` ships with a local-only default database password (`POSTGRES_PASSWORD=rovon_dev_password`) — **always change it in shared or production environments.**

### Option B: Install from PyPI (`pip`)

> **Prerequisites**: Python 3.11–3.13 and a running **PostgreSQL** server (e.g., PostgreSQL 16).

```bash
pip install --pre rovon
export DATABASE_URL="postgresql+psycopg://rovon:your_password@localhost:5432/rovon"
rovon
```

Open **`http://localhost:8000`** in your browser. Database tables and migrations run automatically on startup. *(The `pip` package includes the pre-built web UI, so Node.js is not required.)*

### Preparing Your Dataset

- **Standard path (bring your own data)**: Place an existing **LeRobot v3.0+** dataset directory under `./data/datasets/` (in Docker Compose, `./data/datasets` is mounted to `/app/data/datasets`), or upload a **LeRobot v2.1 / v3.0+** `.zip` archive from the Web UI (video-based v2.1 datasets are losslessly auto-converted to v3.0 format on import without re-encoding).
- **Bidirectional ALOHA / ACT HDF5 compatibility**: Import `episode_*.hdf5` datasets via the **HDF5** tab (proxy-safe 32 MiB chunked multi-file upload with natural-sort episode ordering preview, local path import, or auto-detected HDF5 `.zip` upload). HDF5 datasets are converted asynchronously into canonical LeRobot v3.0 internally, and any curated dataset (whether originally imported from LeRobot or HDF5) can be exported back as **ALOHA / ACT HDF5** (JPEG-compressed default with `ZIP_STORED` or uncompressed `uint8`). See [Setup & Environment](./docs/setup-and-env.md) for the exact HDF5 schema, JPEG storage convention, and `ROVON_MAX_EXPORT_BYTES` / `ROVON_MAX_DIRECT_UPLOAD_BYTES` limits.
- **ROS 2 CDR MCAP import**: Import ROS 2 `.mcap` recordings (`1 .mcap = 1 episode`) via the **MCAP** tab (32 MiB chunked browser upload with pre-upload backend Summary inspection, unindexed post-upload inspection fallback, or local path import; zero native ROS 2 runtime required via `mcap` and `rosbags`). Supports standard color `Image` (`rgb8`, `bgr8`, `rgba8`, `bgra8`, `mono8`), `CompressedImage` (JPEG/PNG), and standard numeric vector topics with fixed-FPS `log_time` intersection + strict Zero-Order Hold (ZOH) resampling and `action_mode` (`topic` / `none` / `shift_state`). See [Setup & Environment](./docs/setup-and-env.md) for details.
- **No robot data handy? Try the demo datasets**: Download [`rovon_arm_demo.zip`](https://github.com/Rovon-AI/rovon/releases/download/v0.2.0-beta.1/rovon_arm_demo.zip) (1.8 MB, 5 episodes, 2 cameras) or [`rovon_mobile_demo.zip`](https://github.com/Rovon-AI/rovon/releases/download/v0.2.0-beta.1/rovon_mobile_demo.zip) (3.1 MB, 5 episodes, 3 cameras) from the GitHub Release, then import it via **Import Dataset → ZIP upload** in the Web UI. No `uv` or generator script needed — this works with the Docker Compose setup as-is. *(Original 2D animations synchronized to `observation.state` / `action`, for a first look at playback and collaborative editing. Rovon itself is built for your team's real LeRobot v3.0+ datasets.)*
- **Hugging Face Hub import & export**: Import **LeRobot v2.1 / v3.0+** datasets directly from Hugging Face Hub (with optional revision; v2.1 is auto-converted to v3.0 on import) and push curated datasets back to HF Hub in v3.0 format (Public/Private, direct push with `codebase_version` tagging, or Pull Request creation). Configure a personal HF access token under **Settings → Integrations** (encrypted at rest) or set `HF_TOKEN`.
- **Optional demo dataset generator (`uv` only)**: If you have `uv` installed on the host, you can also run `uv run --project backend python scripts/generate_dummy_dataset.py` to generate the same two demo datasets (`rovon_arm_demo/` and `rovon_mobile_demo/`) under `./data/datasets/`.

<details>
<summary>Docker options: stopping, port conflicts, external drives, and non-root UID/GID (click to expand)</summary>

- **Stop / reset**: Run `docker compose down` to stop containers (database data persists in the `rovon_pgdata` named volume). Run `docker compose down -v` only when you want to wipe the database volume as well.
- **Change the default password**: Copy `.env.example` to `.env` and set a strong `POSTGRES_PASSWORD` before running `docker compose up -d`.
- **Port conflicts**: If you see `Bind for 0.0.0.0:8000 failed: port is already allocated`, override `ROVON_PORT` via environment variable or `.env`:
  ```bash
  ROVON_PORT=8080 docker compose up -d
  # Or add ROVON_PORT=8080 to .env and run docker compose up -d
  ```
  Then open `http://localhost:8080` in your browser.
- **Customizing dataset & cache directories (external drives / separate disks)**: By default, `./data/datasets` and `./data/.rovon_cache` are bind-mounted into the container. To keep large datasets on an external HDD/SSD and place the sprite/telemetry cache on a faster local SSD, set in `.env`:
  ```dotenv
  ROVON_DATASETS_HOST_DIR=/mnt/external-ssd/rovon/datasets
  ROVON_CACHE_HOST_DIR=./data/.rovon_cache
  ```
  - **Pre-create custom directories**: If a host path does not exist yet, Docker may create it owned by `root`. Run `mkdir -p` before running `docker compose up -d`.
  - **Symlink limitation**: Symlinks pointing outside the mounted host directory cannot be resolved inside the container; mount the target directory directly via `ROVON_DATASETS_HOST_DIR`.
- **Non-root execution (Linux UID / GID alignment)**: The `app` container runs as a non-root user (`UID=1000` / `GID=1000` by default). On Linux, if your host user differs, check `id -u` / `id -g` and set them in `.env`:
  ```dotenv
  ROVON_UID=1001
  ROVON_GID=1001
  ```
  Re-run `docker compose up -d` to apply (if existing directories already contain root-owned files, fix ownership with `sudo chown -R $(id -u):$(id -g) ./data/datasets ./data/.rovon_cache`).

</details>

---

## First Steps (After Launch)

1. **Register and sign in**: Open `http://localhost:8000` and create an account.
   - *Username*: at least 3 characters (some reserved names such as `admin` or `root` are rejected).
   - *Password*: 5–20 ASCII alphanumeric characters (`[A-Za-z0-9]{5,20}`).
   - *First account permissions*: There is no automatic global superuser. To assign an owner to the built-in shared `Default` team, set `ROVON_INITIAL_OWNER_USERNAME=<username>` in `.env`.
2. **Choose or create a team**: Use your `Personal` workspace for solo curation, or open **Teams** to create a shared team and add collaborators by username (`editor` or `admin` can edit; `viewer` is read-only).
3. **Import a LeRobot v2.1 / v3.0+ dataset**: Click **Import Dataset** and choose either:
   - **Local path**: copies the local folder into Rovon's managed storage (v2.1 datasets are losslessly auto-converted to v3.0; `mode="link"` remains available via API for v3.0+ datasets only).
   - **ZIP upload**: upload a zipped LeRobot v2.1 / v3.0+ dataset directly from your browser.
   - **Hugging Face Hub**: import directly from an HF dataset repository (`owner/dataset` or full URL).
   - Original files are never modified; edits are stored separately in PostgreSQL.
4. **Inspect and curate**: Play back synchronized camera feeds, drag on `observation.state` / `action` waveforms to seek, Trim (`I` / `O`), Split (`S`), Merge episodes, edit task instructions, soft-delete, or Undo / Redo.
5. **Export**: Export your curated dataset as a re-indexed, training-ready LeRobot v3.0+ ZIP archive.

---

## Multi-User Collaborative Editing (LAN / Non-`localhost` Access)

Rovon listens on `0.0.0.0:8000` by default and serves both the web UI and API from a single port, so teammates on the same network can collaborate directly without opening `localhost` on the host machine.

### 1. Start the Host Server

1. Configure `.env` from `.env.example` and set a strong `POSTGRES_PASSWORD`. Keep `ROVON_DEV_AUTH_MODE=false` (the default) in shared environments.
2. Start Rovon on the host machine (`docker compose up -d`).
3. Allow inbound TCP traffic on port **`8000`** (or your custom `ROVON_PORT`) in the host firewall / security group (e.g., on Ubuntu with `ufw`: `sudo ufw allow 8000/tcp`).

### 2. Find the Host IP Address

- **Linux**: `hostname -I`
- **macOS**: `ipconfig getifaddr en0` (Wi-Fi) or check System Settings → Network
- **Windows**: `ipconfig` (check the IPv4 address)

### 3. Connect from Other Machines

- **Same LAN**: Open **`http://<host-ip>:8000`** (or `http://<host-ip>:<ROVON_PORT>`) in each collaborator's browser. Do **not** use `localhost` on client machines.
- **Different Networks / Internet**: Use a VPN (e.g., Tailscale / WireGuard) or place an HTTPS reverse proxy (e.g., Nginx / Caddy) in front of Rovon instead of exposing plain HTTP directly. With `ROVON_COOKIE_SECURE=auto` (default), session cookies automatically enable the `Secure` flag over HTTPS (`X-Forwarded-Proto: https`).
- *Note*: Because the built UI and `/api/*` share a single origin, you do **not** need to configure `ROVON_CORS_ORIGINS` or `VITE_API_URL`.

### 4. Set Up Accounts and Team Permissions

1. Have each collaborator register and sign in with their own account.
2. Create a shared team on the **Teams** page (or assign an owner to the built-in `Default` team via `ROVON_INITIAL_OWNER_USERNAME`).
3. Add teammates by **username** and grant an edit-capable role (`editor` or `admin`; `viewer` is read-only).
4. Import (or move) the dataset into that team. Collaborators can then open the same dataset simultaneously with live presence avatars, SSE updates, safe 3-way auto-merge for independent `task`/`clips` edits, and conflict resolution modals.

---

## Features

### Multimodal Inspection Studio
- **Smooth Synchronized Playback**: Play back multi-camera video (`0.5x`–`2x` speed, frame stepping) smoothly in the browser without UI stutter *(actual frame rate depends on video codec, resolution, and client hardware)*.
- **Flexible Camera Workspace**: Arrange cameras with horizontal/vertical splits, drag-and-drop reordering, resizable dividers, Focus (pin one camera large with others as draggable PiP), Solo view (`Esc`), and one-click `Reset layout`.
- **Telemetry & Large Episode Browsing**: Inspect `observation.state` / `action` waveforms with click-and-drag seeking, and navigate large episode lists quickly with a virtualized sidebar and arrow keys *(formal scale benchmarks are not yet published)*.

### Non-Destructive Timeline Curation & Export
- **Source Files Stay Untouched**: Curated edits are stored separately from the original dataset on disk, so re-scanning datasets preserves existing edits.
- **Timeline Editing**: Trim (`I` / `O`), Split (`S`), Merge multiple episodes, edit task instructions, soft-delete, and use up to 30 levels of per-tab Undo / Redo.
- **Frame-Exact LeRobot v3.0+ ZIP Export**: Export trimmed and merged episodes as a re-indexed, training-ready LeRobot v3.0+ ZIP archive without frame drift.

### Team Governance & Real-Time Collaboration
- **Team Workspaces & Granular Permissions**: Organize datasets under `Personal` and shared teams with role-based access control and per-member permission overrides.
- **Live Presence & Sync**: See which teammates are viewing or editing an episode, jump to their active episode in one click, and receive live updates while browsing.
- **Safe Concurrent Editing**: Independent edits (such as task text vs. clip trims) merge automatically; conflicting edits open a diff modal to adopt latest, overwrite, or skip.

---

## Keyboard Shortcuts

- `Space`: Play / Pause
- `←` / `→`: Step backward / forward 1 frame
- `↑` / `↓`: Switch to previous / next episode
- `I` / `O`: Trim start (In) / end (Out) at current frame
- `S`: Split episode at current frame
- `Delete` / `Backspace`: Soft-delete selected episode
- `Ctrl+Z` / `Cmd+Z`: Undo
- `Ctrl+Y` / `Cmd+Shift+Z`: Redo

---

## System Requirements & Supported Datasets

### Runtime Requirements

- **OS**: Linux (recommended for Docker servers), macOS, or Windows (via Docker Desktop / WSL2 or local Python + PostgreSQL).
- **Browser**: Recent Chromium-based browser (Chrome / Edge), Firefox, or Safari.
- **Memory & Disk**: Plan for sufficient RAM and free disk space for your dataset size, temporary export staging, and sprite/telemetry caches (`./data/.rovon_cache`). *(Formal minimum benchmarks are not yet published.)*

### Supported Dataset Format (LeRobot v3.0+)

Rovon validates imported datasets against the public **LeRobot v3.0+** layout:

- `meta/info.json` — must include `codebase_version` starting with `v3.`, a positive `fps`, and a non-empty `features` object.
- `meta/episodes/*/*.parquet` — episode metadata Parquet shards containing required episode columns.
- `data/...` Parquet shards and `videos/...` MP4 shards referenced by `meta/info.json`.

**Compatibility notes**:
- **Video codecs**: Use browser-playable MP4 encodings (e.g., H.264 / `avc1`) for smooth in-browser playback. Other codecs may fail to decode in some browsers even when server-side export works.
- **LeRobot v2.x**: LeRobot **v2.1** datasets are automatically converted losslessly to v3.0 during import (`copy`/ZIP/Hugging Face); v2.0 and older are not supported.
- **Hugging Face Hub**: Supported for LeRobot v3.0+ import and export (direct push or Pull Request).

---

## Beta Limitations & Roadmap

### Current Beta Limitations

- **Breaking changes possible**: Because Rovon is in beta, API endpoints, database schema, and cache layouts may change before `1.0`. Back up your database and datasets before upgrading.
- **Auto-merge scope**: Safe 3-way auto-merge applies **only** to independent edits to `task` and `clips` on the same episode. Soft-delete (`is_deleted`) and structural changes (Split / Merge) always return `409 Conflict` and prompt manual resolution.
- **No built-in hosted demo**: Self-host locally via Docker Compose or `pip`.

### Roadmap (Planned)

- Hosted sample demo environment
- Published performance benchmarks for large multi-camera datasets
- Additional dataset inspection & curation tooling

---

<details>
<summary>Troubleshooting & FAQ (click to expand)</summary>

- **Check service status and logs (Docker Compose)**:
  ```bash
  docker compose ps
  docker compose logs -f app db
  ```
- **Docker build fails or times out**: Ensure Docker Compose v2 is installed and sufficient disk space is available. Re-run `docker compose build --no-cache` if a cached layer is corrupted.
- **Database connection errors (`DATABASE_URL`)**: Verify PostgreSQL is running and reachable. Always use the `postgresql+psycopg://` scheme and URL-encode special characters in passwords (`%`, `@`, `:`, `/`, `?`, `#`, `&`, `+`).
- **Linux bind-mount permission errors**: Check `id -u` / `id -g`, set matching `ROVON_UID` / `ROVON_GID` in `.env`, and fix any existing root-owned directories with `sudo chown -R $(id -u):$(id -g) ./data/datasets ./data/.rovon_cache`.
- **Windows / macOS Docker Desktop notes**: Ensure the dataset directory is shared in Docker Desktop settings. Bind-mounting very large datasets across the host/VM boundary can be slower than using a native Linux host.
- **Registration fails**: Usernames must be at least 3 characters (reserved names such as `admin`, `root`, `dev`, `guest`, `system`, `anonymous` are rejected). Passwords must be **5–20 ASCII alphanumeric characters** (`[A-Za-z0-9]{5,20}`).
- **First account has no special admin role**: Rovon scopes permissions per team. If you want a specific user to own the shared `Default` team, set `ROVON_INITIAL_OWNER_USERNAME=<username>` in `.env` before starting the server.

</details>

<details>
<summary>Upgrade & Backup (click to expand)</summary>

> **Warning**: Rovon is in **beta**. APIs, database schema, and cache formats may change between releases — always take a backup before upgrading.

### Upgrade

- **Docker Compose**:
  ```bash
  git pull
  docker compose up -d --build
  ```
- **PyPI (`pip`)**:
  ```bash
  pip install --pre --upgrade rovon
  ```
  Restart `rovon` afterwards; idempotent database migrations run automatically on startup.

### Backup & Restore

- **Back up PostgreSQL** (Docker Compose `rovon_pgdata` volume):
  ```bash
  docker compose exec -T db pg_dump -U rovon rovon > rovon_backup.sql
  ```
  *(Replace `rovon` with your configured `POSTGRES_USER` / `POSTGRES_DB` if changed.)*
- **Back up datasets**: Copy your datasets directory (`./data/datasets` or your custom `ROVON_DATASETS_HOST_DIR`). `./data/.rovon_cache` holds regenerable caches and does not need to be backed up.
- **Restore PostgreSQL**:
  ```bash
  cat rovon_backup.sql | docker compose exec -T db psql -U rovon -d rovon
  ```

</details>

---

## Security & Vulnerability Reporting

Rovon ships with convenient local defaults that you should review before exposing an instance to a shared network or the internet:

- **Default database password**: Change `POSTGRES_PASSWORD=rovon_dev_password` in `.env` when using `compose.yaml`.
- **Self-registration**: Enabled by default (`ROVON_ALLOW_REGISTRATION=true`). Set `ROVON_ALLOW_REGISTRATION=false` once team accounts are created.
- **OpenAPI / Swagger UI**: Enabled by default (`ROVON_ENABLE_DOCS=true`). Set `ROVON_ENABLE_DOCS=false` on internet-facing deployments.
- **HTTPS / VPN**: Place Rovon behind a TLS-terminating reverse proxy (Nginx / Caddy) or VPN (Tailscale / WireGuard) rather than exposing plain HTTP.

Please report security vulnerabilities privately via GitHub Security Advisories — see **[SECURITY.md](./SECURITY.md)** for details.

---

## Support & Feedback

Feedback, bug reports, and feature ideas are welcome!

- **Bug reports & feature requests**: Open an issue on [GitHub Issues](https://github.com/Rovon-AI/rovon/issues). Including your Rovon version, installation method (Docker / `pip` / source), OS, and relevant `docker compose logs` helps us triage faster.
- **Community chat & updates**: Join [Discord](https://discord.gg/bNm4q7dyn) or follow [@Rovon_ai on X](https://x.com/Rovon_ai).

---

## Developer Setup (Local Development & Testing)

When developing or debugging Rovon, a **hybrid setup (PostgreSQL in Docker + Backend/Frontend locally)** is recommended for fast iteration without rebuilding containers. See [CONTRIBUTING.md](./CONTRIBUTING.md) for architecture guidelines and contribution details.

### Prerequisites

- **PostgreSQL** (via Docker or a local installation)
- **uv** (Python package & environment manager, Python 3.11–3.13; Backend pins `3.12` via `.python-version`)
- **Node.js** 22+ (`22.12+` recommended) & **npm**

Unless noted otherwise, run commands from the `Rovon/` repository root.

### 1. Start PostgreSQL and Configure `DATABASE_URL`

- **Hybrid setup (recommended: PostgreSQL in Docker only)**:
  ```bash
  docker run -d --name rovon-postgres \
    -e POSTGRES_USER=rovon \
    -e POSTGRES_PASSWORD=your_password \
    -e POSTGRES_DB=rovon \
    -p 5432:5432 \
    -v rovon_pgdata:/var/lib/postgresql/data \
    postgres:16
  ```
- **Or install PostgreSQL locally**:
  - Ubuntu / Debian: `sudo apt update && sudo apt install -y postgresql postgresql-contrib && sudo systemctl enable --now postgresql`
  - macOS (Homebrew): `brew install postgresql@16 && brew services start postgresql@16`
  - Windows: [Official PostgreSQL installer](https://www.postgresql.org/download/windows/) or `winget install PostgreSQL.PostgreSQL.16`
  - Then create the user and DB in `psql` (Ubuntu: `sudo -u postgres psql`; macOS/Windows: `psql postgres`):
    ```sql
    CREATE USER rovon WITH PASSWORD 'your_password';
    CREATE DATABASE rovon OWNER rovon;
    \q
    ```

Copy [`.env.example`](./.env.example) to `.env` and set `DATABASE_URL` (always use `postgresql+psycopg://` and URL-encode reserved characters such as `%`, `@`, `:`, `/`, `?`, `#`, `&`, `+`):

```bash
cp .env.example .env
```

```dotenv
DATABASE_URL=postgresql+psycopg://rovon:your_password@localhost:5432/rovon
```

### 2. Install Dependencies, Run Server, and HMR Mode

```bash
# Install backend dependencies
uv sync --project backend

# Install frontend dependencies & build SPA (for single-port :8000 serving)
cd frontend && npm install && npm run build && cd ..

# Start backend (serves /api/* and built SPA on :8000)
uv run --project backend rovon
```

While editing the frontend UI, keep the Backend running on `:8000` and start the Vite dev server (HMR on `:3000`) in a separate terminal:

```bash
cd frontend
npm run dev
```

### 3. Access URLs

| Interface / API | Local Machine | LAN / Shared Server | Notes |
| :--- | :--- | :--- | :--- |
| **Rovon Web UI** | `http://localhost:8000` | `http://<server-ip>:8000` | Main 3-pane UI served directly by FastAPI (only port `8000` needed) |
| **Backend API Docs (Swagger UI)** | `http://localhost:8000/docs` | `http://<server-ip>:8000/docs` | Full REST API reference (set `ROVON_ENABLE_DOCS=false` to disable) |
| **Backend Health Check** | `http://localhost:8000/health` | `http://<server-ip>:8000/health` | Returns `{"status": "ok"}` |
| **Frontend Dev Server (HMR only)** | `http://localhost:3000` | `http://<server-ip>:3000` | Optional hot-reload dev server via `npm run dev` |

### 4. Generate Demo Datasets (Optional)

Generate original Rovon 2D-animated demo dataset directories (`rovon_arm_demo/` and `rovon_mobile_demo/`, 5 episodes each, strictly synchronized with `observation.state` / `action` waveforms) under `./data/datasets/`:

```bash
uv run --project backend python scripts/generate_dummy_dataset.py
# Example: generate a single dataset to a custom folder (creates /tmp/rovon_arm_demo/)
# uv run --project backend python scripts/generate_dummy_dataset.py --dataset rovon_arm_demo --output-dir /tmp
```

### 5. Tests & Verification

```bash
cd backend && uv run ruff check src tests && uv run python -m unittest discover -s tests
cd frontend && npm run lint && npx tsc --noEmit && npm run test && npm run build
cd frontend && npm run test:e2e
bash scripts/run_fullstack_e2e.sh
```

<details>
<summary>Environment Variables (click to expand)</summary>

| Variable | Required / Default | Description |
| :--- | :--- | :--- |
| `DATABASE_URL` | **Required** | PostgreSQL connection URL (`postgresql+psycopg://<user>:<password>@<host>:<port>/<dbname>`) |
| `ROVON_HOST` | `0.0.0.0` | Bind host used by `rovon` CLI |
| `ROVON_PORT` | `8000` | Bind port used by `rovon` CLI |
| `ROVON_FRONTEND_DIST_DIR` | `<repo>/frontend/dist` | Built frontend directory served by FastAPI (relative paths resolve from repository root) |
| `ROVON_ENABLE_DOCS` | `true` | Enable Swagger UI (`/docs`), ReDoc (`/redoc`), and `/openapi.json` (set `false` to disable) |
| `ROVON_DATASETS_DIR` | `<repo>/data/datasets` | Root directory for datasets (relative paths resolve from repository root) |
| `ROVON_CACHE_DIR` | `<repo>/data/.rovon_cache` | Cache directory for lazy-generated camera sprite sheets and binary telemetry blocks |
| `ROVON_DATASETS_HOST_DIR` | `./data/datasets` | **Docker Compose**: Host directory bind-mounted to `/app/data/datasets` |
| `ROVON_CACHE_HOST_DIR` | `./data/.rovon_cache` | **Docker Compose**: Host directory bind-mounted to `/app/data/.rovon_cache` |
| `ROVON_UID` / `ROVON_GID` | `1000` / `1000` | **Docker Compose**: Non-root user UID / GID used to run the `app` container |
| `ROVON_BACKEND_URL` | `http://127.0.0.1:8000` | Backend URL targeted by the Vite dev server `/api` proxy (UI development HMR only) |
| `ROVON_CORS_ORIGINS` | `http://localhost:3000,http://127.0.0.1:3000` | Allowed CORS origins (used for Vite dev HMR or split-origin clients) |
| `VITE_API_URL` | `""` (same-origin `/api/*`) | Set only when connecting a split-origin frontend build directly to a separate backend origin |
| `ROVON_DEV_AUTH_MODE` | `false` | Enables local development-only one-click login (`POST /api/auth/dev-login`; returns `404` when disabled) |
| `ROVON_ALLOW_REGISTRATION` | `true` | Enables or disables self-service account creation on the login screen |
| `ROVON_SESSION_TTL_HOURS` | `168` | Password session lifetime in hours (`1`–`720`) |
| `ROVON_DEV_SESSION_TTL_HOURS` | `24` | Dev Mode session lifetime in hours (`1`–`168`) |
| `ROVON_SECRET_KEY` | Auto-generated `<data_dir>/.rovon_secret_key` | Master secret used with per-record random salt + HKDF-SHA256 + AES-256-GCM to encrypt per-user Hugging Face tokens (`user_id` AAD) and reusable team invite tokens (`team_id`/`invite_id` AAD) in PostgreSQL |
| `HF_TOKEN` | unset | Optional server-wide fallback Hugging Face access token for Hub import/export when a user has not configured a personal token in Settings > Integrations |
| `ROVON_COOKIE_SECURE` | `auto` | Sets cookie `Secure` flag (`auto` uses `true` on HTTPS / trusted `X-Forwarded-Proto: https`, `false` on plain HTTP) |
| `ROVON_TRUSTED_PROXIES` | `""` | Comma-separated reverse proxy IPs/CIDRs trusted for `X-Forwarded-{For,Proto,Host}` (ignored when unset) |
| `ROVON_LOCAL_IMPORT_ALLOWED_ROOTS` | `""` | Optional allowlist of directories for `POST /api/datasets/import-local` (in `s3` mode, local import is disabled unless set) |
| `ROVON_STORAGE_BACKEND` | `local` | Storage backend: `local` (filesystem) or `s3` (S3, R2, GCS via `custom`, MinIO, SeaweedFS) — requires `uv sync --extra s3` |
| `ROVON_S3_PROVIDER` | `s3` | S3 preset: `s3`, `r2`, `minio`, `seaweedfs`, or `custom` |
| `ROVON_S3_BUCKET` | *(required for `s3`)* | Target bucket name when `ROVON_STORAGE_BACKEND=s3` |
| `ROVON_S3_PREFIX` | `""` | Optional key prefix inside the bucket (leading/trailing `/` normalized) |
| `ROVON_S3_ENDPOINT_URL` | *(required for `r2`/`minio`/`seaweedfs`)* | Internal S3 API endpoint used by the backend |
| `ROVON_S3_PUBLIC_ENDPOINT_URL` | Same as `ROVON_S3_ENDPOINT_URL` | Public endpoint solely for signing browser-facing Presigned URLs (e.g. Docker SeaweedFS/MinIO) |
| `ROVON_S3_REGION` | `auto` (`r2`), `us-east-1` (`minio`/`seaweedfs`) | Signing region (falls back to `AWS_DEFAULT_REGION`) |
| `ROVON_S3_ACCESS_KEY_ID` / `ROVON_S3_SECRET_ACCESS_KEY` / `ROVON_S3_SESSION_TOKEN` | *(IAM / env default)* | S3 credentials (optional when using IAM roles) |
| `ROVON_S3_ADDRESSING_STYLE` | `virtual` (`s3`), `path` (others) | S3 addressing style (`virtual`, `path`, or `auto`) |
| `ROVON_S3_REQUEST_CHECKSUM_CALCULATION` / `ROVON_S3_RESPONSE_CHECKSUM_VALIDATION` | `when_required` (`r2`/`seaweedfs`) | Optional botocore checksum settings (set both to `when_required` for GCS XML API) |
| `ROVON_MEDIA_DELIVERY_MODE` | `presigned` | S3 video/export delivery: `presigned` (`302` redirect) or `proxy` (Range `206` streaming through FastAPI) |
| `ROVON_S3_PRESIGN_TTL_SECONDS` | `900` | Presigned URL expiry in seconds (`60`–`86400`) |
| `ROVON_OBJECT_CACHE_MAX_BYTES` | `5368709120` (5 GiB) | Per-server LRU local object cache limit under `ROVON_CACHE_DIR/objects/` (`0` disables persistent caching) |
| `ROVON_DEFAULT_TEAM_AUTO_JOIN` | `false` | When `true`, automatically adds new users to the shared `Default` team with the read-only `viewer` role |
| `ROVON_INITIAL_OWNER_USERNAME` | `""` | Explicitly assigns the specified username (case-insensitive) as `owner` of the shared `Default` team when no owner is set |
| `ROVON_ALLOW_INVITE_LINKS` | `true` | Enables shareable low-privilege team invite links (`/invites#<token>`). Set `false` to enforce username-only membership addition server-wide |
| `ROVON_PUBLIC_BASE_URL` | `""` | Optional validated `http`/`https` origin for generating invite URLs (never derived from request `Host` headers) |
| `ROVON_INVITE_RETENTION_DAYS` | `30` | Retention window in days (`1`–`365`) before expired/revoked/exhausted invite records are purged on startup (audit logs are preserved) |

</details>

<details>
<summary>Directory Structure (click to expand)</summary>

```text
Rovon/
├── README.md                 # English documentation
├── README.ja.md              # Japanese documentation
├── SECURITY.md               # Security policy & vulnerability reporting
├── CONTRIBUTING.md           # Contribution & architecture guide
├── LICENSE                   # Apache License 2.0
├── .env.example              # Environment variable template
├── compose.yaml              # Docker Compose one-command startup (PostgreSQL + Rovon)
├── Dockerfile                # Multi-stage build (Frontend SPA + FastAPI Backend)
├── .dockerignore             # Docker build context exclusions
├── docs/                     # Architecture, schema, and API docs (EN & docs/ja/ JA)
├── backend/                  # FastAPI backend, PostgreSQL ORM, and LeRobot v3.0+ I/O
├── frontend/                 # Vite + React 19 + React Router SPA (builds to frontend/dist/)
├── scripts/                  # Full-stack verification & demo dataset generator scripts
└── data/datasets/            # Dataset storage directory (ignored by Git)
```

</details>

---

## Documentation

Deep-dive architecture, schema, and collaboration specs live in [`docs/`](./docs/README.md):

| Document | Scope |
| :--- | :--- |
| [architecture.md](./docs/architecture.md) | Single-origin topology, 2-layer model, 4 core data flows, and module index |
| [design/multi-user-collaboration.md](./docs/design/multi-user-collaboration.md) | Soft presence, SSE hub, Clean/Dirty state machine, 3-way auto-merge & `409` rules |
| [design/ui-design-system.md](./docs/design/ui-design-system.md) | 3-pane Studio layout, visual language, and conflict dialog rules |
| [database-schema.md](./docs/database-schema.md) | PostgreSQL tables, per-scope versioning, and idempotent migrations |
| [api-and-rbac.md](./docs/api-and-rbac.md) | Cookie/CSRF auth, `Team → Dataset` RBAC, and REST endpoint map |
| [setup-and-env.md](./docs/setup-and-env.md) | Detailed setup, CLI commands, and environment variable reference |
| [testing-and-verification.md](./docs/testing-and-verification.md) | 4-layer testing pyramid and CI checks |

---

## License

The **Rovon** source code is licensed under the **[Apache License, Version 2.0](./LICENSE)** (Copyright 2026 Rovon-AI).

### Third-Party Components

The core Rovon application is developed from scratch according to the public LeRobot v3.0+ dataset specification. Third-party general-purpose UI components included directly in this repository:

- **`frontend/src/components/ui/`** (`accordion.tsx`, `alert-dialog.tsx`, `badge.tsx`, `button.tsx`, `checkbox.tsx`, `dialog.tsx`, `input.tsx`, `popover.tsx`, `progress.tsx`, `switch.tsx`, `tabs.tsx`, `tooltip.tsx`) and base theme CSS variables in **`frontend/src/styles/globals.css`**:
  - Standard UI components generated via **[shadcn/ui](https://ui.shadcn.com/)** (MIT License).
  - Built on **[@base-ui/react](https://base-ui.com/)** (MIT License), **[Tailwind CSS](https://tailwindcss.com/)** (MIT License), **[class-variance-authority](https://cva.style/)** (Apache-2.0 License), and **[lucide-react](https://lucide.dev/)** (ISC License).
- **Bundled local fonts (`frontend/package.json`)**:
  - **[@fontsource/inter](https://fontsource.org/fonts/inter)** and **[@fontsource/jetbrains-mono](https://fontsource.org/fonts/jetbrains-mono)** (SIL Open Font License 1.1) for offline-capable UI and monospace telemetry typography.

## Static Browser Demo (Cloudflare Pages)

Rovon supports a lightweight, frontend-only static demo mode (`VITE_DEMO_MODE=true`) backed by an in-browser mock API and `localStorage` persistence. Normal production builds (`npm run build`) do **not** include demo mock code or sample media assets.

- **Build command (Cloudflare Pages):** `cd frontend && npm run build:demo`
- **Output directory (Cloudflare Pages):** `frontend/dist-demo`
- **Local preview:** `cd frontend && npm run preview:demo`
- **Regenerate sample assets:** `backend/.venv/bin/python scripts/build_demo_assets.py`
- **Sample dataset licenses & attribution:** All extracted media, telemetry JSON, licenses (`Apache-2.0`, `MIT`), and attribution notices are kept self-contained inside [`frontend/demo-assets/`](frontend/demo-assets/) (see [`frontend/demo-assets/ATTRIBUTION.md`](frontend/demo-assets/ATTRIBUTION.md)).
