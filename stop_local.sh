#!/bin/bash
BACKEND_PORT="${PORT:-8001}"
FRONTEND_PORT="${FRONTEND_PORT:-5174}"
fuser -k "${BACKEND_PORT}/tcp" 2>/dev/null || true
fuser -k "${FRONTEND_PORT}/tcp" 2>/dev/null || true
echo "Stopped Gold & BTC Pro Chart servers on ports ${BACKEND_PORT} and ${FRONTEND_PORT}."
