#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FRONTEND_DIR="${REPO_ROOT}/frontend"
BACKEND_DIR="${REPO_ROOT}/backend"
BUNDLED_DIST_DIR="${BACKEND_DIR}/src/rovon_server/_frontend_dist"

cleanup() {
  rm -rf "${BUNDLED_DIST_DIR}"
}
trap cleanup EXIT

echo "[1/3] Building frontend SPA..."
cd "${FRONTEND_DIR}"
if [[ ! -d node_modules ]]; then
  npm ci
fi
npm run build

if [[ ! -f "${FRONTEND_DIR}/dist/index.html" ]]; then
  echo "ERROR: frontend/dist/index.html not found after build." >&2
  exit 1
fi

echo "[2/3] Staging frontend/dist into rovon_server/_frontend_dist..."
rm -rf "${BUNDLED_DIST_DIR}"
cp -R "${FRONTEND_DIR}/dist" "${BUNDLED_DIST_DIR}"

echo "[3/3] Building Python sdist and wheel into backend/dist/..."
rm -rf "${BACKEND_DIR}/dist"
uv build --project "${BACKEND_DIR}"

echo "Done! Built packages:"
ls -lh "${BACKEND_DIR}/dist"
