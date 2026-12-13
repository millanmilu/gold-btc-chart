#!/bin/bash
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$PROJECT_DIR"

mkdir -p "$PROJECT_DIR/logs"
BACKEND_PORT="${PORT:-8001}"
FRONTEND_PORT="${FRONTEND_PORT:-5174}"

echo "============================================================"
echo "  Starting Gold & BTC Pro Chart (Local Mode)"
echo "============================================================"

fuser -k "${BACKEND_PORT}/tcp" 2>/dev/null || true
fuser -k "${FRONTEND_PORT}/tcp" 2>/dev/null || true
sleep 1

UVICORN_BIN="$PROJECT_DIR/venv/bin/uvicorn"
if [ ! -x "$UVICORN_BIN" ]; then
    echo "Error: $UVICORN_BIN not found. Create venv and install backend/requirements.txt first."
    exit 1
fi

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ] && [ -x "/home/milu/.local/bin/node" ]; then
    NODE_BIN="/home/milu/.local/bin/node"
fi
if [ -z "$NODE_BIN" ]; then
    echo "Error: node executable not found on PATH or /home/milu/.local/bin/node"
    exit 1
fi

echo "[1/2] Starting Backend on http://127.0.0.1:${BACKEND_PORT} ..."
PORT="$BACKEND_PORT" setsid -f "$UVICORN_BIN" backend.main:app --host 127.0.0.1 --port "$BACKEND_PORT" </dev/null > "$PROJECT_DIR/logs/backend.log" 2>&1

echo "[2/2] Starting Frontend on http://localhost:${FRONTEND_PORT} ..."
cd "$PROJECT_DIR/frontend"
VITE_BACKEND_URL="http://127.0.0.1:${BACKEND_PORT}" VITE_BACKEND_WS="ws://127.0.0.1:${BACKEND_PORT}" \
  setsid -f "$NODE_BIN" node_modules/vite/bin/vite.js --host 0.0.0.0 --port "$FRONTEND_PORT" </dev/null > "$PROJECT_DIR/logs/frontend.log" 2>&1
cd "$PROJECT_DIR"

for i in {1..15}; do
    if curl -s "http://127.0.0.1:${BACKEND_PORT}/api/health" >/dev/null 2>&1; then
        echo "Backend is UP (http://127.0.0.1:${BACKEND_PORT})"
        break
    fi
    sleep 1
done

echo "============================================================"
echo "  Gold & BTC Pro Chart is RUNNING"
echo "  Frontend URL: http://localhost:${FRONTEND_PORT}"
echo "  Backend API:  http://127.0.0.1:${BACKEND_PORT}"
echo "============================================================"
