#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BACKEND_PORT="${ROVON_FULLSTACK_BACKEND_PORT:-8101}"
FRONTEND_PORT="${PLAYWRIGHT_FULLSTACK_PORT:-3101}"
BACKEND_URL="http://127.0.0.1:${BACKEND_PORT}"
FRONTEND_URL="http://127.0.0.1:${FRONTEND_PORT}"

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

BACKEND_PID=""
FRONTEND_PID=""

cleanup() {
  if [[ -n "${FRONTEND_PID}" ]] && kill -0 "${FRONTEND_PID}" 2>/dev/null; then
    kill "${FRONTEND_PID}" 2>/dev/null || true
    wait "${FRONTEND_PID}" 2>/dev/null || true
  fi
  if [[ -n "${BACKEND_PID}" ]] && kill -0 "${BACKEND_PID}" 2>/dev/null; then
    kill "${BACKEND_PID}" 2>/dev/null || true
    wait "${BACKEND_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT INT TERM

echo "[fullstack-e2e] Generating dummy LeRobot v3.0 dataset (so101_sample)..."
uv run --project "${ROOT_DIR}/backend" python -c '
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import generate_dummy_dataset as g
g.generate_dataset(g.DATASET_SPECS[0], Path(sys.argv[2]))
' "${ROOT_DIR}/scripts" "${STAGING_DIR}"

echo "[fullstack-e2e] Building Next.js production bundle for ${BACKEND_URL}..."
ROVON_BACKEND_URL="${BACKEND_URL}" npm --prefix "${ROOT_DIR}/frontend" run build

echo "[fullstack-e2e] Starting FastAPI backend on ${BACKEND_URL}..."
(
  cd "${ROOT_DIR}/backend"
  exec env \
    DATABASE_URL="${DATABASE_URL}" \
    ROVON_DATASETS_DIR="${DATASETS_DIR}" \
    ROVON_LOCAL_IMPORT_ROOTS="${STAGING_DIR}" \
    ROVON_DEV_MODE="false" \
    ROVON_SECURE_COOKIES="false" \
    ROVON_ALLOW_REGISTRATION="true" \
    ROVON_AUTO_JOIN_DEFAULT_TEAM="false" \
    uv run uvicorn rovon_server.main:app --host 127.0.0.1 --port "${BACKEND_PORT}"
) >"${TMP_DIR}/backend.log" 2>&1 &
BACKEND_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS "${BACKEND_URL}/health" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "${BACKEND_PID}" 2>/dev/null; then
    cat "${TMP_DIR}/backend.log" >&2 || true
    echo "ERROR: Backend exited unexpectedly." >&2
    exit 1
  fi
  sleep 0.5
done

if ! curl -fsS "${BACKEND_URL}/health" >/dev/null 2>&1; then
  cat "${TMP_DIR}/backend.log" >&2 || true
  echo "ERROR: Backend failed to become healthy within 30s." >&2
  exit 1
fi

echo "[fullstack-e2e] Starting Next.js frontend on ${FRONTEND_URL}..."
(
  cd "${ROOT_DIR}/frontend"
  exec env \
    ROVON_BACKEND_URL="${BACKEND_URL}" \
    npm run start -- -H 127.0.0.1 -p "${FRONTEND_PORT}"
) >"${TMP_DIR}/frontend.log" 2>&1 &
FRONTEND_PID=$!

for _ in $(seq 1 60); do
  if curl -fsS "${FRONTEND_URL}/login" >/dev/null 2>&1; then
    break
  fi
  if ! kill -0 "${FRONTEND_PID}" 2>/dev/null; then
    cat "${TMP_DIR}/frontend.log" >&2 || true
    echo "ERROR: Frontend exited unexpectedly." >&2
    exit 1
  fi
  sleep 0.5
done

if ! curl -fsS "${FRONTEND_URL}/login" >/dev/null 2>&1; then
  cat "${TMP_DIR}/frontend.log" >&2 || true
  echo "ERROR: Frontend failed to respond within 30s." >&2
  exit 1
fi

echo "[fullstack-e2e] Running Playwright full-stack tests..."
FULLSTACK_IMPORT_SOURCE="${STAGING_DIR}/so101_sample" \
PLAYWRIGHT_FULLSTACK_PORT="${FRONTEND_PORT}" \
PLAYWRIGHT_FULLSTACK_BASE_URL="${FRONTEND_URL}" \
  npm --prefix "${ROOT_DIR}/frontend" run test:e2e:fullstack
