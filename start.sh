#!/usr/bin/env bash
# ==============================================================================
# 🩸 Phyrexian Forge - Start Script (Linux & macOS)
# Runs both FastAPI backend (port 8000) and Angular client (port 4200).
# ==============================================================================

set -e

BACKEND_PID=""
cleanup() {
    if [ -n "$BACKEND_PID" ] && kill -0 "$BACKEND_PID" 2>/dev/null; then
        kill "$BACKEND_PID" 2>/dev/null || true
    fi
    local children
    children=$(jobs -p 2>/dev/null || true)
    if [ -n "$children" ]; then
        kill $children 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

PROJECT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
cd "$PROJECT_DIR"

# Quick check for setup completion
if [ ! -d "client/node_modules" ] || [ ! -f ".env" ]; then
    echo "⚠️ It looks like the project hasn't been set up yet."
    echo "Running ./setup.sh first..."
    ./setup.sh
fi

# Automatically install new/changed Poetry or npm packages after git pull / branch switches
if command -v python3 &> /dev/null; then
    python3 scripts/sync_deps.py
elif command -v python &> /dev/null; then
    python scripts/sync_deps.py
fi

echo "====================================================="
echo "🚀 Starting FastAPI Backend (http://127.0.0.1:8000, proxied via Angular)..."
echo "====================================================="

if command -v poetry &> /dev/null; then
    poetry run uvicorn server.main:app --reload --port 8000 &
elif command -v uvicorn &> /dev/null; then
    uvicorn server.main:app --reload --port 8000 &
else
    echo "❌ Error: Neither poetry nor uvicorn was found in PATH."
    echo "Please run ./setup.sh to configure the environment."
    exit 1
fi

BACKEND_PID=$!
sleep 2

LAN_IP=""
if command -v hostname &> /dev/null; then
    LAN_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
fi
if [ -z "$LAN_IP" ] && command -v ipconfig &> /dev/null; then
    LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
fi

echo "====================================================="
echo "💻 Starting Angular Client..."
echo "   Local:   http://localhost:4200"
if [ -n "$LAN_IP" ]; then
    echo "   Network: http://${LAN_IP}:4200"
fi
echo "   (API & WebSockets are proxied to 127.0.0.1:8000)"
echo "====================================================="

cd "$PROJECT_DIR/client"
npm start -- --host 0.0.0.0
