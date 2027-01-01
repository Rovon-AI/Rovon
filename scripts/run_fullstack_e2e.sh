#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVER_PORT="${ROVON_FULLSTACK_PORT:-${PLAYWRIGHT_FULLSTACK_PORT:-8101}}"
SERVER_URL="http://127.0.0.1:${SERVER_PORT}"

if [[ -z "${DATABASE_URL:-}" && -f "${ROOT_DIR}/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "${ROOT_DIR}/.env"
  set +a
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL must be set in the environment or ${ROOT_DIR}/.env." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rovon-fullstack-e2e.XXXXXX")"
DATASETS_DIR="${TMP_DIR}/datasets"
STAGING_DIR="${TMP_DIR}/staging"
mkdir -p "${DATASETS_DIR}" "${STAGING_DIR}"

SERVER_PID=""

cleanup() {
  if [[ -n "${SERVER_PID}" ]] && kill -0 "${SERVER_PID}" 2>/dev/null; then
    kill "${SERVER_PID}" 2>/dev/null || true
    wait "${SERVER_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT INT TERM

echo "[fullstack-e2e] Generating dummy LeRobot v3.0 dataset (rovon_arm_demo)..."
uv run --project "${ROOT_DIR}/backend" python -c '
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import generate_dummy_dataset as g
g.generate_dataset(g.DATASET_SPECS[0], Path(sys.argv[2]))
' "${ROOT_DIR}/scripts" "${STAGING_DIR}"

echo "[fullstack-e2e] Building Vite production SPA bundle..."
npm --prefix "${ROOT_DIR}/frontend" run build

echo "[fullstack-e2e] Starting single-process FastAPI server (API + static SPA) on ${SERVER_URL}..."
(
  cd "${ROOT_DIR}/backend"
  exec env \
    DATABASE_URL="${DATABASE_URL}" \
    ROVON_DATASETS_DIR="${DATASETS_DIR}" \
    ROVON_LOCAL_IMPORT_ALLOWED_ROOTS="${STAGING_DIR}" \
    ROVON_FRONTEND_DIST_DIR="${ROOT_DIR}/frontend/dist" \
    ROVON_DEV_AUTH_MODE="false" \
    ROVON_COOKIE_SECURE="false" \
    ROVON_ALLOW_REGISTRATION="true" \
    ROVON_DEFAULT_TEAM_AUTO_JOIN="false" \
    uv run python -m uvicorn rovon_server.main:app --host 127.0.0.1 --port "${SERVER_PORT}"
) >"${TMP_DIR}/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS --connect-timeout 1 --max-time 3 "${SERVER_URL}/health" >/dev/null 2>&1 && curl -fsS --connect-timeout 1 --max-time 3 "${SERVER_URL}/login" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "${SERVER_PID}" 2>/dev/null; then
    cat "${TMP_DIR}/server.log" >&2 || true
    echo "ERROR: Server exited unexpectedly." >&2
    exit 1
  fi
  sleep 0.5
done

if ! curl -fsS --connect-timeout 1 --max-time 3 "${SERVER_URL}/health" >/dev/null 2>&1 || ! curl -fsS --connect-timeout 1 --max-time 3 "${SERVER_URL}/login" >/dev/null 2>&1; then
  cat "${TMP_DIR}/server.log" >&2 || true
  echo "ERROR: Server failed to serve /health and /login within 30s." >&2
  exit 1
fi

echo "[fullstack-e2e] Running Playwright full-stack tests against ${SERVER_URL}..."
set +e
FULLSTACK_IMPORT_SOURCE="${STAGING_DIR}/rovon_arm_demo" \
PLAYWRIGHT_FULLSTACK_PORT="${SERVER_PORT}" \
PLAYWRIGHT_FULLSTACK_BASE_URL="${SERVER_URL}" \
  npm --prefix "${ROOT_DIR}/frontend" run test:e2e:fullstack
TEST_EXIT_CODE=$?
set -e

if [[ "${TEST_EXIT_CODE}" -ne 0 ]]; then
  echo "[fullstack-e2e] Backend server log tail (last 100 lines):" >&2
  tail -n 100 "${TMP_DIR}/server.log" >&2 || true
fi

exit "${TEST_EXIT_CODE}"
