#!/usr/bin/env bash
# Usage: service.sh <api|worker> [start|stop|restart|status]
# Manages a single instance of api or worker using PID files.
# Runs node directly so $! captures the real node PID (not a pnpm wrapper).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_DIR="$ROOT/.pids"
LOG_DIR="$ROOT/.logs"

SERVICE=${1:-}
ACTION=${2:-start}

if [[ -z "$SERVICE" || ! "$SERVICE" =~ ^(api|worker)$ ]]; then
  echo "Usage: $0 <api|worker> [start|stop|restart|status]"
  exit 1
fi

PID_FILE="$PID_DIR/$SERVICE.pid"
LOG_FILE="$LOG_DIR/$SERVICE.log"

case $SERVICE in
  api)    CMD="node --env-file=$ROOT/.env $ROOT/packages/api/dist/index.js" ;;
  worker) CMD="node --env-file=$ROOT/.env $ROOT/packages/worker/dist/index.js" ;;
esac

stop_service() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid=$(cat "$PID_FILE")
    if kill -0 "$pid" 2>/dev/null; then
      echo "Stopping $SERVICE (PID $pid)..."
      kill "$pid"
      # Wait up to 5s for graceful shutdown
      for _ in 1 2 3 4 5; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 1
      done
      # Force-kill if still alive
      kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$PID_FILE"
  fi
}

start_service() {
  mkdir -p "$PID_DIR" "$LOG_DIR"
  # Append to log so history is preserved; rotate manually if needed
  # shellcheck disable=SC2086
  nohup $CMD >> "$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" > "$PID_FILE"
  # S4.2 — verify the process is still alive after 2s. Without this,
  # a crash-on-boot (EADDRINUSE, missing build, config error)
  # silently exits while the script reports green. That's exactly
  # the failure mode that produced today's stale-process confusion.
  sleep 2
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "✗ $SERVICE failed to start (PID $pid died within 2s)" >&2
    echo "--- last 20 lines of $LOG_FILE ---" >&2
    tail -n 20 "$LOG_FILE" >&2
    rm -f "$PID_FILE"
    exit 1
  fi
  echo "$SERVICE started (PID $pid), logging to $LOG_FILE"
}

status_service() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid=$(cat "$PID_FILE")
    if kill -0 "$pid" 2>/dev/null; then
      echo "$SERVICE is running (PID $pid)"
    else
      echo "$SERVICE is NOT running (stale PID file)"
    fi
  else
    echo "$SERVICE is not running"
  fi
}

case $ACTION in
  start)
    stop_service
    start_service
    ;;
  stop)
    stop_service
    echo "$SERVICE stopped"
    ;;
  restart)
    stop_service
    start_service
    ;;
  status)
    status_service
    ;;
  *)
    echo "Unknown action: $ACTION. Use start|stop|restart|status"
    exit 1
    ;;
esac
